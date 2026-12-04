import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { resolveConfig } from '../src/config.js';
import { normalizeGatewayUrl } from '../src/gateway/config.js';
import { joinGateway, registrationStatus, heartbeatGateway, setRegistrationOptions, leaveGateway, startRegistrationHeartbeat } from '../src/gateway/client.js';

const gatewayId = `g-${randomUUID()}`;
const token = randomBytes(32).toString('base64url');
const code = randomBytes(16).toString('base64url');
const lastSeen = '2026-12-04T01:02:03.000Z';
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const joinOptions = { gatewayUrl: 'https://gateway.example/base/', code, name: '创作电脑', workbenchUrl: 'http://workbench.example/editor/' };

async function fixture(t) {
    const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-client-')));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const config = resolveConfig({ workspace, includeGateway: true }, {}, workspace);
    const calls = [];
    const fetchImpl = async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ url, options, body });
        if (url.endsWith('/register')) return response({ gatewayId, deviceToken: token });
        if (url.endsWith('/unregister')) return response({ ok: true, deviceId: body.deviceId });
        return response({ ok: true, gatewayId, lastSeen });
    };
    return { workspace, config, calls, fetchImpl, file: path.join(workspace, '.device-registration.json') };
}

test('gateway configuration follows overrides, environment, file and defaults without writing data', async t => {
    const f = await fixture(t);
    assert.deepEqual(f.config.gateway, { host: '127.0.0.1', port: 8787, offlineAfterMs: 90000,
        dataDir: path.join(f.workspace, '.gateway'), publicUrl: null, deviceFile: f.file });
    assert.deepEqual(await fs.readdir(f.workspace), []);
    await fs.writeFile(path.join(f.workspace, 'video-remake.json'), JSON.stringify({ gateway: { host: 'localhost', port: 9000,
        offlineAfterMs: 1000, dataDir: 'file-data', publicUrl: 'https://file.example/gateway/' } }));
    const configured = resolveConfig({ workspace: f.workspace, includeGateway: true }, {}, f.workspace).gateway;
    assert.equal(configured.port, 9000);
    assert.equal(configured.dataDir, path.join(f.workspace, 'file-data'));
    assert.equal(configured.publicUrl, 'https://file.example/gateway');
    const env = { VIDEO_REMAKE_GATEWAY_HOST: '0.0.0.0', VIDEO_REMAKE_GATEWAY_PORT: '9100',
        VIDEO_REMAKE_GATEWAY_DATA_DIR: 'env-data', VIDEO_REMAKE_GATEWAY_OFFLINE_AFTER_MS: '2000', VIDEO_REMAKE_GATEWAY_PUBLIC_URL: 'https://env.example/' };
    assert.equal(resolveConfig({ workspace: f.workspace, includeGateway: true }, env, f.workspace).gateway.port, 9100);
    const overrides = resolveConfig({ workspace: f.workspace, includeGateway: true, gatewayHost: '::1', gatewayPort: 9200, gatewayDataDir: 'override-data',
        gatewayOfflineAfterMs: 3000, gatewayPublicUrl: 'https://override.example/prefix/' }, env, f.workspace).gateway;
    assert.equal(overrides.host, '::1');
    assert.equal(overrides.port, 9200);
    assert.equal(overrides.offlineAfterMs, 3000);
    assert.equal(overrides.dataDir, path.join(f.workspace, 'override-data'));
    assert.equal(overrides.publicUrl, 'https://override.example/prefix');
    for (const patch of [{ gatewayPort: 65536 }, { gatewayHost: 'http://host' }, { gatewayOfflineAfterMs: 0 }, { gatewayPublicUrl: 'https://user:secret@example/' }]) {
        assert.throws(() => resolveConfig({ workspace: f.workspace, includeGateway: true, ...patch }, {}, f.workspace), { code: 'CONFIG_INVALID' });
    }
});

test('gateway and workbench addresses reject credentials, queries, fragments and non-HTTP protocols', () => {
    for (const value of ['file:///tmp/file', 'https://user:secret@example', 'http://example/?token=secret', 'https://example/#secret', 'http://host/with space', 'http://host/?', 'http://host/#', '\nhttp://host/']) {
        assert.throws(() => normalizeGatewayUrl(value), error => error.code === 'CONFIG_INVALID' && !error.message.includes('secret'));
    }
    assert.equal(normalizeGatewayUrl(' https://host.example/reverse/proxy/ '), 'https://host.example/reverse/proxy');
});

test('ordinary workspace and device operations ignore invalid gateway service configuration', async t => {
    const f = await fixture(t);
    const invalidEnv = { VIDEO_REMAKE_GATEWAY_PORT: 'invalid', VIDEO_REMAKE_GATEWAY_PUBLIC_URL: 'not-a-url' };
    for (const gateway of ['invalid-object', { port: 65536, publicUrl: 'https://user:secret@example/' }]) {
        await fs.writeFile(path.join(f.workspace, 'video-remake.json'), JSON.stringify({ gateway }));
        const config = resolveConfig({ workspace: f.workspace }, invalidEnv, f.workspace);
        assert.equal(Object.hasOwn(config, 'gateway'), false);
        assert.equal(config.workspace, f.workspace);
        assert.equal((await registrationStatus(config)).registered, false);
        assert.equal((await heartbeatGateway(config, { fetchImpl: f.fetchImpl })).registered, false);
        assert.throws(() => resolveConfig({ workspace: f.workspace, includeGateway: true }, invalidEnv, f.workspace), { code: 'CONFIG_INVALID' });
    }
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await fs.readdir(f.workspace), ['video-remake.json']);
});

test('unregistered status and automatic heartbeats make no files or requests', async t => {
    const f = await fixture(t);
    assert.equal((await registrationStatus(f.config)).registered, false);
    assert.equal((await heartbeatGateway(f.config, { fetchImpl: f.fetchImpl })).registered, false);
    const heartbeat = startRegistrationHeartbeat(f.config, { fetchImpl: f.fetchImpl, intervalMs: 5 });
    await heartbeat.ready;
    await delay(12);
    await heartbeat.stop();
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await fs.readdir(f.workspace), []);
});

test('concurrent joins register once, preserve a permanent device ID and store only private credential files', async t => {
    const f = await fixture(t);
    const modes = [];
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from, to) => {
        if (to === f.file) modes.push((await fs.stat(from)).mode & 0o777);
        return rename(from, to);
    });
    const results = await Promise.allSettled([joinGateway(f.config, joinOptions, { fetchImpl: f.fetchImpl }), joinGateway(f.config, joinOptions, { fetchImpl: f.fetchImpl })]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(results.find(item => item.status === 'rejected').reason.code, 'DEVICE_ALREADY_REGISTERED');
    assert.equal(f.calls.length, 1);
    const publicResult = results.find(item => item.status === 'fulfilled').value;
    assert.match(publicResult.deviceId, /^d-[0-9a-f-]{36}$/);
    assert.equal(publicResult.shareProjects, false);
    assert.equal(f.calls[0].url, 'https://gateway.example/base/api/gateway/register');
    assert.equal(f.calls[0].body.workbenchUrl, 'http://workbench.example/editor/');
    assert.equal(f.calls[0].options.redirect, 'error');
    assert.equal(f.calls[0].options.headers.Authorization, undefined);
    const bytes = await fs.readFile(f.file, 'utf8');
    assert.ok(bytes.includes(token));
    assert.ok(!bytes.includes(code));
    assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600);
    assert.ok(modes.length >= 2 && modes.every(mode => mode === 0o600));
    assert.ok(!JSON.stringify(await registrationStatus(f.config)).includes(token));
    assert.ok(!JSON.stringify(publicResult).includes(code));
    assert.deepEqual(await fs.readdir(f.workspace), ['.device-registration.json']);
});

test('heartbeat shares only opted-in catalog metadata and never private source paths or configuration', async t => {
    const f = await fixture(t);
    await joinGateway(f.config, joinOptions, { fetchImpl: f.fetchImpl });
    await fs.writeFile(f.config.catalogPath, '{not-json');
    await heartbeatGateway(f.config, { fetchImpl: f.fetchImpl });
    assert.deepEqual(f.calls.at(-1).body.projects, []);
    const id = `p-${randomUUID()}`;
    await fs.writeFile(f.config.catalogPath, JSON.stringify({ productions: [
        { id, slug: id, title: '新制作', status: 'commissioned', updatedAt: lastSeen, dir: '/private/source', referenceIds: ['private-ref'], config: { token: 'must-not-send' }, drafts: { file: '/private/movie.mp4' } },
        { slug: 'legacy', title: '旧制作', status: 'delivered', dir: 'productions/legacy', source: { path: '/private/reference.mp4' } },
    ] }));
    const enabled = await setRegistrationOptions(f.config, { shareProjects: true }, { fetchImpl: f.fetchImpl });
    assert.equal(enabled.sharedProjectCount, 2);
    const sent = f.calls.at(-1);
    assert.equal(sent.options.headers.Authorization, `Bearer ${token}`);
    assert.deepEqual(sent.body.projects, [{ id, slug: id, title: '新制作', status: 'commissioned', updatedAt: lastSeen }, { slug: 'legacy', title: '旧制作', status: 'delivered' }]);
    assert.doesNotMatch(JSON.stringify(sent.body), /private|must-not-send|\.mp4/);
    await setRegistrationOptions(f.config, { shareProjects: false }, { fetchImpl: f.fetchImpl });
    assert.equal(f.calls.at(-1).body.shareProjects, false);
    assert.deepEqual(f.calls.at(-1).body.projects, []);
});

test('disabling sharing persists locally even if remote clearing fails and the next heartbeat retries clearing', async t => {
    const f = await fixture(t);
    await joinGateway(f.config, { ...joinOptions, shareProjects: true }, { fetchImpl: f.fetchImpl });
    await assert.rejects(setRegistrationOptions(f.config, { shareProjects: false }, { fetchImpl: async () => { throw new Error(`secret ${token}`); } }), error => error.code === 'GATEWAY_UNAVAILABLE' && !error.message.includes(token));
    assert.equal((await registrationStatus(f.config)).shareProjects, false);
    await heartbeatGateway(f.config, { fetchImpl: f.fetchImpl });
    assert.deepEqual(f.calls.at(-1).body.projects, []);
    assert.equal(f.calls.at(-1).body.shareProjects, false);
});

test('oversized and invalid catalogs fail explicitly instead of publishing a partial project index', async t => {
    const f = await fixture(t);
    await joinGateway(f.config, { ...joinOptions, shareProjects: true }, { fetchImpl: f.fetchImpl });
    const count = f.calls.length;
    await fs.writeFile(f.config.catalogPath, JSON.stringify({ productions: Array.from({ length: 2001 }, (_, i) => ({ slug: `project-${i}`, title: '制作' })) }));
    await assert.rejects(heartbeatGateway(f.config, { fetchImpl: f.fetchImpl }), { code: 'DEVICE_PROJECT_LIMIT' });
    await fs.writeFile(f.config.catalogPath, JSON.stringify({ productions: Array.from({ length: 1000 }, (_, i) => ({ slug: `project-${i}`, title: '长'.repeat(500) })) }));
    await assert.rejects(heartbeatGateway(f.config, { fetchImpl: f.fetchImpl }), { code: 'GATEWAY_REQUEST_TOO_LARGE' });
    await fs.writeFile(f.config.catalogPath, JSON.stringify({ productions: [{ slug: 'duplicate' }, { slug: 'duplicate' }] }));
    await assert.rejects(heartbeatGateway(f.config, { fetchImpl: f.fetchImpl }), { code: 'DEVICE_CATALOG_INVALID' });
    assert.equal(f.calls.length, count);
    await setRegistrationOptions(f.config, { shareProjects: false }, { fetchImpl: f.fetchImpl });
    assert.deepEqual(f.calls.at(-1).body.projects, []);
});

test('a copied or preexisting device identity conflict is reported without changing the identity or retrying registration', async t => {
    const f = await fixture(t);
    const deviceId = `d-${randomUUID()}`;
    await fs.writeFile(f.file, JSON.stringify({ schema: 'video-remake.device-registration@1', deviceId }), { mode: 0o600 });
    let calls = 0;
    await assert.rejects(joinGateway(f.config, joinOptions, { fetchImpl: async () => { calls++; return response({ error: 'duplicate device' }, 409); } }), { code: 'GATEWAY_CONFLICT' });
    assert.equal(calls, 1);
    assert.equal((await registrationStatus(f.config)).deviceId, deviceId);
    assert.equal((await registrationStatus(f.config)).registered, false);
});

test('leave revokes remotely by default and preserves the device ID for another registration', async t => {
    const f = await fixture(t);
    const initial = await joinGateway(f.config, joinOptions, { fetchImpl: f.fetchImpl });
    await assert.rejects(leaveGateway(f.config, {}, { fetchImpl: async () => { throw new Error('offline'); } }), { code: 'GATEWAY_UNAVAILABLE' });
    assert.equal((await registrationStatus(f.config)).registered, true);
    const left = await leaveGateway(f.config, {}, { fetchImpl: f.fetchImpl });
    assert.equal(left.remoteRevoked, true);
    assert.equal(left.registered, false);
    assert.equal(left.deviceId, initial.deviceId);
    assert.equal(f.calls.at(-1).url, 'https://gateway.example/base/api/gateway/unregister');
    assert.ok(!(await fs.readFile(f.file, 'utf8')).includes(token));
    const again = await joinGateway(f.config, joinOptions, { fetchImpl: f.fetchImpl });
    assert.equal(again.deviceId, initial.deviceId);
    const before = f.calls.length;
    const detached = await leaveGateway(f.config, { force: true }, { fetchImpl: f.fetchImpl });
    assert.equal(detached.remoteRevoked, false);
    assert.equal(detached.registered, false);
    assert.equal(f.calls.length, before);
});

test('invalid successful responses and remote errors never expose credentials or replace existing connection state', async t => {
    const f = await fixture(t);
    await assert.rejects(joinGateway(f.config, joinOptions, { fetchImpl: async () => response({ gatewayId, deviceToken: [token] }) }), { code: 'GATEWAY_RESPONSE_INVALID' });
    assert.equal((await registrationStatus(f.config)).registered, false);
    const id = (await registrationStatus(f.config)).deviceId;
    await joinGateway(f.config, joinOptions, { fetchImpl: f.fetchImpl });
    assert.equal((await registrationStatus(f.config)).deviceId, id);
    await assert.rejects(heartbeatGateway(f.config, { fetchImpl: async () => response({ ok: true, gatewayId: `g-${randomUUID()}`, lastSeen }) }), { code: 'GATEWAY_RESPONSE_INVALID' });
    await assert.rejects(heartbeatGateway(f.config, { fetchImpl: async () => response({ error: `${token}:${code}` }, 401) }), error => error.code === 'GATEWAY_UNAUTHORIZED' && !error.message.includes(token) && !error.message.includes(code));
    assert.equal((await registrationStatus(f.config)).gatewayId, gatewayId);
});

test('automatic heartbeats never overlap and stop promptly even when a fetch implementation ignores cancellation', async t => {
    const f = await fixture(t);
    await joinGateway(f.config, joinOptions, { fetchImpl: f.fetchImpl });
    let calls = 0;
    const scheduler = startRegistrationHeartbeat(f.config, { intervalMs: 5, requestTimeoutMs: 10000,
        fetchImpl: async () => { calls++; return new Promise(() => {}); } });
    await delay(20);
    assert.equal(calls, 1);
    const started = Date.now();
    await scheduler.stop();
    assert.ok(Date.now() - started < 500);
    assert.equal((await registrationStatus(f.config)).registered, true);
    await delay(12);
    assert.equal(calls, 1);
    await assert.rejects(heartbeatGateway(f.config, { requestTimeoutMs: 10, fetchImpl: async () => new Promise(() => {}) }), { code: 'GATEWAY_TIMEOUT' });
});


test('device lifecycle and automatic heartbeat use the configured SOCKS proxy without sharing projects', async t => {
    const f = await fixture(t);
    const requests = [];
    const destinations = [];
    const sockets = new Set();
    const site = http.createServer(async (request, reply) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        requests.push({ url: request.url, body, authorization: request.headers.authorization });
        const result = request.url.endsWith('/register') ? { gatewayId, deviceToken: token }
            : request.url.endsWith('/unregister') ? { ok: true, deviceId: body.deviceId }
                : { ok: true, gatewayId, lastSeen };
        reply.setHeader('Content-Type', 'application/json');
        reply.end(JSON.stringify(result));
    });
    const proxy = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        let pending = Buffer.alloc(0);
        let stage = 0;
        const receive = chunk => {
            pending = Buffer.concat([pending, chunk]);
            if (stage === 0) {
                if (pending.length < 2 || pending.length < 2 + pending[1]) return;
                pending = pending.subarray(2 + pending[1]);
                socket.write(Buffer.from([5, 0]));
                stage = 1;
            }
            if (stage === 1) {
                if (pending.length < 5) return;
                assert.equal(pending[3], 3);
                const size = 7 + pending[4];
                if (pending.length < size) return;
                destinations.push(pending.subarray(5, 5 + pending[4]).toString());
                pending = pending.subarray(size);
                socket.off('data', receive);
                socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
                site.emit('connection', socket);
                if (pending.length) socket.unshift(pending);
            }
        };
        socket.on('data', receive);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => proxy.close(resolve));
        site.close();
    });
    const config = { ...f.config, proxy: `socks5://127.0.0.1:${proxy.address().port}` };
    const options = { ...joinOptions, gatewayUrl: 'http://gateway.invalid/reverse' };
    await joinGateway(config, options);
    await heartbeatGateway(config);
    await setRegistrationOptions(config, { shareProjects: false });
    const automatic = startRegistrationHeartbeat(config, { intervalMs: 10 });
    try {
        await automatic.ready;
        for (let i = 0; i < 100 && requests.length < 5; i++) await delay(10);
        assert.ok(requests.length >= 5, 'automatic heartbeat repeats through the proxy');
    } finally { await automatic.stop(); }
    await leaveGateway(config);
    assert.ok(destinations.every(host => host === 'gateway.invalid'));
    assert.equal(requests[0].url, '/reverse/api/gateway/register');
    assert.equal(requests[0].authorization, undefined);
    assert.equal(requests.at(-1).url, '/reverse/api/gateway/unregister');
    for (const request of requests.slice(1, -1)) {
        assert.equal(request.url, '/reverse/api/gateway/heartbeat');
        assert.equal(request.authorization, `Bearer ${token}`);
        assert.equal(request.body.shareProjects, false);
        assert.deepEqual(request.body.projects, []);
    }
});

test('device requests retain injected fetch with a configured unreachable proxy', async t => {
    const f = await fixture(t);
    const config = { ...f.config, proxy: 'socks5://127.0.0.1:1' };
    const deps = { fetchImpl: f.fetchImpl };
    await joinGateway(config, joinOptions, deps);
    await setRegistrationOptions(config, { shareProjects: false }, deps);
    await leaveGateway(config, {}, deps);
    assert.equal(f.calls.length, 3);
});
