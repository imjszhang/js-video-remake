import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { appError } from '../errors.js';
import { httpFetch, shouldBypassProxy } from '../http.js';
import { normalizeGatewayUrl } from './config.js';
import { MAX_BODY_BYTES, MAX_PROJECTS } from './protocol.js';

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10000;
const SCHEMA = 'video-remake.device-registration@1';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const DEVICE_ID = new RegExp(`^d-${UUID}$`);
const GATEWAY_ID = new RegExp(`^g-${UUID}$`);
const PROJECT_ID = new RegExp(`^p-${UUID}$`);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const VERSION = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8')).version;
const invalid = message => appError('DEVICE_INVALID', message);
const stateError = () => appError('DEVICE_STATE_INVALID', '设备登记记录不可读取或格式无效，请检查本机登记文件。');
const cancelled = () => appError('GATEWAY_CANCELLED', '网关请求已取消。');
const fileFor = config => path.join(config.workspace, '.device-registration.json');
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function deviceName(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(value)) throw invalid('设备名称需要 1 到 100 个字符，不能包含控制字符。');
    return value.trim();
}

function workbenchAddress(value) {
    normalizeGatewayUrl(value, '工作台地址');
    return new URL(value.trim()).href;
}

async function readRegistration(config) {
    try {
        const file = fileFor(config);
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw stateError();
        const state = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!state || state.schema !== SCHEMA || typeof state.deviceId !== 'string' || !DEVICE_ID.test(state.deviceId)) throw stateError();
        if (state.deviceToken !== undefined && (typeof state.deviceToken !== 'string' || !TOKEN.test(state.deviceToken)
            || typeof state.gatewayId !== 'string' || !GATEWAY_ID.test(state.gatewayId)
            || typeof state.shareProjects !== 'boolean')) throw stateError();
        if (state.deviceToken) {
            normalizeGatewayUrl(state.gatewayUrl);
            normalizeGatewayUrl(state.workbenchUrl, '工作台地址');
            deviceName(state.name);
        }
        return state;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw stateError();
    }
}

export function snapshotHash(shareProjects, projects) {
    const items = shareProjects ? projects.map(item => {
        const normalized = {};
        for (const key of ['id', 'slug', 'status', 'title', 'updatedAt']) {
            if (item[key] !== undefined && item[key] !== null) normalized[key] = item[key];
        }
        return normalized;
    }) : [];
    return createHash('sha256')
        .update(JSON.stringify({ projects: items, shareProjects: Boolean(shareProjects) }))
        .digest('hex');
}

function publicStatus(state, runtime = null) {
    let proxyBypassed = null;
    if (state?.deviceToken && state.gatewayUrl) {
        try { proxyBypassed = shouldBypassProxy(new URL(state.gatewayUrl).hostname); } catch { proxyBypassed = null; }
    }
    const lastHeartbeatAt = runtime?.lastHeartbeatAt ?? state?.lastHeartbeatAt ?? null;
    const rawError = runtime ? runtime.lastErrorCode : state?.lastErrorCode;
    return {
        registered: Boolean(state?.deviceToken), deviceId: state?.deviceId ?? null,
        name: state?.name ?? null, gatewayId: state?.deviceToken ? state.gatewayId : null,
        gatewayUrl: state?.deviceToken ? state.gatewayUrl : null, workbenchUrl: state?.workbenchUrl ?? null,
        shareProjects: state?.shareProjects === true, registeredAt: state?.registeredAt ?? null,
        protocolVersion: state?.deviceToken ? (runtime?.protocolVersion || state?.protocolVersion || 1) : null,
        proxyBypassed,
        lastHeartbeatAt,
        lastErrorCode: typeof rawError === 'string' && /^GATEWAY_[A-Z_]+$/.test(rawError) ? rawError : null,
    };
}

export async function registrationStatus(config) {
    return publicStatus(await readRegistration(config));
}

export async function probeGateway(config, deps = {}) {
    const state = await readRegistration(config);
    if (!state?.deviceToken) return { registered: false, reachable: false };
    const started = Date.now();
    let proxyBypassed = null;
    try { proxyBypassed = shouldBypassProxy(new URL(state.gatewayUrl).hostname); } catch { proxyBypassed = null; }
    try {
        const response = await httpFetch(config.proxy, deps.fetchImpl)(`${state.gatewayUrl}/api/gateway/health`, {
            method: 'GET',
            redirect: 'error',
            signal: deps.signal || AbortSignal.timeout(deps.requestTimeoutMs ?? 10000),
        });
        const data = await responseJson(response).catch(() => ({}));
        const headerVersion = Number(response.headers?.get?.('x-gateway-protocol-version'));
        const protocolVersion = Number.isInteger(headerVersion) && headerVersion >= 1
            ? headerVersion : (Number.isInteger(data.protocolVersion) ? data.protocolVersion : 1);
        return {
            registered: true,
            reachable: Boolean(response?.ok),
            status: response?.status ?? null,
            gatewayUrl: state.gatewayUrl,
            proxyBypassed,
            protocolVersion,
            capabilities: Array.isArray(data.capabilities) ? data.capabilities : [],
            latencyMs: Date.now() - started,
        };
    } catch {
        return {
            registered: true,
            reachable: false,
            status: null,
            gatewayUrl: state.gatewayUrl,
            proxyBypassed,
            protocolVersion: null,
            capabilities: [],
            latencyMs: Date.now() - started,
            errorCode: 'GATEWAY_UNAVAILABLE',
        };
    }
}

async function writeRegistration(config, state) {
    const file = fileFor(config);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, file);
    } finally { await fs.rm(temporary, { force: true }); }
}

async function withRegistrationLock(config, operation, deps = {}) {
    const root = await fs.realpath(config.workspace);
    const lockFile = path.join(root, '.device-registration.json.lock');
    const timeoutMs = deps.lockTimeoutMs ?? 15000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw invalid('设备登记锁等待时间无效。');
    const deadline = Date.now() + timeoutMs;
    let lock;
    while (!lock) {
        if (deps.signal?.aborted) throw cancelled();
        try { lock = await fs.open(lockFile, 'wx', 0o600); }
        catch (error) {
            if (error.code !== 'EEXIST') throw stateError();
            if (Date.now() >= deadline) throw appError('DEVICE_BUSY', '另一个进程正在更新设备登记，请稍后重试。', { retryable: true });
            await delay(25);
        }
    }
    try { return await operation(await readRegistration(config)); }
    finally {
        try {
            const owned = await lock.stat();
            const current = await fs.lstat(lockFile).catch(() => null);
            if (current && owned.ino === current.ino && owned.dev === current.dev) await fs.unlink(lockFile);
        } finally { await lock.close(); }
    }
}

async function responseJson(response) {
    let text;
    if (response.body?.getReader) {
        const reader = response.body.getReader();
        const chunks = [];
        let bytes = 0;
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) break;
                bytes += chunk.value.byteLength;
                if (bytes > 65536) throw new Error();
                chunks.push(Buffer.from(chunk.value));
            }
        } finally { await reader.cancel().catch(() => {}); }
        text = Buffer.concat(chunks).toString('utf8');
    } else {
        text = await response.text();
        if (Buffer.byteLength(text) > 65536) throw new Error();
    }
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
}

async function gatewayRequestWithMeta(config, gatewayUrl, route, body, token, deps = {}) {
    if (deps.signal?.aborted) throw cancelled();
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload) > MAX_BODY_BYTES) throw appError('GATEWAY_REQUEST_TOO_LARGE', '项目摘要超过网关单次请求上限，未发送不完整的项目索引。');
    const controller = new AbortController();
    const timeoutMs = deps.requestTimeoutMs ?? 10000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw invalid('网关请求超时设置无效。');
    let rejectAbort;
    const aborted = new Promise((resolve, reject) => { rejectAbort = reject; });
    const abort = () => { controller.abort(); rejectAbort(cancelled()); };
    deps.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
        controller.abort();
        rejectAbort(appError('GATEWAY_TIMEOUT', '网关请求超时，本机制作可继续使用。', { retryable: true }));
    }, timeoutMs);
    try {
        if (deps.signal?.aborted) abort();
        const operation = (async () => {
            let response;
            try {
                response = await httpFetch(config.proxy, deps.fetchImpl)(`${gatewayUrl}/api/gateway/${route}`, {
                    method: 'POST', redirect: 'error', signal: controller.signal,
                    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                    body: payload,
                });
            } catch { throw appError('GATEWAY_UNAVAILABLE', '无法连接网关，本机制作可继续使用。', { retryable: true }); }
            if (!response?.ok) {
                const errPayload = await responseJson(response).catch(() => ({}));
                const remoteCode = typeof errPayload?.code === 'string' ? errPayload.code : null;
                let error;
                if ([401, 403].includes(response?.status)) {
                    error = remoteCode === 'GATEWAY_DEVICE_REVOKED'
                        ? appError('GATEWAY_DEVICE_REVOKED', '设备凭据已被中心网关撤销，请重新配对。')
                        : appError('GATEWAY_UNAUTHORIZED', '网关拒绝登记凭据或配对码，请检查授权状态。');
                } else if (response?.status === 409) {
                    error = remoteCode === 'GATEWAY_PROTOCOL_MISMATCH'
                        ? appError('GATEWAY_PROTOCOL_MISMATCH', '网关不支持当前设备协议版本。')
                        : appError('GATEWAY_CONFLICT', '此设备已在网关登记，请先撤销原登记再重新配对。');
                } else {
                    error = appError('GATEWAY_REJECTED', '网关未接受请求，请检查登记参数或稍后重试。', { retryable: response?.status >= 500 });
                }
                error.httpStatus = response?.status ?? null;
                throw error;
            }
            let data;
            try { data = await responseJson(response); }
            catch { throw appError('GATEWAY_RESPONSE_INVALID', '网关响应格式无效，未更新本机登记。'); }
            const headerVersion = Number(response.headers?.get?.('x-gateway-protocol-version'));
            const protocolVersion = Number.isInteger(headerVersion) && headerVersion >= 1
                ? headerVersion : (Number.isInteger(data.protocolVersion) ? data.protocolVersion : null);
            return { data, status: response.status, protocolVersion };
        })();
        return await Promise.race([operation, aborted]);
    } finally {
        clearTimeout(timer);
        deps.signal?.removeEventListener('abort', abort);
        controller.abort();
    }
}

async function gatewayRequest(config, gatewayUrl, route, body, token, deps = {}) {
    return (await gatewayRequestWithMeta(config, gatewayUrl, route, body, token, deps)).data;
}

export async function joinGateway(config, { gatewayUrl, code, name, workbenchUrl, shareProjects = false }, deps = {}) {
    const target = normalizeGatewayUrl(gatewayUrl);
    const workbench = workbenchAddress(workbenchUrl);
    const label = deviceName(name);
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(code)) throw invalid('请提供有效的网关配对码。');
    if (typeof shareProjects !== 'boolean') throw invalid('项目摘要共享设置必须是布尔值。');
    return withRegistrationLock(config, async previous => {
        if (previous?.deviceToken) throw appError('DEVICE_ALREADY_REGISTERED', '本机已经登记，请先离开原网关再重新配对。');
        const identity = { schema: SCHEMA, deviceId: previous?.deviceId || `d-${randomUUID()}`, createdAt: previous?.createdAt || new Date().toISOString() };
        await writeRegistration(config, identity);
        const { data: result, protocolVersion } = await gatewayRequestWithMeta(
            config, target, 'register',
            { code, deviceId: identity.deviceId, name: label, workbenchUrl: workbench, version: VERSION },
            null, deps,
        );
        if (typeof result.gatewayId !== 'string' || !GATEWAY_ID.test(result.gatewayId)
            || typeof result.deviceToken !== 'string' || !TOKEN.test(result.deviceToken)) throw appError('GATEWAY_RESPONSE_INVALID', '网关登记响应无效，未保存连接凭据。');
        const state = {
            ...identity, gatewayId: result.gatewayId, gatewayUrl: target, deviceToken: result.deviceToken,
            name: label, workbenchUrl: workbench, shareProjects, registeredAt: new Date().toISOString(),
            ...(protocolVersion === 2 ? { protocolVersion: 2 } : {}),
        };
        await writeRegistration(config, state);
        return publicStatus(state);
    }, deps);
}

async function projectSummaries(config) {
    let catalog;
    try { catalog = JSON.parse(await fs.readFile(config.catalogPath || path.join(config.workspace, 'catalog.json'), 'utf8')); }
    catch (error) {
        if (error.code === 'ENOENT') return [];
        throw appError('DEVICE_CATALOG_INVALID', '制作台账不可读取，未向网关发送项目摘要。');
    }
    if (!Array.isArray(catalog?.productions)) throw appError('DEVICE_CATALOG_INVALID', '制作台账格式无效，未向网关发送项目摘要。');
    if (catalog.productions.length > MAX_PROJECTS) throw appError('DEVICE_PROJECT_LIMIT', `项目摘要超过 ${MAX_PROJECTS} 条，未发送不完整的项目索引。`);
    const text = value => typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value);
    const seen = new Set();
    return catalog.productions.map(item => {
        if (!item || typeof item.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.slug)
            || item.slug.length > 200 || seen.has(item.slug) || (item.id !== undefined && (typeof item.id !== 'string' || !PROJECT_ID.test(item.id)))) {
            throw appError('DEVICE_CATALOG_INVALID', '制作台账包含无效或重复编号，未发送不完整的项目索引。');
        }
        seen.add(item.slug);
        return {
            ...(item.id ? { id: item.id } : {}), slug: item.slug,
            title: text(item.title) && item.title.trim() ? item.title.trim().slice(0, 500) : item.slug,
            ...(text(item.status) && item.status.trim() && item.status.length <= 100 ? { status: item.status.trim() } : {}),
            ...(iso(item.updatedAt) ? { updatedAt: item.updatedAt } : {}),
        };
    });
}

async function sendHeartbeatProtocol(config, state, projects, deps) {
    const metadata = {
        deviceId: state.deviceId,
        name: state.name,
        workbenchUrl: state.workbenchUrl,
        version: VERSION,
        shareProjects: state.shareProjects,
    };
    const fullBody = { ...metadata, projects };
    if (Buffer.byteLength(JSON.stringify(fullBody)) > MAX_BODY_BYTES) {
        throw appError('GATEWAY_REQUEST_TOO_LARGE', '项目摘要超过网关单次请求上限，未发送不完整的项目索引。');
    }
    const digest = snapshotHash(state.shareProjects, projects);
    let useV2 = (state.protocolVersion === 2) || (deps.runtime?.protocolVersion === 2);

    if (useV2 && !deps.forceSnapshot) {
        try {
            const { data } = await gatewayRequestWithMeta(
                config, state.gatewayUrl, 'heartbeat',
                { protocolVersion: 2, ...metadata, snapshotHash: digest },
                state.deviceToken, deps,
            );
            if (data.ok !== true || data.gatewayId !== state.gatewayId || !iso(data.lastSeen)) {
                throw appError('GATEWAY_RESPONSE_INVALID', '网关心跳响应无效，未确认登记状态。');
            }
            if (data.protocolVersion === 2) {
                if (data.syncRequired === true) {
                    try {
                        const { data: snap } = await gatewayRequestWithMeta(
                            config, state.gatewayUrl, 'snapshot',
                            { protocolVersion: 2, ...fullBody, snapshotHash: digest },
                            state.deviceToken, deps,
                        );
                        if (snap.ok !== true || snap.gatewayId !== state.gatewayId || !iso(snap.lastSeen)) {
                            throw appError('GATEWAY_RESPONSE_INVALID', '网关快照响应无效，未确认登记状态。');
                        }
                        return { result: snap, protocolVersion: 2 };
                    } catch (error) {
                        if (error.httpStatus !== 404 && error.code !== 'GATEWAY_PROTOCOL_MISMATCH') throw error;
                        useV2 = false;
                    }
                } else {
                    return { result: data, protocolVersion: 2 };
                }
            } else {
                return { result: data, protocolVersion: 1 };
            }
        } catch (error) {
            if (error.httpStatus === 400 || error.httpStatus === 404 || error.code === 'GATEWAY_PROTOCOL_MISMATCH') {
                useV2 = false;
            } else {
                throw error;
            }
        }
    }

    if (useV2 && deps.forceSnapshot) {
        try {
            const { data: snap } = await gatewayRequestWithMeta(
                config, state.gatewayUrl, 'snapshot',
                { protocolVersion: 2, ...fullBody, snapshotHash: digest },
                state.deviceToken, deps,
            );
            if (snap.ok !== true || snap.gatewayId !== state.gatewayId || !iso(snap.lastSeen)) {
                throw appError('GATEWAY_RESPONSE_INVALID', '网关快照响应无效，未确认登记状态。');
            }
            return { result: snap, protocolVersion: 2 };
        } catch (error) {
            if (error.httpStatus !== 404 && error.code !== 'GATEWAY_PROTOCOL_MISMATCH') throw error;
            useV2 = false;
        }
    }

    const { data, protocolVersion } = await gatewayRequestWithMeta(
        config, state.gatewayUrl, 'heartbeat', fullBody, state.deviceToken, deps,
    );
    if (data.ok !== true || data.gatewayId !== state.gatewayId || !iso(data.lastSeen)) {
        throw appError('GATEWAY_RESPONSE_INVALID', '网关心跳响应无效，未确认登记状态。');
    }
    return { result: data, protocolVersion: protocolVersion === 2 ? 2 : 1 };
}

export async function heartbeatGateway(config, deps = {}) {
    const previous = await readRegistration(config);
    if (!previous?.deviceToken) return publicStatus(previous);
    const persistHeartbeat = deps.persistHeartbeat !== false;
    const runtime = deps.runtime || null;

    if (!persistHeartbeat) {
        const projects = previous.shareProjects ? await projectSummaries(config) : [];
        try {
            const { result, protocolVersion } = await sendHeartbeatProtocol(config, previous, projects, deps);
            if (runtime) {
                runtime.protocolVersion = protocolVersion;
                runtime.lastHeartbeatAt = result.lastSeen;
                runtime.lastErrorCode = null;
            }
            const needsProtocolUpdate = (protocolVersion === 2 && previous.protocolVersion !== 2)
                || (protocolVersion === 1 && previous.protocolVersion === 2);
            const needsErrorClear = Boolean(previous.lastErrorCode);
            if (needsProtocolUpdate || needsErrorClear) {
                await withRegistrationLock(config, async state => {
                    if (!state?.deviceToken) return;
                    if (protocolVersion === 2) state.protocolVersion = 2;
                    else delete state.protocolVersion;
                    delete state.lastErrorCode;
                    state.lastHeartbeatAt = result.lastSeen;
                    await writeRegistration(config, state);
                }, deps);
            }
            return { ...publicStatus(previous, runtime), sharedProjectCount: projects.length };
        } catch (error) {
            if (error.code !== 'GATEWAY_CANCELLED') {
                const nextCode = /^GATEWAY_[A-Z_]+$/.test(error.code || '') ? error.code : 'GATEWAY_UNAVAILABLE';
                if (runtime) runtime.lastErrorCode = nextCode;
                if (previous.lastErrorCode !== nextCode) {
                    await withRegistrationLock(config, async state => {
                        if (!state?.deviceToken) return;
                        state.lastErrorCode = nextCode;
                        await writeRegistration(config, state);
                    }, deps).catch(() => {});
                }
            }
            throw error;
        }
    }

    return withRegistrationLock(config, async state => {
        if (!state?.deviceToken) return publicStatus(state);
        const projects = state.shareProjects ? await projectSummaries(config) : [];
        try {
            const { result, protocolVersion } = await sendHeartbeatProtocol(config, state, projects, deps);
            state.lastHeartbeatAt = result.lastSeen;
            if (protocolVersion === 2) state.protocolVersion = 2;
            else delete state.protocolVersion;
            delete state.lastErrorCode;
            await writeRegistration(config, state);
            if (runtime) {
                runtime.protocolVersion = protocolVersion;
                runtime.lastHeartbeatAt = result.lastSeen;
                runtime.lastErrorCode = null;
            }
            return { ...publicStatus(state, runtime), sharedProjectCount: projects.length };
        } catch (error) {
            if (error.code !== 'GATEWAY_CANCELLED') {
                state.lastErrorCode = /^GATEWAY_[A-Z_]+$/.test(error.code || '') ? error.code : 'GATEWAY_UNAVAILABLE';
                if (runtime) runtime.lastErrorCode = state.lastErrorCode;
                await writeRegistration(config, state);
            }
            throw error;
        }
    }, deps);
}

export async function setRegistrationOptions(config, options, deps = {}) {
    const allowed = ['gatewayUrl', 'shareProjects', 'name', 'workbenchUrl'];
    if (!options || typeof options !== 'object' || Array.isArray(options)
        || !Object.keys(options).length || Object.keys(options).some(key => !allowed.includes(key))) {
        throw invalid('设备登记设置无效。');
    }
    const next = {};
    if (options.gatewayUrl !== undefined) next.gatewayUrl = normalizeGatewayUrl(options.gatewayUrl);
    if (options.shareProjects !== undefined) {
        if (typeof options.shareProjects !== 'boolean') throw invalid('项目摘要共享设置必须是布尔值。');
        next.shareProjects = options.shareProjects;
    }
    if (options.name !== undefined) next.name = deviceName(options.name);
    if (options.workbenchUrl !== undefined) next.workbenchUrl = workbenchAddress(options.workbenchUrl);
    await withRegistrationLock(config, async state => {
        if (!state?.deviceToken) throw appError('DEVICE_NOT_REGISTERED', '本机尚未登记到网关。');
        const updated = { ...state, ...next };
        if (next.gatewayUrl !== undefined && next.gatewayUrl !== state.gatewayUrl) {
            delete updated.protocolVersion;
        }
        await writeRegistration(config, updated);
    }, deps);
    return heartbeatGateway(config, { ...deps, forceSnapshot: true });
}

export async function leaveGateway(config, { force = false } = {}, deps = {}) {
    if (typeof force !== 'boolean') throw invalid('force 必须是布尔值。');
    const previous = await readRegistration(config);
    if (!previous) return { ...publicStatus(null), remoteRevoked: false };
    return withRegistrationLock(config, async state => {
        let remoteRevoked = false;
        if (state?.deviceToken && !force) {
            const result = await gatewayRequest(config, state.gatewayUrl, 'unregister', { deviceId: state.deviceId }, state.deviceToken, deps);
            if (result.ok !== true || result.deviceId !== state.deviceId) throw appError('GATEWAY_RESPONSE_INVALID', '网关撤销响应无效，本机连接仍保留。');
            remoteRevoked = true;
        }
        const retained = { schema: SCHEMA, deviceId: state.deviceId, createdAt: state.createdAt,
            name: state.name, workbenchUrl: state.workbenchUrl, shareProjects: false };
        await writeRegistration(config, retained);
        return { ...publicStatus(retained), remoteRevoked };
    }, deps);
}

export function startRegistrationHeartbeat(config, deps = {}) {
    const intervalMs = deps.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw invalid('心跳间隔设置无效。');
    const controller = new AbortController();
    const runtime = { protocolVersion: null, lastHeartbeatAt: null, lastErrorCode: null, revoked: false };
    let stopped = false;
    let pending;
    let hadError = false;
    const heartbeat = () => {
        if (stopped || runtime.revoked) return Promise.resolve(null);
        if (pending) return pending;
        pending = heartbeatGateway(config, {
            ...deps,
            runtime,
            persistHeartbeat: false,
            signal: controller.signal,
        }).then(result => {
            if (hadError && result?.registered) {
                hadError = false;
                try { deps.onRecovered?.(result); } catch { /* Ignore observer errors. */ }
            }
            return result;
        }).catch(error => {
            hadError = true;
            if (error?.code === 'GATEWAY_DEVICE_REVOKED') runtime.revoked = true;
            try { deps.onError?.(error); } catch { /* Reporting failures cannot interrupt local work. */ }
            return null;
        }).finally(() => { pending = null; });
        return pending;
    };
    const ready = heartbeat();
    const timer = setInterval(() => { void heartbeat(); }, intervalMs);
    timer.unref?.();
    return {
        ready, heartbeat, runtime,
        async stop() {
            stopped = true;
            clearInterval(timer);
            controller.abort();
            await pending;
        },
    };
}
