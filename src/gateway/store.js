import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GATEWAY_SCHEMA, PAIRING_TTL_MS, SESSION_TTL_MS, deviceId, fields, gatewayError, heartbeat, projectLink, registration, textField } from './protocol.js';

const token = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const unauthorized = () => gatewayError('GATEWAY_UNAUTHORIZED', '网关凭据无效或已失效，请重新认证。', 401);

function matches(value, expected) {
    if (typeof value !== 'string' || value.length > 256 || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
    return timingSafeEqual(Buffer.from(hash(value), 'hex'), Buffer.from(expected, 'hex'));
}

export function gatewayDataDir(config) {
    return path.resolve(config.workspace || process.cwd(), config.gateway?.dataDir || '.gateway');
}

function nowMs(deps = {}) {
    const value = deps.now ? deps.now() : Date.now();
    const number = value instanceof Date ? value.getTime() : value;
    if (!Number.isFinite(number)) throw gatewayError('GATEWAY_INVALID', '网关时间无效。');
    return number;
}

async function readRegistryFile(file) {
    try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file');
        const state = JSON.parse(await fs.readFile(file, 'utf8'));
        if (state.schema !== GATEWAY_SCHEMA || typeof state.gatewayId !== 'string' || typeof state.adminTokenHash !== 'string'
            || !Array.isArray(state.devices) || !Array.isArray(state.pairings) || !Array.isArray(state.sessions)) throw new Error('invalid registry');
        return state;
    } catch (error) {
        if (error.code === 'ENOENT') throw gatewayError('GATEWAY_NOT_INITIALIZED', '网关尚未初始化，请先运行 gateway:init。', 503);
        throw gatewayError('GATEWAY_STORE_INVALID', '网关登记文件不可读取或格式无效，请检查本机存储。', 503);
    }
}

export async function requireInitialized(config) {
    return readRegistryFile(path.join(gatewayDataDir(config), 'registry.json'));
}

async function transaction(config, operation, { initialize = false } = {}) {
    const directory = gatewayDataDir(config);
    if (initialize) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    else await requireInitialized(config);
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw gatewayError('GATEWAY_STORE_INVALID', '网关存储必须是普通目录。', 503);
    await fs.chmod(directory, 0o700);
    const file = path.join(directory, 'registry.json');
    const lockFile = path.join(directory, 'registry.lock');
    const deadline = Date.now() + 10000;
    let lock;
    while (!lock) {
        try { lock = await fs.open(lockFile, 'wx', 0o600); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (Date.now() >= deadline) throw gatewayError('GATEWAY_BUSY', '网关登记正在更新，请稍后重试；异常退出遗留的锁需在本机确认后清理。', 503);
            await delay(20);
        }
    }
    const temporary = path.join(directory, `registry-${randomUUID()}.tmp`);
    try {
        await lock.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
        let state;
        try { state = await readRegistryFile(file); }
        catch (error) { if (!initialize || error.code !== 'GATEWAY_NOT_INITIALIZED') throw error; }
        const result = await operation(state);
        await fs.writeFile(temporary, `${JSON.stringify(result.state || state, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, file);
        return result.value;
    } finally {
        // Cleanup must not hide the original failure or lose credentials after a successful commit.
        // A leftover lock is reported by the next writer and is never recovered automatically.
        await fs.rm(temporary, { force: true }).catch(() => {});
        try {
            const owned = await lock.stat();
            const current = await fs.lstat(lockFile).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (current && current.dev === owned.dev && current.ino === owned.ino) await fs.unlink(lockFile);
        } catch { /* Preserve the operation result; do not remove an unverified lock. */ }
        finally { await lock.close().catch(() => {}); }
    }
}

export async function initGateway(config, deps = {}) {
    return transaction(config, state => {
        if (state) throw gatewayError('GATEWAY_ALREADY_INITIALIZED', '网关已初始化，不会覆盖已有凭据。', 409);
        const adminToken = token();
        const gatewayId = `g-${randomUUID()}`;
        return { state: { schema: GATEWAY_SCHEMA, gatewayId, createdAt: new Date(nowMs(deps)).toISOString(),
            adminTokenHash: hash(adminToken), devices: [], pairings: [], sessions: [] },
        value: { gatewayId, adminToken, dataDir: gatewayDataDir(config) } };
    }, { initialize: true });
}

function authorizeAdmin(state, auth = {}, at) {
    if (matches(auth.bearer, state.adminTokenHash)) return;
    if (auth.session && state.sessions.some(session => session.expiresAt > at && matches(auth.session, session.tokenHash))) return;
    throw unauthorized();
}

function authorizeDevice(state, bearer, id) {
    const device = state.devices.find(item => item.deviceId === id);
    if (!device || !matches(bearer, device.tokenHash)) throw unauthorized();
    return device;
}

function prune(state, at) {
    state.sessions = state.sessions.filter(item => item.expiresAt > at);
    state.pairings = state.pairings.filter(item => item.expiresAt > at);
}

export async function createPairing(config, deps = {}, auth) {
    return transaction(config, state => {
        const at = nowMs(deps);
        if (auth !== undefined) authorizeAdmin(state, auth, at);
        prune(state, at);
        if (state.pairings.length >= 100) throw gatewayError('GATEWAY_LIMIT', '未使用的配对码过多，请等待过期后重试。', 429);
        const code = randomBytes(16).toString('base64url');
        const expiresAt = at + PAIRING_TTL_MS;
        state.pairings.push({ codeHash: hash(code), expiresAt });
        return { value: { code, expiresAt: new Date(expiresAt).toISOString() } };
    });
}

export async function createSession(config, body, deps = {}) {
    fields(body, ['token']);
    const supplied = textField(body.token, '管理员令牌', 256);
    return transaction(config, state => {
        const at = nowMs(deps);
        if (!matches(supplied, state.adminTokenHash)) throw unauthorized();
        prune(state, at);
        if (state.sessions.length >= 100) state.sessions.shift();
        const sessionToken = token();
        state.sessions.push({ tokenHash: hash(sessionToken), expiresAt: at + SESSION_TTL_MS });
        return { value: { sessionToken, gatewayId: state.gatewayId } };
    });
}

export async function deleteSession(config, supplied) {
    return transaction(config, state => {
        state.sessions = state.sessions.filter(item => !matches(supplied, item.tokenHash));
        return { value: { ok: true } };
    });
}

export async function registerDevice(config, body, deps = {}) {
    const input = registration(body);
    return transaction(config, state => {
        const at = nowMs(deps);
        const pairing = state.pairings.find(item => item.expiresAt > at && matches(input.code, item.codeHash));
        if (!pairing) throw gatewayError('GATEWAY_PAIRING_INVALID', '配对码无效、已使用或已过期。', 401);
        if (state.devices.some(item => item.deviceId === input.deviceId)) throw gatewayError('GATEWAY_DEVICE_EXISTS', '此设备编号已登记，请先撤销原设备或使用独立设备身份。', 409);
        if (state.devices.length >= 1000) throw gatewayError('GATEWAY_LIMIT', '网关设备数量已达上限。', 429);
        const deviceToken = token();
        state.pairings = state.pairings.filter(item => item !== pairing && item.expiresAt > at);
        const { code, ...metadata } = input;
        state.devices.push({ ...metadata, tokenHash: hash(deviceToken), registeredAt: new Date(at).toISOString(),
            lastSeen: new Date(at).toISOString(), shareProjects: false, projects: [] });
        return { value: { gatewayId: state.gatewayId, deviceToken } };
    });
}

export async function heartbeatDevice(config, body, bearer, deps = {}) {
    const input = heartbeat(body);
    return transaction(config, state => {
        const device = authorizeDevice(state, bearer, input.deviceId);
        const lastSeen = new Date(nowMs(deps)).toISOString();
        Object.assign(device, input, { lastSeen });
        return { value: { ok: true, gatewayId: state.gatewayId, lastSeen } };
    });
}

function publicDevice(config, device, at) {
    const offlineAfterMs = config.gateway?.offlineAfterMs ?? 90000;
    const { deviceId: id, name, workbenchUrl: url, version, lastSeen, registeredAt, shareProjects } = device;
    return { deviceId: id, name, workbenchUrl: url, version, lastSeen, registeredAt, shareProjects,
        online: at - Date.parse(lastSeen) <= offlineAfterMs, projectCount: shareProjects ? device.projects.length : 0 };
}

export async function listGatewayDevices(config, deps = {}, auth) {
    const state = await requireInitialized(config);
    const at = nowMs(deps);
    if (auth !== undefined) authorizeAdmin(state, auth, at);
    return { gatewayId: state.gatewayId, devices: state.devices.map(device => publicDevice(config, device, at)) };
}

export async function listGatewayProjects(config, deps = {}, auth) {
    const state = await requireInitialized(config);
    const at = nowMs(deps);
    if (auth !== undefined) authorizeAdmin(state, auth, at);
    const combined = new Map();
    for (const device of state.devices) {
        if (!device.shareProjects) continue;
        const visible = publicDevice(config, device, at);
        for (const project of device.projects) {
            const key = project.id || `${device.deviceId}:${project.slug}`;
            if (!combined.has(key)) combined.set(key, { ...(project.id ? { id: project.id } : {}), key, title: project.title, locations: [] });
            const { id, title, ...summary } = project;
            combined.get(key).locations.push({ deviceId: device.deviceId, deviceName: device.name,
                ...summary, url: projectLink(device.workbenchUrl, project.slug), online: visible.online, lastSeen: device.lastSeen });
        }
    }
    return { gatewayId: state.gatewayId, projects: [...combined.values()] };
}

export async function revokeGatewayDevice(config, id, deps = {}, auth) {
    deviceId(id);
    return transaction(config, state => {
        if (auth !== undefined) authorizeAdmin(state, auth, nowMs(deps));
        if (!state.devices.some(item => item.deviceId === id)) throw gatewayError('GATEWAY_NOT_FOUND', '设备不存在或已撤销。', 404);
        state.devices = state.devices.filter(item => item.deviceId !== id);
        return { value: { deviceId: id, revoked: true } };
    });
}

export async function unregisterDevice(config, body, bearer) {
    fields(body, ['deviceId']);
    const id = deviceId(body.deviceId);
    return transaction(config, state => {
        authorizeDevice(state, bearer, id);
        state.devices = state.devices.filter(item => item.deviceId !== id);
        return { value: { ok: true, deviceId: id } };
    });
}
