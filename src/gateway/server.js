import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fields, gatewayError, MAX_BODY_BYTES, SESSION_TTL_MS, workbenchUrl } from './protocol.js';
import { createPairing, createSession, deleteSession, heartbeatDevice, listGatewayDevices, listGatewayProjects,
    gatewayDataDir, registerDevice, requireInitialized, revokeGatewayDevice, unregisterDevice } from './store.js';

const API = '/api/gateway';
const COOKIE = 'remake_gateway_session';
export const GATEWAY_ASSETS = new Map([
    ['/', ['gateway.html', 'text/html; charset=utf-8']],
    ['/gateway.js', ['gateway.js', 'text/javascript; charset=utf-8']],
    ['/gateway.css', ['gateway.css', 'text/css; charset=utf-8']],
]);

function json(response, status, value, head = false) {
    const body = JSON.stringify(value);
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    response.end(head ? undefined : body);
}

function auth(request) {
    const authorization = request.headers.authorization;
    const bearer = typeof authorization === 'string' && /^Bearer [A-Za-z0-9_-]{43}$/.test(authorization) ? authorization.slice(7) : undefined;
    const session = String(request.headers.cookie || '').split(';').map(part => part.trim())
        .find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    return { bearer, session: /^[A-Za-z0-9_-]{43}$/.test(session || '') ? session : undefined };
}

async function body(request) {
    if (request.headers['content-length'] && Number(request.headers['content-length']) > MAX_BODY_BYTES) {
        request.resume();
        throw gatewayError('GATEWAY_TOO_LARGE', '网关请求超过 1 MiB 上限。', 413);
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            request.resume();
            throw gatewayError('GATEWAY_TOO_LARGE', '网关请求超过 1 MiB 上限。', 413);
        }
        chunks.push(chunk);
    }
    if (!size) return {};
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
        throw gatewayError('GATEWAY_INVALID', '网关写入请求需要 application/json。', 415);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw gatewayError('GATEWAY_INVALID', '请求不是有效的 JSON。'); }
}

function responseHeaders(response, secure) {
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader('Pragma', 'no-cache');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'");
    if (secure) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

export async function createGatewayServer(config, deps = {}) {
    await requireInitialized(config);
    const publicUrl = config.gateway?.publicUrl ? new URL(workbenchUrl(config.gateway.publicUrl)) : null;
    const publicPath = publicUrl ? `${publicUrl.pathname.replace(/\/$/, '')}/` : '/';
    const attempts = new Map();
    function limit(request, route, failed = false) {
        const key = `${request.socket.remoteAddress}:${route}`;
        const at = Date.now();
        for (const [address, item] of attempts) if (item.until <= at) attempts.delete(address);
        const previous = attempts.get(key);
        if (!failed && previous?.count >= 12) throw gatewayError('GATEWAY_RATE_LIMIT', '认证尝试过于频繁，请稍后重试。', 429);
        if (failed) {
            if (!previous && attempts.size >= 1000) attempts.delete(attempts.keys().next().value);
            attempts.set(key, { count: (previous?.count || 0) + 1, until: previous?.until || at + 60000 });
        }
    }
    const server = http.createServer({ maxHeaderSize: 16384 }, async (request, response) => {
        const secure = Boolean(request.socket.encrypted) || publicUrl?.protocol === 'https:';
        responseHeaders(response, secure);
        let route;
        try {
            const hostOrigin = new URL(`http://${request.headers.host || 'localhost'}`).origin;
            const origin = request.headers['x-gateway-proxy'] === '1' ? hostOrigin : publicUrl?.origin || hostOrigin;
            const localOrigin = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(hostOrigin).hostname)
                && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)
                && await fs.access(path.join(gatewayDataDir(config), 'admin-token')).then(() => true, () => false);
            const url = new URL(request.url, origin);
            route = url.pathname;
            if (publicPath !== '/' && route === publicPath.slice(0, -1) && ['GET', 'HEAD'].includes(request.method)) {
                response.writeHead(308, { Location: publicPath }); response.end(); return;
            }
            if (publicPath !== '/' && route.startsWith(publicPath)) route = `/${route.slice(publicPath.length)}`;
            const method = request.method;
            const read = method === 'GET' || method === 'HEAD';
            if (!read) {
                if (request.headers.origin && request.headers.origin !== origin && !(localOrigin && request.headers.origin === hostOrigin) || request.headers['sec-fetch-site'] === 'cross-site') {
                    throw gatewayError('GATEWAY_FORBIDDEN', '请从同一网关页面发起操作。', 403);
                }
                if (url.search) throw gatewayError('GATEWAY_INVALID', '网关写入请求不接受查询参数。');
            }
            if (route === '/status' && read) {
                const { devices } = await listGatewayDevices(config, deps);
                const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
                const rows = devices.map(({ name, online, lastSeen }) =>
                    `<tr><td>${escape(name)}</td><td>${online ? '在线' : '离线'}</td><td>${escape(lastSeen.replace('T', ' ').slice(0, 19))}</td></tr>`
                ).join('');
                const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>设备状态</title><main><h1>设备状态</h1><table cellpadding="6"><thead><tr><th>设备名称</th><th>在线状态</th><th>最近心跳（UTC）</th></tr></thead><tbody>${rows}</tbody></table></main></html>`;
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                response.end(method === 'HEAD' ? undefined : page);
                return;
            }
            if (route === `${API}/health` && read) return json(response, 200, { ok: true, service: 'video-remake-gateway' }, method === 'HEAD');
            const credentials = auth(request);
            const localHost = new URL(hostOrigin).hostname;
            const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
            if (!credentials.bearer && !credentials.session && !request.headers['x-gateway-proxy'] && localPeer
                && ['localhost', '127.0.0.1', '[::1]'].includes(localHost)) {
                try {
                    credentials.bearer = (await fs.readFile(path.join(gatewayDataDir(config), 'admin-token'), 'utf8')).trim();
                } catch (error) {
                    if (error.code !== 'ENOENT') throw gatewayError('GATEWAY_AUTH_FILE', '本机认证文件不可读取。', 503);
                }
            }
            if (route === `${API}/session` && method === 'POST') {
                limit(request, route);
                const result = await createSession(config, await body(request), deps);
                response.setHeader('Set-Cookie', `${COOKIE}=${result.sessionToken}; Path=${publicPath}; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`);
                return json(response, 200, { ok: true, gatewayId: result.gatewayId });
            }
            if (route === `${API}/session` && method === 'DELETE') {
                fields(await body(request), []);
                const result = await deleteSession(config, credentials.session);
                response.setHeader('Set-Cookie', `${COOKIE}=; Path=${publicPath}; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`);
                return json(response, 200, result);
            }
            if (route === `${API}/devices` && read) return json(response, 200, await listGatewayDevices(config, deps, credentials), method === 'HEAD');
            if (route === `${API}/projects` && read) return json(response, 200, await listGatewayProjects(config, deps, credentials), method === 'HEAD');
            if (route === `${API}/pairings` && method === 'POST') {
                fields(await body(request), []);
                return json(response, 201, await createPairing(config, deps, credentials));
            }
            if (route === `${API}/register` && method === 'POST') {
                limit(request, route);
                return json(response, 201, await registerDevice(config, await body(request), deps));
            }
            if (route === `${API}/heartbeat` && method === 'POST') return json(response, 200, await heartbeatDevice(config, await body(request), credentials.bearer, deps));
            if (route === `${API}/unregister` && method === 'POST') return json(response, 200, await unregisterDevice(config, await body(request), credentials.bearer));
            const removing = /^\/api\/gateway\/devices\/([a-z0-9-]+)$/.exec(route);
            if (removing && method === 'DELETE') {
                fields(await body(request), []);
                return json(response, 200, await revokeGatewayDevice(config, removing[1], deps, credentials));
            }
            if (read && GATEWAY_ASSETS.has(route)) {
                const [name, contentType] = GATEWAY_ASSETS.get(route);
                let content;
                try { content = await fs.readFile(fileURLToPath(new URL(`../../web/${name}`, import.meta.url))); }
                catch (error) { if (error.code === 'ENOENT') throw gatewayError('GATEWAY_NOT_FOUND', '网关页面资源尚未安装。', 404); throw error; }
                response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': content.length });
                response.end(method === 'HEAD' ? undefined : content); return;
            }
            throw gatewayError('GATEWAY_NOT_FOUND', '网关入口不存在。', 404);
        } catch (error) {
            if ([`${API}/session`, `${API}/register`].includes(route) && [400, 401].includes(error.status)) limit(request, route, true);
            if (!response.headersSent && !response.destroyed) {
                json(response, error.status || 500, { error: error.status ? error.message : '网关操作失败，请检查服务端状态。', code: error.status ? error.code : 'GATEWAY_FAILED' });
            }
        }
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 15000;
    server.keepAliveTimeout = 5000;
    return server;
}
