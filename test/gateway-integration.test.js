import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgv } from '../src/args.js';
import { resolveConfig } from '../src/config.js';
import { execute, main } from '../cli/remake.js';
import { printHuman } from '../src/format.js';
import { serveGateway, stopGatewayServer } from '../src/gateway/service.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const projectId = 'p-12345678-1234-4123-8123-123456789abc';
const run = async (workspace, args, deps = {}) => (await execute(parseArgv([...args, '--workspace', workspace]), {}, deps)).data;

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-device-integration-'));
    const gateway = path.join(root, 'gateway');
    const devices = [path.join(root, 'device-a'), path.join(root, 'device-b')];
    const servers = [];
    const children = [];
    t.after(async () => {
        for (const child of children) {
            if (child.exitCode !== null || child.signalCode !== null) continue;
            const exited = once(child, 'exit');
            child.kill('SIGTERM');
            const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
            await exited;
            clearTimeout(timer);
        }
        for (const server of servers) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        await fs.rm(root, { recursive: true, force: true });
    });
    for (const workspace of [gateway, ...devices]) await fs.mkdir(workspace);
    const snapshots = [];
    for (const workspace of devices) {
        const catalog = { schemaVersion: 1, references: [], productions: [
            { id: projectId, slug: projectId, title: '共享编号示例', status: 'commissioned', dir: `productions/${projectId}`, secret: 'private-catalog-marker' },
            { slug: 'legacy-demo', title: '旧制作', status: 'commissioned', referenceIds: [], sourcePath: '/private/source-marker' },
        ] };
        const files = {
            'catalog.json': JSON.stringify(catalog),
            'video-remake.json': JSON.stringify({ privateMarker: 'private-config-marker' }),
            'productions/legacy-demo/private.txt': 'private-content-marker',
        };
        for (const [relative, content] of Object.entries(files)) {
            const file = path.join(workspace, relative);
            await fs.mkdir(path.dirname(file), { recursive: true });
            await fs.writeFile(file, content);
            snapshots.push([file, content]);
        }
    }
    const initialized = await run(gateway, ['gateway:init']);
    const config = resolveConfig({ workspace: gateway, includeGateway: true }, {});
    const listening = await serveGateway({ ...config, gateway: { ...config.gateway, port: 0 } }, {
        installSignalHandlers: false, onServer: server => servers.push(server),
    });
    return { root, gateway, devices, initialized, url: listening.url.replace(/\/$/, ''), servers, children, snapshots };
}

test('CLI and real local HTTP preserve device privacy, aggregate identities and revoke only registry data', async t => {
    const f = await fixture(t);
    const sessions = [];
    for (let index = 0; index < f.devices.length; index += 1) {
        const pairing = await run(f.gateway, ['gateway:pair']);
        const joined = await run(f.devices[index], ['device:join', '--gateway', f.url, '--code', pairing.code,
            '--name', `设备 ${index + 1}`, '--url', `http://device-${index + 1}.example/workbench/`]);
        assert.equal(joined.registered, true);
        assert.equal(joined.shareProjects, false);
        assert.doesNotMatch(JSON.stringify(joined), /deviceToken|adminToken|private-/);
        sessions.push(joined);
        await run(f.devices[index], ['device:heartbeat']);
    }
    assert.notEqual(sessions[0].deviceId, sessions[1].deviceId);
    assert.equal((await run(f.gateway, ['gateway:projects'])).projects.length, 0);
    for (const workspace of f.devices) await run(workspace, ['device:share', '--enabled', 'true']);
    const projects = (await run(f.gateway, ['gateway:projects'])).projects;
    assert.equal(projects.length, 3, 'global identity merges; identical legacy slugs stay separate per device');
    assert.equal(projects.find(project => project.id === projectId).locations.length, 2);
    assert.equal(projects.filter(project => !project.id).length, 2);
    for (const project of projects) {
        for (const location of project.locations) {
            assert.equal(new URL(location.url).hash, `#project=${location.slug}`);
            assert.equal(location.online, true);
        }
    }
    const saved = await fs.readFile(path.join(f.gateway, '.gateway/registry.json'), 'utf8');
    assert.doesNotMatch(saved, /private-catalog-marker|private-config-marker|private-content-marker|source-marker|sourcePath/);
    assert.ok(!saved.includes(f.initialized.adminToken));
    const unauthenticated = await fetch(`${f.url}/api/gateway/projects`);
    assert.equal(unauthenticated.status, 401);
    const authenticated = await fetch(`${f.url}/api/gateway/projects`, { headers: { Authorization: `Bearer ${f.initialized.adminToken}` } });
    assert.deepEqual((await authenticated.json()).projects, projects);
    await run(f.devices[0], ['device:share', '--enabled', 'false']);
    const remaining = (await run(f.gateway, ['gateway:projects'])).projects;
    assert.equal(remaining.length, 2);
    assert.ok(remaining.every(project => project.locations.every(location => location.deviceId === sessions[1].deviceId)));
    const left = await run(f.devices[1], ['device:leave']);
    assert.equal(left.remoteRevoked, true);
    assert.equal(left.deviceId, sessions[1].deviceId);
    assert.equal((await run(f.gateway, ['gateway:projects'])).projects.length, 0);
    await run(f.gateway, ['gateway:revoke', sessions[0].deviceId]);
    assert.equal((await run(f.gateway, ['gateway:devices'])).devices.length, 0);
    await assert.rejects(run(f.devices[0], ['device:heartbeat']), { code: 'GATEWAY_UNAUTHORIZED' });
    for (const [file, expected] of f.snapshots) assert.equal(await fs.readFile(file, 'utf8'), expected);
});

async function freePort() {
    const reservation = net.createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    return port;
}

async function waitUntil(check) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        if (await check()) return;
        await delay(40);
    }
    assert.fail('本地服务未在限定时间内就绪');
}

test('workbench startup reports heartbeat automatically and still serves legacy projects without a gateway', async t => {
    const f = await fixture(t);
    const port = await freePort();
    const pairing = await run(f.gateway, ['gateway:pair']);
    await run(f.devices[0], ['device:join', '--gateway', f.url, '--code', pairing.code,
        '--name', '自动心跳设备', '--url', `http://127.0.0.1:${port}`, '--share-projects']);
    let logs = '';
    const start = (workspace, listenPort) => {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VIDEO_REMAKE_') && !key.startsWith('REMAKE_')));
        const child = spawn(process.execPath, ['cli/web.js'], { cwd: repo,
            env: { ...env, REMAKE_ROOT: workspace, REMAKE_HOST: '127.0.0.1', REMAKE_PORT: String(listenPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', chunk => { logs += chunk; });
        child.stderr.on('data', chunk => { logs += chunk; });
        f.children.push(child);
        return child;
    };
    const registeredWorkbench = start(f.devices[0], port);
    await waitUntil(async () => (await run(f.gateway, ['gateway:projects'])).projects.length === 2);
    const response = await fetch(`http://127.0.0.1:${port}/api/projects`);
    assert.equal(response.status, 200, logs);
    const listed = await response.json();
    assert.ok(listed.projects.some(project => project.slug === 'legacy-demo'));
    assert.ok(listed.projects.some(project => project.slug === projectId));
    const stopped = once(registeredWorkbench, 'exit');
    registeredWorkbench.kill('SIGTERM');
    await stopped;
    f.servers[0].closeAllConnections();
    await new Promise(resolve => f.servers[0].close(resolve));
    start(f.devices[0], port);
    await waitUntil(async () => (await run(f.devices[0], ['device:status'])).lastErrorCode === 'GATEWAY_UNAVAILABLE');
    const offlineGatewayResponse = await fetch(`http://127.0.0.1:${port}/api/projects`);
    assert.equal(offlineGatewayResponse.status, 200, 'gateway failure must not block local workbench access');
    assert.ok((await offlineGatewayResponse.json()).projects.some(project => project.slug === 'legacy-demo'));
    const standalonePort = await freePort();
    const independentConfig = JSON.stringify({ privateMarker: 'private-config-marker', gateway: { port: 'invalid', publicUrl: 'not-a-url' } });
    const independentConfigPath = path.join(f.devices[1], 'video-remake.json');
    await fs.writeFile(independentConfigPath, independentConfig);
    f.snapshots.find(([file]) => file === independentConfigPath)[1] = independentConfig;
    start(f.devices[1], standalonePort);
    await waitUntil(async () => {
        try { return (await fetch(`http://127.0.0.1:${standalonePort}/api/health`)).ok; }
        catch { return false; }
    });
    assert.equal((await fetch(`http://127.0.0.1:${standalonePort}/api/projects`)).status, 200);
    assert.equal((await run(f.devices[1], ['device:status'])).registered, false, 'invalid host settings must not affect a device-only installation');
    await assert.rejects(run(f.devices[1], ['gateway:devices']), { code: 'CONFIG_INVALID' });
    await assert.rejects(fs.access(path.join(f.devices[1], '.device-registration.json')), { code: 'ENOENT' });
    for (const [file, expected] of f.snapshots) assert.equal(await fs.readFile(file, 'utf8'), expected);
});

test('gateway shutdown lets an accepted pairing request receive its credential before closing', async t => {
    const f = await fixture(t);
    const pairing = await run(f.gateway, ['gateway:pair']);
    const body = JSON.stringify({ code: pairing.code, deviceId: 'd-12345678-1234-4123-8123-123456789abc',
        name: '关闭期间登记', workbenchUrl: 'http://device.example/', version: '0.4.0' });
    const accepted = once(f.servers[0], 'request');
    let request;
    const response = new Promise((resolve, reject) => {
        request = http.request(`${f.url}/api/gateway/register`, { method: 'POST', headers: {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        } }, incoming => {
            let text = '';
            incoming.on('data', chunk => { text += chunk; });
            incoming.once('end', () => resolve({ status: incoming.statusCode, data: JSON.parse(text) }));
            incoming.once('error', reject);
        });
        request.once('error', reject);
    });
    request.write(body.slice(0, 10));
    await accepted;
    const stopped = stopGatewayServer(f.servers[0]);
    request.end(body.slice(10));
    const result = await response;
    assert.equal(result.status, 201);
    assert.match(result.data.deviceToken, /^[A-Za-z0-9_-]{43}$/);
    await stopped;
    assert.equal((await run(f.gateway, ['gateway:devices'])).devices.length, 1);
});

test('gateway CLI validates commands and renders safe Chinese summaries', async t => {
    const f = await fixture(t);
    await assert.rejects(run(f.devices[0], ['device:share']), { code: 'INVALID_INPUT' });
    await assert.rejects(run(f.gateway, ['gateway:revoke']), { code: 'INVALID_INPUT' });
    const lines = [];
    printHuman({ ok: true, data: { command: 'gateway:init', ...f.initialized } }, line => lines.push(line));
    assert.ok(lines.some(line => line.includes(f.initialized.adminToken)), 'initialization must show the one-time admin credential');
    const output = [];
    assert.equal(await main(['device:status', '--workspace', f.devices[0], '--json'], { stdout: line => output.push(line), stderr: line => output.push(line) }, {}), 0);
    assert.equal(JSON.parse(output[0]).data.registered, false);
    assert.equal(await main(['gateway:serve', '--gateway-port', '0', '--workspace', f.gateway], { stdout: () => {}, stderr: () => {} }, {}), 1);
});
