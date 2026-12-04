import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { appError } from './errors.js';
import { emptyCatalog, normalizeCatalog } from './schema.js';

export async function readCatalog(catalogPath) {
    try {
        const raw = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
        return normalizeCatalog(raw);
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw Object.assign(appError('CATALOG_INVALID', `catalog.json 不存在: ${catalogPath}`), { cause: error });
        }
        if (error.code === 'CATALOG_INVALID') throw error;
        throw appError('CATALOG_INVALID', `无法读取 catalog.json: ${error.message}`);
    }
}

export async function writeCatalog(catalogPath, catalog) {
    const normalized = normalizeCatalog(catalog);
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    const destination = await canonicalCatalogPath(catalogPath);
    const mode = await fs.stat(destination).then(stat => stat.mode & 0o777).catch(error => {
        if (error.code === 'ENOENT') return 0o666;
        throw error;
    });
    const temporary = `${destination}.${randomUUID()}.tmp`;
    let committed = false;
    try {
        await fs.writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { flag: 'wx', mode });
        await fs.rename(temporary, destination);
        committed = true;
    } finally {
        try { await fs.rm(temporary, { force: true }); }
        catch (error) {
            if (committed) error.catalogCommitted = true;
            throw error;
        }
    }
    return normalized;
}

export async function loadOrCreateCatalog(catalogPath) {
    try {
        return await readCatalog(catalogPath);
    } catch (error) {
        if (error.cause?.code === 'ENOENT') {
            return withCatalogTransaction(catalogPath, catalog => catalog, { create: true });
        }
        throw error;
    }
}

async function canonicalCatalogPath(catalogPath) {
    try { return await fs.realpath(catalogPath); }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return path.join(await fs.realpath(path.dirname(catalogPath)), path.basename(catalogPath));
    }
}

/** Read and update the latest catalog under one cross-process lock. */
export async function withCatalogTransaction(catalogPath, operation, { create = false, timeoutMs = 10000 } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw appError('INVALID_INPUT', '台账锁等待时间无效。');
    await fs.mkdir(path.dirname(catalogPath), { recursive: true });
    const destination = await canonicalCatalogPath(catalogPath);
    const lockPath = `${destination}.lock`;
    const deadline = Date.now() + timeoutMs;
    let lock;
    while (!lock) {
        try { lock = await fs.open(lockPath, 'wx', 0o600); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (Date.now() >= deadline) {
                throw appError('CATALOG_BUSY', '台账正在被另一个进程更新，请稍后重试；若写入进程已异常退出，请确认后清理台账旁的 .lock 文件。', { retryable: true });
            }
            await delay(Math.min(25, Math.max(1, deadline - Date.now())));
        }
    }
    let committed = false;
    try {
        await lock.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
        let catalog;
        try { catalog = await readCatalog(destination); }
        catch (error) {
            if (!create || error.cause?.code !== 'ENOENT') throw error;
            catalog = emptyCatalog();
        }
        const result = await operation(catalog);
        await writeCatalog(destination, catalog);
        committed = true;
        return result;
    } finally {
        try {
            const owned = await lock.stat();
            const current = await fs.lstat(lockPath).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (current && owned.dev === current.dev && owned.ino === current.ino) await fs.unlink(lockPath);
        } catch (error) {
            // Creation callers must preserve their new directory if the catalog was committed.
            if (committed) error.catalogCommitted = true;
            throw error;
        } finally {
            try { await lock.close(); }
            catch (error) {
                if (committed) error.catalogCommitted = true;
                throw error;
            }
        }
    }
}

export function findReference(catalog, id) {
    return catalog.references.find((item) => item.id === id || item.archiveVideoId === id) || null;
}

export function findProduction(catalog, slug) {
    return catalog.productions.find((item) => item.slug === slug) || null;
}

export function upsertReference(catalog, entry) {
    const index = catalog.references.findIndex((item) => item.id === entry.id);
    if (index === -1) catalog.references.push(entry);
    else catalog.references[index] = { ...catalog.references[index], ...entry };
    return catalog.references[index === -1 ? catalog.references.length - 1 : index];
}

export function upsertProduction(catalog, entry) {
    const index = catalog.productions.findIndex((item) => item.slug === entry.slug);
    if (index !== -1 && catalog.productions[index].id && entry.id !== undefined && catalog.productions[index].id !== entry.id) {
        throw appError('CATALOG_INVALID', '已有制作的永久 ID 不能改变。');
    }
    if (index === -1) catalog.productions.push(entry);
    else catalog.productions[index] = { ...catalog.productions[index], ...entry };
    return catalog.productions[index === -1 ? catalog.productions.length - 1 : index];
}
