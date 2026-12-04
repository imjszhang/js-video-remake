import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { loadOrCreateCatalog, readCatalog, withCatalogTransaction, writeCatalog } from '../src/catalog.js';
import { emptyCatalog } from '../src/schema.js';

async function fixture(t, initialize = true) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-concurrency-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'catalog.json');
    if (initialize) await writeCatalog(file, emptyCatalog());
    return { root, file };
}

function worker(script, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', bytes => { stderr += bytes; });
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Catalog worker failed (${code}): ${stderr}`)));
    });
}

test('parallel processes retain every catalog update while readers only observe complete JSON', async t => {
    const { file, root } = await fixture(t);
    const moduleUrl = new URL('../src/catalog.js', import.meta.url).href;
    const script = `
        import { withCatalogTransaction } from ${JSON.stringify(moduleUrl)};
        import { setTimeout as delay } from 'node:timers/promises';
        for (let index = 0; index < 6; index++) {
            await withCatalogTransaction(process.argv[1], async catalog => {
                await delay(4);
                catalog.productions.push({ slug: process.argv[2] + '-' + index, title: 'x'.repeat(16384) });
            });
        }
    `;
    let finished = false;
    let reads = 0;
    const readers = (async () => {
        while (!finished) {
            const catalog = JSON.parse(await fs.readFile(file, 'utf8'));
            assert.ok(Array.isArray(catalog.productions));
            reads++;
            await delay(1);
        }
    })();
    try { await Promise.all(Array.from({ length: 4 }, (_, index) => worker(script, [file, `worker-${index}`]))); }
    finally { finished = true; await readers; }
    const catalog = await readCatalog(file);
    assert.equal(catalog.productions.length, 24);
    assert.equal(new Set(catalog.productions.map(item => item.slug)).size, 24);
    assert.ok(reads > 1);
    assert.deepEqual(await fs.readdir(root), ['catalog.json']);
});

test('failed transactions preserve catalog bytes and release their lock', async t => {
    const { file, root } = await fixture(t);
    const before = await fs.readFile(file);
    await assert.rejects(withCatalogTransaction(file, catalog => {
        catalog.productions.push({ slug: 'must-not-commit' });
        throw new Error('abort transaction');
    }), /abort transaction/);
    assert.deepEqual(await fs.readFile(file), before);
    await withCatalogTransaction(file, catalog => { catalog.productions.push({ slug: 'next-update' }); });
    assert.equal((await readCatalog(file)).productions[0].slug, 'next-update');
    assert.deepEqual(await fs.readdir(root), ['catalog.json']);
});

test('atomic replacement preserves an existing catalog access mode', async t => {
    const { file } = await fixture(t);
    await fs.chmod(file, 0o600);
    await withCatalogTransaction(file, catalog => { catalog.productions.push({ slug: 'private-project' }); });
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('an unknown existing lock times out without deleting it or running the mutation', async t => {
    const { file } = await fixture(t);
    const lock = `${file}.lock`;
    await fs.writeFile(lock, 'another process');
    let called = false;
    await assert.rejects(withCatalogTransaction(file, () => { called = true; }, { timeoutMs: 20 }), { code: 'CATALOG_BUSY', retryable: true });
    assert.equal(called, false);
    assert.equal(await fs.readFile(lock, 'utf8'), 'another process');
    assert.equal((await readCatalog(file)).productions.length, 0);
});

test('catalog creation is serialized and read failures do not create a missing catalog', async t => {
    const { file, root } = await fixture(t, false);
    await assert.rejects(readCatalog(file), { code: 'CATALOG_INVALID' });
    assert.deepEqual(await fs.readdir(root), []);
    await assert.rejects(withCatalogTransaction(file, () => {}), { code: 'CATALOG_INVALID' });
    assert.deepEqual(await fs.readdir(root), []);
    await Promise.all([
        loadOrCreateCatalog(file),
        withCatalogTransaction(file, catalog => { catalog.productions.push({ slug: 'created-concurrently' }); }, { create: true }),
        loadOrCreateCatalog(file),
    ]);
    assert.equal((await readCatalog(file)).productions[0].slug, 'created-concurrently');
});
