import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createGatewayServer, GATEWAY_ASSETS } from '../src/gateway/server.js';
import { createPairing, initGateway, listGatewayDevices, listGatewayProjects, revokeGatewayDevice } from '../src/gateway/store.js';
import { MAX_BODY_BYTES, PAIRING_TTL_MS, SESSION_TTL_MS } from '../src/gateway/protocol.js';

async function fixture(t, options = {}) {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-test-'));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const config = { workspace, gateway: { dataDir: path.join(workspace, '.gateway'), offlineAfterMs: 90000, ...options } };
    let time = Date.parse('2026-12-04T00:00:00.000Z');
    const deps = { now: () => time };
    const initialized = await initGateway(config, deps);
    const server = await createGatewayServer(config, deps);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close(error => error ? reject(error) : resolve());
    }));
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = async (method, route, value, headers = {}) => {
        const response = await fetch(`${base}${route}`, { method, headers: { ...(value !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
            ...(value !== undefined ? { body: JSON.stringify(value) } : {}) });
        return { status: response.status, headers: response.headers, data: await response.json() };
    };
    const admin = { Authorization: `Bearer ${initialized.adminToken}` };
    const ids = new Map();
    const id = name => {
        if (!ids.has(name)) ids.set(name, `d-${randomUUID()}`);
        return ids.get(name);
    };
    const pairing = async () => (await request('POST', '/api/gateway/pairings', {}, admin)).data;
    const register = async (name = 'device-one', code, overrides = {}) => {
        const selectedCode = code || (await pairing()).code;
        return request('POST', '/api/gateway/register', { code: selectedCode, deviceId: id(name), name: `设备 ${name}`,
            workbenchUrl: `https://${name}.example/workbench`, version: '0.4.0', ...overrides });
    };
    const beat = (name, deviceToken, projects = [], overrides = {}) => request('POST', '/api/gateway/heartbeat', {
        deviceId: id(name), name: `设备 ${name}`, workbenchUrl: `https://${name}.example/workbench`, version: '0.4.0', shareProjects: true, projects, ...overrides,
    }, { Authorization: `Bearer ${deviceToken}` });
    return { workspace, config, deps, initialized, request, base, admin, pairing, register, beat, id, advance: delta => { time += delta; } };
}

test('gateway initialization is explicit, private, and never returns an existing admin credential', async t => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-init-'));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const config = { workspace, gateway: {} };
    await assert.rejects(createGatewayServer(config), { code: 'GATEWAY_NOT_INITIALIZED' });
    assert.deepEqual(await fs.readdir(workspace), []);
    const result = await initGateway(config);
    assert.match(result.gatewayId, /^g-[a-f0-9-]{36}$/);
    assert.match(result.adminToken, /^[A-Za-z0-9_-]{43}$/);
    await assert.rejects(initGateway(config), { code: 'GATEWAY_ALREADY_INITIALIZED' });
    const file = path.join(workspace, '.gateway/registry.json');
    const bytes = await fs.readFile(file, 'utf8');
    assert.ok(!bytes.includes(result.adminToken));
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
});

test('health discloses only service status and private API endpoints require admin authentication', async t => {
    const f = await fixture(t);
    const health = await f.request('GET', '/api/gateway/health');
    assert.deepEqual(health.data, { ok: true, service: 'video-remake-gateway' });
    assert.match(health.headers.get('cache-control'), /no-store/);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    for (const route of ['devices', 'projects']) assert.equal((await f.request('GET', `/api/gateway/${route}`)).status, 401);
    assert.equal((await f.request('POST', '/api/gateway/pairings', {})).status, 401);
    assert.deepEqual((await f.request('GET', '/api/gateway/devices', undefined, f.admin)).data.devices, []);
    assert.equal((await f.request('GET', '/registry.json')).status, 404);
});

test('pairing codes expire, are single use across concurrent registrations, and are stored only as hashes', async t => {
    const f = await fixture(t);
    const pairing = await f.pairing();
    const results = await Promise.all([f.register('one', pairing.code), f.register('two', pairing.code)]);
    assert.deepEqual(results.map(item => item.status).sort(), [201, 401]);
    const registered = results.find(item => item.status === 201).data;
    const expired = await f.pairing();
    f.advance(PAIRING_TTL_MS + 1);
    assert.equal((await f.register('expired', expired.code)).status, 401);
    const stored = await fs.readFile(path.join(f.config.gateway.dataDir, 'registry.json'), 'utf8');
    for (const secret of [f.initialized.adminToken, pairing.code, expired.code, registered.deviceToken]) assert.ok(!stored.includes(secret));
    const state = JSON.parse(stored);
    assert.match(state.devices[0].tokenHash, /^[a-f0-9]{64}$/);
    assert.deepEqual((await fs.readdir(f.config.gateway.dataDir)).sort(), ['registry.json']);
});

test('duplicate device registration cannot overwrite a device or replace its credential', async t => {
    const f = await fixture(t);
    const original = await f.register('one');
    const secondCode = (await f.pairing()).code;
    assert.equal((await f.register('one', secondCode, { name: '替换设备' })).status, 409);
    assert.equal((await f.beat('one', original.data.deviceToken)).status, 200);
    assert.equal((await f.register('two', secondCode)).status, 201);
    assert.equal((await f.request('GET', '/api/gateway/devices', undefined, { Authorization: `Bearer ${original.data.deviceToken}` })).status, 401);
});

test('UUID projects merge locations while legacy names remain device scoped and offline records stay visible', async t => {
    const f = await fixture(t);
    const one = await f.register('one');
    const two = await f.register('two');
    const id = 'p-550e8400-e29b-41d4-a716-446655440000';
    const projects = [{ id, slug: id, title: '同一项目', status: 'commissioned' }, { slug: 'legacy', title: '旧项目' }];
    await f.beat('one', one.data.deviceToken, projects);
    await f.beat('two', two.data.deviceToken, projects);
    const aggregated = (await f.request('GET', '/api/gateway/projects', undefined, f.admin)).data;
    assert.equal(aggregated.projects.length, 3);
    const shared = aggregated.projects.find(item => item.id === id);
    assert.equal(shared.locations.length, 2);
    assert.equal(shared.locations[0].url, `https://one.example/workbench/#project=${id}`);
    assert.deepEqual(aggregated.projects.filter(item => !item.id).map(item => item.key).sort(), [`${f.id('one')}:legacy`, `${f.id('two')}:legacy`].sort());
    f.advance(90001);
    const offline = await listGatewayDevices(f.config, f.deps);
    assert.equal(offline.devices.length, 2);
    assert.ok(offline.devices.every(item => !item.online));
    assert.equal((await listGatewayProjects(f.config, f.deps)).projects.length, 3);
    await f.beat('one', one.data.deviceToken, projects, { shareProjects: false });
    const after = (await f.request('GET', '/api/gateway/projects', undefined, f.admin)).data.projects;
    assert.equal(after.length, 2);
    assert.ok(after.every(project => project.locations.every(item => item.deviceId === f.id('two'))));
});

test('metadata allowlist rejects private paths, extra credentials, unsafe URLs and oversized requests', async t => {
    const f = await fixture(t);
    const registered = await f.register('one');
    for (const project of [
        { slug: 'demo', title: '演示', dir: '/private/materials' },
        { slug: 'demo', title: '演示', token: 'private-token' },
        { slug: '../escape', title: '演示' },
        { slug: 'demo', title: '演示', id: 'not-a-uuid' },
    ]) assert.equal((await f.beat('one', registered.data.deviceToken, [project])).status, 400);
    assert.equal((await f.beat('one', registered.data.deviceToken, [], { localPath: '/private/path' })).status, 400);
    for (const workbenchUrl of ['file:///private/video', 'https://user:pass@example.com/', 'http://device/?token=secret', 'http://device/#private']) {
        assert.equal((await f.beat('one', registered.data.deviceToken, [], { workbenchUrl })).status, 400);
    }
    const response = await fetch(`${f.base}/api/gateway/heartbeat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(MAX_BODY_BYTES + 1) });
    assert.equal(response.status, 413);
    const stored = await fs.readFile(path.join(f.config.gateway.dataDir, 'registry.json'), 'utf8');
    assert.ok(!stored.includes('/private/'));
    assert.equal(JSON.parse(stored).devices[0].projects.length, 0);
});

test('revocation and device self-unregister immediately invalidate old device tokens', async t => {
    const f = await fixture(t);
    const one = await f.register('one');
    const two = await f.register('two');
    assert.equal((await f.request('POST', '/api/gateway/unregister', { deviceId: f.id('two') }, { Authorization: `Bearer ${one.data.deviceToken}` })).status, 401);
    assert.equal((await f.request('DELETE', `/api/gateway/devices/${f.id('one')}`, undefined, f.admin)).status, 200);
    assert.equal((await f.beat('one', one.data.deviceToken)).status, 401);
    assert.equal((await f.request('POST', '/api/gateway/unregister', { deviceId: f.id('two') }, { Authorization: `Bearer ${two.data.deviceToken}` })).status, 200);
    assert.equal((await f.beat('two', two.data.deviceToken)).status, 401);
    assert.equal((await listGatewayDevices(f.config)).devices.length, 0);
    await assert.rejects(revokeGatewayDevice(f.config, f.id('missing')), { code: 'GATEWAY_NOT_FOUND' });
});

test('browser sessions use HttpOnly Strict cookies, enforce origin, expire, and support logout', async t => {
    const f = await fixture(t);
    assert.equal((await f.request('POST', '/api/gateway/session', { token: f.initialized.adminToken }, { Origin: 'https://evil.example' })).status, 403);
    const login = await f.request('POST', '/api/gateway/session', { token: f.initialized.adminToken }, { Origin: f.base });
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /SameSite=Strict/); assert.match(setCookie, /Path=\//);
    assert.ok(!('sessionToken' in login.data));
    const Cookie = setCookie.split(';')[0];
    assert.equal((await f.request('GET', '/api/gateway/devices', undefined, { Cookie })).status, 200);
    assert.equal((await f.request('POST', '/api/gateway/pairings', {}, { Cookie, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await f.request('POST', '/api/gateway/pairings', {}, { Cookie, Origin: f.base })).status, 201);
    assert.equal((await f.request('DELETE', '/api/gateway/session', undefined, { Cookie, Origin: f.base })).status, 200);
    assert.equal((await f.request('GET', '/api/gateway/devices', undefined, { Cookie })).status, 401);
    const again = await f.request('POST', '/api/gateway/session', { token: f.initialized.adminToken });
    f.advance(SESSION_TTL_MS + 1);
    assert.equal((await f.request('GET', '/api/gateway/devices', undefined, { Cookie: again.headers.get('set-cookie').split(';')[0] })).status, 401);
});

test('configured HTTPS reverse proxy prefixes set secure scoped cookies and trusted browser origin', async t => {
    const f = await fixture(t, { publicUrl: 'https://gateway.example/control/' });
    const login = await f.request('POST', '/control/api/gateway/session', { token: f.initialized.adminToken }, { Origin: 'https://gateway.example' });
    assert.equal(login.status, 200);
    assert.match(login.headers.get('set-cookie'), /Path=\/control\//);
    assert.match(login.headers.get('set-cookie'), /; Secure/);
    assert.equal((await f.request('GET', '/control/api/gateway/health')).status, 200);
    assert.equal((await f.request('GET', '/api/gateway/health')).status, 200);
    assert.equal((await f.request('POST', '/api/gateway/pairings', {}, { ...f.admin, Origin: f.base })).status, 403);
});

test('authentication failures are rate limited without echoing credentials or pairing codes', async t => {
    const f = await fixture(t);
    for (let count = 0; count < 12; count++) {
        const result = await f.request('POST', '/api/gateway/session', { token: 'wrong-private-token' });
        assert.equal(result.status, 401);
        assert.ok(!JSON.stringify(result.data).includes('wrong-private-token'));
    }
    assert.equal((await f.request('POST', '/api/gateway/session', { token: f.initialized.adminToken })).status, 429);
    const code = await createPairing(f.config, f.deps);
    assert.match(code.code, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(GATEWAY_ASSETS.size, 3);
});


test('local credential file authorizes direct local access while proxy access requires a supplied credential', async t => {
    const f = await fixture(t);
    assert.equal((await f.request('GET', '/api/gateway/devices')).status, 401);
    await fs.writeFile(path.join(f.config.gateway.dataDir, 'admin-token'), f.initialized.adminToken, { mode: 0o600 });
    assert.equal((await f.request('GET', '/api/gateway/devices')).status, 200);
    assert.equal((await f.request('POST', '/api/gateway/pairings', {}, { Origin: f.base })).status, 201);
    assert.equal((await f.request('GET', '/api/gateway/devices', undefined, { 'X-Gateway-Proxy': '1' })).status, 401);
    assert.equal((await f.request('GET', '/api/gateway/devices', undefined, { 'X-Gateway-Proxy': '1', ...f.admin })).status, 200);
    assert.equal((await f.request('POST', '/api/gateway/pairings', {}, { Origin: 'https://evil.example' })).status, 403);
});
