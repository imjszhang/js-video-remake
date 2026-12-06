import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { appError } from '../errors.js';

const PROTOCOL = '2025-03-26';
const MAX_REPLY_BYTES = 1024 * 1024;
const MAX_ASSET_BYTES = 512 * 1024 * 1024;
const MAX_ASSET_META_BYTES = 64 * 1024;
const ASSET_ID_RE = /^[a-f0-9]{32}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const REQUIRED_TOOLS = ['server_info', 'validate_workflow', 'upload_file', 'run_workflow', 'job', 'fetch_outputs'];

export function parseHubUrl(value) {
    let url;
    try {
        url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
            || !/^\/mcp\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*\/?$/.test(url.pathname)) throw new Error();
    } catch {
        throw new Error('hubUrl 必须是无凭据、查询参数及片段的 HTTP(S) /mcp/<服务ID> 地址。');
    }
    url.pathname = url.pathname.replace(/\/$/, '');
    const service = url.pathname.slice('/mcp/'.length);
    if (service === 'default') throw new Error('视频接入需要 ComfyUI 专用入口，不能使用 /mcp/default。');
    return { url: url.href, origin: url.origin, service };
}

export async function readHubToken(file) {
    if (!file) throw new Error('请配置 hubTokenFile 或 COMFY_MCP_HUB_TOKEN_FILE。');
    let token;
    let handle;
    try {
        if ((await fs.lstat(file)).isSymbolicLink()) throw new Error();
        handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 512 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error();
        token = (await handle.readFile('utf8')).trim();
    } catch {
        throw new Error('无法读取 Hub 设备令牌文件；请使用普通文件并设置仅本人可读写（chmod 600）。');
    } finally {
        await handle?.close();
    }
    if (!/^mcp_hub_[A-Za-z0-9_-]{32,128}$/.test(token)) {
        throw new Error('Hub 令牌文件必须只有一条有效设备令牌，不能使用网关管理员密钥。');
    }
    return token;
}

function replyFrom(value, id) {
    const values = Array.isArray(value) ? value : [value];
    return values.find((item) => item?.jsonrpc === '2.0' && item.id === id && ('result' in item || 'error' in item));
}

// A small read-only MCP health probe, not a generation client. It supports the
// two response formats of Streamable HTTP and never retries a tool call.
async function readReply(response, id) {
    const type = (response.headers.get('content-type') || '').split(';')[0];
    if (!['application/json', 'text/event-stream'].includes(type) || !response.body) {
        await response.body?.cancel();
        throw new Error('Hub 返回了不支持的 MCP 响应。');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    const parse = (value) => {
        try { return replyFrom(JSON.parse(value), id); }
        catch { throw new Error('Hub 返回了无效 MCP JSON。'); }
    };
    try {
        while (true) {
            const { done, value } = await reader.read();
            size += value?.byteLength || 0;
            if (size > MAX_REPLY_BYTES) throw new Error('Hub MCP 响应过大。');
            text += decoder.decode(value, { stream: !done });
            if (type === 'text/event-stream') {
                let match;
                while ((match = /\r?\n\r?\n/.exec(text))) {
                    const frame = text.slice(0, match.index);
                    text = text.slice(match.index + match[0].length);
                    const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
                        .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
                    if (data) {
                        const result = parse(data);
                        if (result) return result;
                    }
                }
            }
            if (done) break;
        }
        const result = type === 'application/json' ? parse(text) : undefined;
        if (!result) throw new Error('Hub 没有返回匹配的 MCP 响应。');
        return result;
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export async function probeHub(settings, { fetchImpl = fetch, timeoutMs = 15000, requiredTools = REQUIRED_TOOLS, signal, token: suppliedToken } = {}) {
    const { url } = parseHubUrl(settings.hubUrl);
    signal?.throwIfAborted();
    const token = suppliedToken === undefined ? await readHubToken(settings.hubTokenFile) : suppliedToken;
    if (typeof token !== 'string' || !/^mcp_hub_[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error('Hub 设备令牌格式无效。');
    if (!Array.isArray(requiredTools) || requiredTools.some((name) => typeof name !== 'string' || !name)) {
        throw new Error('Hub 工具检查列表无效。');
    }
    let session;
    let protocol;
    let sequence = 0;
    async function rpc(method, params, notification = false) {
        const id = notification ? undefined : ++sequence;
        const headers = {
            Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(session ? { 'Mcp-Session-Id': session } : {}),
            ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
        };
        let response;
        try {
            signal?.throwIfAborted();
            const timeoutSignal = AbortSignal.timeout(timeoutMs);
            response = await fetchImpl(url, {
                method: 'POST', headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
                body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) }),
            });
        } catch {
            throw new Error('Hub 连接失败或超时；请检查地址及网络。');
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`Hub 返回 HTTP ${response.status}；请检查设备令牌和服务权限。`);
        }
        if (notification) {
            await response.body?.cancel();
            return;
        }
        let reply;
        try { reply = await readReply(response, id); }
        catch { throw new Error('Hub MCP 响应无效、不完整或读取超时。'); }
        if (reply.error || !reply.result) throw new Error('Hub 拒绝了 MCP 检查请求。');
        if (method === 'initialize') session = response.headers.get('mcp-session-id');
        return reply.result;
    }
    try {
        const initialized = await rpc('initialize', {
            protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'video-remake-doctor', version: '1.0.0' },
        });
        if (initialized.protocolVersion !== PROTOCOL) throw new Error('Hub 未协商到受支持的 MCP 检查协议。');
        protocol = initialized.protocolVersion;
        await rpc('notifications/initialized', undefined, true);
        const names = new Set();
        let cursor;
        for (let page = 0; page < 20; page++) {
            const catalog = await rpc('tools/list', cursor ? { cursor } : {});
            for (const tool of catalog.tools || []) names.add(tool.name);
            cursor = catalog.nextCursor;
            if (!cursor) break;
        }
        if (cursor) throw new Error('Hub 工具目录分页过多。');
        if (requiredTools.some((name) => !names.has(name))) {
            throw new Error('设备缺少所选工作流需要的工具；请检查 ComfyUI 服务和设备权限。');
        }
        const info = await rpc('tools/call', { name: 'server_info', arguments: {} });
        if (info.isError) throw new Error('Hub 的 ComfyUI 状态检查失败。');
        let result = info.structuredContent;
        if (!result) {
            try { result = JSON.parse(info.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n')); }
            catch { throw new Error('Hub 未返回有效的 ComfyUI 状态。'); }
        }
        if (result.bridge !== 'running' || result.remote?.online !== true) {
            throw new Error('Hub 已连接，但 ComfyUI 桥接或远端服务尚未就绪。');
        }
        const version = typeof result.remote.version === 'string' && /^[\w.+-]{1,50}$/.test(result.remote.version)
            && !/mcp_hub_[A-Za-z0-9_-]{32,128}/.test(result.remote.version) && !result.remote.version.includes(token)
            ? result.remote.version : '';
        return { version, tools: names.size };
    } finally {
        if (session) {
            try {
                const response = await fetchImpl(url, {
                    method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)),
                    headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': session, 'MCP-Protocol-Version': protocol || PROTOCOL },
                });
                await response.body?.cancel();
            } catch { /* A health probe never makes session cleanup a readiness signal. */ }
        }
    }
}

function parseToolPayload(result) {
    if (result?.structuredContent && typeof result.structuredContent === 'object') {
        return result.structuredContent;
    }
    const text = Array.isArray(result?.content)
        ? result.content.filter((item) => item?.type === 'text' && typeof item.text === 'string').map((item) => item.text).join('\n').trim()
        : '';
    if (!text) return {};
    try { return JSON.parse(text); }
    catch { return { text }; }
}

async function readSmallAssetJson(response) {
    if (!response.body) throw appError('HUB_RESPONSE_INVALID', 'Hub 未返回素材信息。');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > MAX_ASSET_META_BYTES) throw appError('HUB_RESPONSE_INVALID', 'Hub 素材响应过大。');
        chunks.push(Buffer.from(chunk));
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw appError('HUB_RESPONSE_INVALID', 'Hub 素材响应不是有效 JSON。'); }
}

function parseDownloadLength(response, expectedHash) {
    const value = response.headers.get('content-length');
    if (value === null) {
        if (expectedHash) return undefined;
        throw appError('HUB_RESPONSE_INVALID', '下载响应缺少文件长度，需要提供 sha256 校验。');
    }
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw appError('HUB_RESPONSE_INVALID', '下载响应的文件长度无效。');
    }
    if (Number(value) > MAX_ASSET_BYTES) throw appError('HUB_FILE_TOO_LARGE', '文件超过 512 MiB 下载上限。');
    return Number(value);
}

/**
 * Reusable MCP Hub client for background media workers (tools/call + /assets transfer).
 * Keeps token reading, SHA-256 verification and proxy transport consistent with probeHub.
 */
export function createHubClient(settings, { fetchImpl = fetch, timeoutMs = 120000, transferTimeoutMs = 10 * 60 * 1000, signal, token: suppliedToken } = {}) {
    const parsed = parseHubUrl(settings.hubUrl);
    let cachedToken = suppliedToken;
    let session = null;
    let protocol = null;
    let sequence = 0;
    let readyPromise = null;

    async function resolveToken() {
        if (cachedToken !== undefined) {
            if (typeof cachedToken !== 'string' || !/^mcp_hub_[A-Za-z0-9_-]{32,128}$/.test(cachedToken)) {
                throw appError('HUB_TOKEN_INVALID', 'Hub 设备令牌格式无效。');
            }
            return cachedToken;
        }
        cachedToken = await readHubToken(settings.hubTokenFile);
        return cachedToken;
    }

    function combineSignal(ms, localSignal) {
        const timeout = AbortSignal.timeout(ms);
        const list = [timeout];
        if (signal) list.push(signal);
        if (localSignal) list.push(localSignal);
        return list.length === 1 ? timeout : AbortSignal.any(list);
    }

    async function rpc(method, params, { notification = false, callSignal } = {}) {
        const token = await resolveToken();
        const id = notification ? undefined : ++sequence;
        const headers = {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(session ? { 'Mcp-Session-Id': session } : {}),
            ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
        };
        let response;
        try {
            response = await fetchImpl(parsed.url, {
                method: 'POST',
                headers,
                redirect: 'error',
                signal: combineSignal(timeoutMs, callSignal),
                body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) }),
            });
        } catch (error) {
            if (error?.name === 'AbortError' && (signal?.aborted || callSignal?.aborted)) throw appError('ABORTED', 'Hub 请求已取消。');
            throw appError('HUB_CONNECTION_FAILED', 'Hub 连接失败或超时；请检查网络及远端状态。');
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw appError('HUB_HTTP_ERROR', `Hub 返回 HTTP ${response.status}；请检查设备令牌和权限。`);
        }
        if (notification) {
            await response.body?.cancel().catch(() => {});
            return undefined;
        }
        const reply = await readReply(response, id);
        if (reply.error || !reply.result) {
            throw appError('HUB_RPC_ERROR', reply.error?.message || 'Hub 拒绝了 MCP 请求。');
        }
        if (method === 'initialize') session = response.headers.get('mcp-session-id');
        return reply.result;
    }

    async function ensureSession(callSignal) {
        if (protocol) return;
        if (!readyPromise) {
            readyPromise = (async () => {
                const initialized = await rpc('initialize', {
                    protocolVersion: PROTOCOL,
                    capabilities: {},
                    clientInfo: { name: 'video-remake-worker', version: '1.0.0' },
                }, { callSignal });
                if (initialized.protocolVersion !== PROTOCOL) {
                    throw appError('HUB_PROTOCOL_UNSUPPORTED', 'Hub 未协商到受支持的 MCP 协议。');
                }
                protocol = initialized.protocolVersion;
                await rpc('notifications/initialized', undefined, { notification: true, callSignal });
            })().catch((error) => {
                readyPromise = null;
                protocol = null;
                session = null;
                throw error;
            });
        }
        await readyPromise;
    }

    async function listTools({ callSignal } = {}) {
        await ensureSession(callSignal);
        const result = await rpc('tools/list', {}, { callSignal });
        return Array.isArray(result?.tools) ? result.tools : [];
    }

    async function callTool(name, args = {}, { callSignal } = {}) {
        await ensureSession(callSignal);
        const result = await rpc('tools/call', { name, arguments: args }, { callSignal });
        const payload = parseToolPayload(result);
        if (result.isError) {
            const detail = typeof payload?.error === 'string' ? payload.error : typeof payload?.text === 'string' ? payload.text : `Hub 工具 ${name} 执行失败。`;
            throw appError('HUB_TOOL_ERROR', detail, { data: payload });
        }
        return payload;
    }

    async function uploadAsset(filePath, { filename, callSignal } = {}) {
        const token = await resolveToken();
        let handle;
        let source;
        let body;
        try {
            const lst = await fs.lstat(filePath);
            if (!lst.isFile() || lst.isSymbolicLink()) throw appError('HUB_FILE_INVALID', '只能上传普通文件，不能使用符号链接。');
            handle = await fs.open(filePath, 'r');
            const stat = await handle.stat();
            if (stat.size > MAX_ASSET_BYTES) throw appError('HUB_FILE_TOO_LARGE', '文件超过 512 MiB 上传上限。');
            const hash = createHash('sha256');
            let bytes = 0;
            source = handle.createReadStream({ autoClose: false });
            body = Readable.from((async function* () {
                for await (const chunk of source) {
                    bytes += chunk.length;
                    if (bytes > MAX_ASSET_BYTES || bytes > stat.size) throw appError('HUB_FILE_CHANGED', '上传中文件发生变化。');
                    hash.update(chunk);
                    yield chunk;
                }
                if (bytes !== stat.size) throw appError('HUB_FILE_CHANGED', '上传中文件长度变化。');
            })());
            const url = new URL('/assets', parsed.origin);
            url.searchParams.set('service', parsed.service);
            url.searchParams.set('filename', filename || path.basename(filePath));
            const response = await fetchImpl(url.href, {
                method: 'PUT',
                redirect: 'error',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': String(stat.size),
                    Accept: 'application/json',
                },
                body,
                duplex: 'half',
                signal: combineSignal(transferTimeoutMs, callSignal),
            });
            if (response.status !== 201) {
                await response.body?.cancel().catch(() => {});
                throw appError('HUB_HTTP_ERROR', `Hub 上传返回 HTTP ${response.status}。`);
            }
            const asset = await readSmallAssetJson(response);
            const sha256 = hash.digest('hex');
            if (!asset || !ASSET_ID_RE.test(asset.id) || asset.service !== parsed.service
                || asset.bytes !== stat.size || bytes !== stat.size || asset.sha256 !== sha256) {
                throw appError('HUB_RESPONSE_INVALID', 'Hub 素材上传校验不一致。');
            }
            return { id: asset.id, service: asset.service, name: filename || path.basename(filePath), bytes, sha256, download_path: `/assets/${asset.id}` };
        } finally {
            body?.destroy();
            source?.destroy();
            await handle?.close().catch(() => {});
        }
    }

    async function downloadAsset(assetId, outPath, expectedSha256, { callSignal } = {}) {
        if (!ASSET_ID_RE.test(assetId || '')) throw appError('HUB_ARGUMENT_INVALID', '素材 ID 无效。');
        if (expectedSha256 !== undefined && !SHA256_RE.test(expectedSha256)) throw appError('HUB_ARGUMENT_INVALID', '预期 SHA-256 无效。');
        try {
            await fs.lstat(outPath);
            throw appError('ALREADY_EXISTS', '下载目标已存在，拒绝覆盖。');
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        const token = await resolveToken();
        const response = await fetchImpl(new URL(`/assets/${assetId}`, parsed.origin).href, {
            method: 'GET',
            redirect: 'error',
            headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'identity' },
            signal: combineSignal(transferTimeoutMs, callSignal),
        });
        if (response.status !== 200) {
            await response.body?.cancel().catch(() => {});
            throw appError('HUB_HTTP_ERROR', `Hub 下载返回 HTTP ${response.status}。`);
        }
        const length = parseDownloadLength(response, expectedSha256);
        const encoding = response.headers.get('content-encoding');
        if ((encoding && encoding.toLowerCase() !== 'identity') || !response.body) {
            await response.body?.cancel().catch(() => {});
            throw appError('HUB_RESPONSE_INVALID', '下载响应流格式无效。');
        }
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        const temporary = path.join(path.dirname(outPath), `.${path.basename(outPath)}.${randomUUID()}.part`);
        let handle = await fs.open(temporary, 'wx', 0o600);
        let bytes = 0;
        const hash = createHash('sha256');
        try {
            const verify = new Transform({
                transform(chunk, _encoding, callback) {
                    bytes += chunk.length;
                    if (bytes > MAX_ASSET_BYTES || (length !== undefined && bytes > length)) {
                        callback(appError('HUB_DOWNLOAD_INVALID', '下载超过声明长度或上限。'));
                        return;
                    }
                    hash.update(chunk);
                    callback(null, chunk);
                },
            });
            await pipeline(Readable.fromWeb(response.body), verify, handle.createWriteStream(), { signal: combineSignal(transferTimeoutMs, callSignal) });
            handle = null;
            const sha256 = hash.digest('hex');
            if ((length !== undefined && bytes !== length) || (expectedSha256 && sha256 !== expectedSha256.toLowerCase())) {
                throw appError('HUB_DOWNLOAD_INVALID', '下载文件长度或 SHA-256 校验失败。');
            }
            await fs.link(temporary, outPath);
            return { id: assetId, path: outPath, bytes, sha256 };
        } finally {
            await handle?.close().catch(() => {});
            await fs.unlink(temporary).catch(() => {});
            await response.body?.cancel().catch(() => {});
        }
    }

    async function close() {
        const currentSession = session;
        const currentProtocol = protocol;
        session = null;
        protocol = null;
        readyPromise = null;
        if (!currentSession) return;
        try {
            const token = await resolveToken();
            const response = await fetchImpl(parsed.url, {
                method: 'DELETE',
                redirect: 'error',
                signal: AbortSignal.timeout(3000),
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Mcp-Session-Id': currentSession,
                    'MCP-Protocol-Version': currentProtocol || PROTOCOL,
                },
            });
            await response.body?.cancel().catch(() => {});
        } catch { /* ignore cleanup failure */ }
    }

    return { service: parsed.service, listTools, callTool, uploadAsset, downloadAsset, close };
}
