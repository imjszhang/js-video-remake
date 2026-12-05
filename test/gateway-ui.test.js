import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import { createGatewayApp, safeLinkHref } from '../web/gateway.js';

const html = await fs.readFile(new URL('../web/gateway.html', import.meta.url), 'utf8');

class Element {
    constructor(tagName = 'div') {
        this.tagName = tagName;
        this.children = [];
        this.listeners = new Map();
        this.dataset = {};
        this.value = '';
        this.hidden = false;
        this.disabled = false;
        this._text = '';
    }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set innerHTML(_) { throw new Error('Gateway UI must use textContent, not HTML from device metadata'); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this._text = ''; this.children = [...nodes]; }
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    async dispatch(name) { return this.listeners.get(name)?.({ preventDefault() {} }); }
    focus() { this.focused = true; }
    select() { this.selected = true; }
}

function descendants(node, tagName) {
    return node.children.flatMap(child => [...(child.tagName === tagName ? [child] : []), ...descendants(child, tagName)]);
}

function fixture(options = {}) {
    const elements = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
    const document = { getElementById: id => elements[id], createElement: tag => new Element(tag) };
    const calls = [];
    const timers = new Map();
    const copied = [];
    const confirmations = [];
    let timerId = 0;
    let timestamp = Date.parse('2026-01-01T12:00:00Z');
    const backend = {
        loggedIn: options.loggedIn ?? false,
        devices: options.devices || [],
        projects: options.projects || [],
        confirm: true,
        override: null,
    };
    const json = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
    const fetchImpl = async (url, init) => {
        const route = url.pathname.replace('/prefix/api/gateway/', '');
        const call = { url: url.href, route, ...init };
        calls.push(call);
        const overridden = await backend.override?.(call, json);
        if (overridden) return overridden;
        if (route === 'session' && init.method === 'POST') {
            backend.loggedIn = true;
            return json({ ok: true, gatewayId: 'gateway-example' });
        }
        if (route === 'session' && init.method === 'DELETE') {
            backend.loggedIn = false;
            return json({ ok: true });
        }
        if (!backend.loggedIn) return json({ error: '需要登录', code: 'AUTH_REQUIRED' }, 401);
        if (route === 'devices') return json({ gatewayId: 'gateway-example', devices: backend.devices });
        if (route === 'projects') return json({ gatewayId: 'gateway-example', projects: backend.projects });
        if (route === 'pairings') return json({ code: 'PAIR-1234', expiresAt: new Date(timestamp + 60000).toISOString() });
        if (route.startsWith('devices/') && init.method === 'DELETE') {
            const deviceId = decodeURIComponent(route.slice('devices/'.length));
            backend.devices = backend.devices.filter(device => device.deviceId !== deviceId);
            return json({ deviceId, revoked: true });
        }
        throw new Error(`Unexpected request ${init.method} ${route}`);
    };
    const app = createGatewayApp({
        document,
        fetchImpl,
        apiBase: new URL('https://gateway.example.com/prefix/api/gateway/'),
        gatewaySessionUrl: options.gatewaySessionUrl,
        clipboard: options.clipboard ?? { writeText: async value => copied.push(value) },
        confirmImpl: message => { confirmations.push(message); return backend.confirm; },
        now: () => timestamp,
        setTimeoutImpl: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
        clearTimeoutImpl: id => timers.delete(id),
    });
    const runTimer = async delay => {
        const entry = [...timers].find(([, timer]) => timer.delay === delay);
        assert.ok(entry, `Expected a timer for ${delay}ms`);
        timers.delete(entry[0]);
        timestamp += delay;
        await entry[1].callback();
    };
    return { app, ui: elements, calls, timers, copied, confirmations, backend, json, runTimer };
}

const device = (overrides = {}) => ({
    deviceId: 'device-one', name: '剪辑设备', workbenchUrl: 'https://editor.example.com/workbench/',
    version: '0.4.0', online: true, lastSeen: '2026-01-01T11:59:59Z', shareProjects: true, projectCount: 1,
    ...overrides,
});

test('gateway only accepts absolute HTTP(S) navigation without embedded credentials', () => {
    assert.equal(safeLinkHref('https://editor.example.com/#project=p-123'), 'https://editor.example.com/#project=p-123');
    assert.equal(safeLinkHref('http://editor.example.com:3000/'), 'http://editor.example.com:3000/');
    for (const value of ['javascript:alert(1)', 'data:text/html,hi', '//editor.example.com', '/relative', 'https://name:secret@example.com', '', null]) {
        assert.equal(safeLinkHref(value), null);
    }
});

test('unauthenticated startup checks the cookie once and stops without scheduling requests', async () => {
    const f = fixture();
    await f.app.start();
    assert.deepEqual(f.calls.map(call => call.route).sort(), ['devices', 'projects']);
    assert.equal(f.timers.size, 0);
    assert.equal(f.ui.dashboard.hidden, true);
    assert.equal(f.ui['login-panel'].hidden, false);
    assert.equal(f.ui['page-status'].dataset.level, 'info');
});

test('login sends token only in a same-origin POST body under the reverse proxy prefix', async () => {
    const f = fixture({ devices: [device()] });
    await f.app.start();
    f.ui['admin-token'].value = 'private-admin-token';
    await f.ui['login-form'].dispatch('submit');
    const login = f.calls.find(call => call.method === 'POST');
    assert.equal(login.url, 'https://gateway.example.com/prefix/api/gateway/session');
    assert.equal(login.credentials, 'same-origin');
    assert.equal(login.mode, 'same-origin');
    assert.deepEqual(JSON.parse(login.body), { token: 'private-admin-token' });
    assert.ok(f.calls.every(call => !call.url.includes('private-admin-token')));
    assert.equal(f.ui['admin-token'].value, '');
    assert.equal(f.ui.dashboard.hidden, false);
    assert.equal(f.ui['device-count'].textContent, '1');
    assert.equal(f.ui['online-count'].textContent, '1');
    assert.equal(f.timers.size, 1);
    assert.equal([...f.timers.values()][0].delay, 30000);
    f.app.destroy();
});

test('failed login clears the token and does not start polling', async () => {
    const f = fixture();
    f.backend.override = (call, json) => call.route === 'session' ? json({ error: '令牌无效' }, 401) : null;
    f.ui['admin-token'].value = 'wrong-token';
    await f.ui['login-form'].dispatch('submit');
    assert.equal(f.ui['admin-token'].value, '');
    assert.equal(f.ui['login-panel'].hidden, false);
    assert.match(f.ui['page-status'].textContent, /令牌无效/);
    assert.equal(f.timers.size, 0);
});

test('renders grouped permanent IDs and separate legacy projects with safe links and literal metadata', async () => {
    const dangerousName = '<img src=x onerror=alert(1)>';
    const locations = [
        { deviceId: 'one', deviceName: dangerousName, slug: 'p-shared', url: 'https://one.example.com/#project=p-shared', online: true },
        { deviceId: 'two', deviceName: '离线设备', slug: 'p-shared', url: 'javascript:alert(1)', online: false },
    ];
    const f = fixture({ loggedIn: true, devices: [device({ name: dangerousName }), device({ deviceId: 'two', online: false, workbenchUrl: 'javascript:alert(1)' })], projects: [
        { id: 'p-shared', key: 'p-shared', title: dangerousName, locations },
        { key: 'legacy-one/demo', title: '同名项目', locations: [{ ...locations[0], slug: 'demo' }] },
        { key: 'legacy-two/demo', title: '同名项目', locations: [{ ...locations[1], slug: 'demo' }] },
    ] });
    await f.app.start();
    assert.equal(f.ui['projects-list'].children.length, 3);
    assert.equal(descendants(f.ui['projects-list'].children[0], 'li').length, 2);
    assert.match(f.ui['projects-list'].textContent, /p-shared/);
    assert.match(f.ui['projects-list'].textContent, /旧项目/);
    assert.ok(f.ui['projects-list'].textContent.includes(dangerousName));
    assert.equal(descendants(f.ui['projects-list'], 'img').length, 0);
    assert.match(f.ui['devices-list'].textContent, /设备离线/);
    const links = [...descendants(f.ui['devices-list'], 'a'), ...descendants(f.ui['projects-list'], 'a')];
    assert.equal(links.length, 3);
    for (const anchor of links) {
        assert.match(anchor.href, /^https:\/\//);
        assert.equal(anchor.target, '_blank');
        assert.equal(anchor.rel, 'noopener noreferrer');
    }
    assert.equal(f.ui['online-count'].textContent, '1');
    f.app.destroy();
});

test('polling refreshes once per interval and survives a temporary network failure', async () => {
    const f = fixture({ loggedIn: true, devices: [device()] });
    await f.app.start();
    f.backend.override = () => { throw new Error('网络不可达'); };
    await f.runTimer(30000);
    assert.equal(f.calls.length, 4);
    assert.equal(f.ui['devices-list'].children.length, 1);
    assert.match(f.ui['page-status'].textContent, /网络不可达/);
    assert.equal(f.timers.size, 1);
    f.backend.override = null;
    await f.runTimer(30000);
    assert.equal(f.calls.length, 6);
    assert.equal(f.ui['page-status'].dataset.level, 'info');
    f.app.destroy();
});

test('pairing code copies, expires and leaves no displayed credential', async () => {
    const f = fixture({ loggedIn: true });
    await f.app.start();
    await f.ui['pairing-button'].dispatch('click');
    assert.equal(f.ui['pairing-code'].value, 'PAIR-1234');
    assert.equal(f.ui['pairing-result'].hidden, false);
    assert.match(f.ui['pairing-expiry'].textContent, /有效期至/);
    await f.ui['copy-pairing-button'].dispatch('click');
    assert.deepEqual(f.copied, ['PAIR-1234']);
    await f.runTimer(60000);
    assert.equal(f.ui['pairing-code'].value, '');
    assert.equal(f.ui['pairing-result'].hidden, true);
    assert.match(f.ui['page-status'].textContent, /已过期/);
    f.app.destroy();
});

test('copy fallback selects the code when an insecure context blocks clipboard access', async () => {
    const f = fixture({ loggedIn: true, clipboard: {} });
    await f.app.start();
    await f.ui['pairing-button'].dispatch('click');
    await f.ui['copy-pairing-button'].dispatch('click');
    assert.equal(f.ui['pairing-code'].selected, true);
    assert.equal(f.ui['pairing-code'].focused, true);
    assert.match(f.ui['page-status'].textContent, /手动复制/);
    f.app.destroy();
});

test('expired session clears device, project and pairing data and stops all timers', async () => {
    const f = fixture({ loggedIn: true, devices: [device()] });
    await f.app.start();
    await f.ui['pairing-button'].dispatch('click');
    f.backend.loggedIn = false;
    await f.runTimer(30000);
    assert.equal(f.ui.dashboard.hidden, true);
    assert.equal(f.ui['devices-list'].children.length, 0);
    assert.equal(f.ui['projects-list'].children.length, 0);
    assert.equal(f.ui['pairing-code'].value, '');
    assert.equal(f.ui['device-count'].textContent, '0');
    assert.equal(f.ui['project-count'].textContent, '0');
    assert.equal(f.timers.size, 0);
    assert.match(f.ui['page-status'].textContent, /登录已失效/);
});

test('logout prevents a slower refresh from restoring private data', async () => {
    const f = fixture({ loggedIn: true, devices: [device()] });
    await f.app.start();
    await f.ui['pairing-button'].dispatch('click');
    let resolveDevices;
    f.backend.override = (call, json) => call.route === 'devices'
        ? new Promise(resolve => { resolveDevices = () => resolve(json({ devices: [device()] })); })
        : null;
    const refreshing = f.app.refresh();
    assert.equal(typeof resolveDevices, 'function');
    await f.ui['logout-button'].dispatch('click');
    resolveDevices();
    await refreshing;
    assert.equal(f.ui.dashboard.hidden, true);
    assert.equal(f.ui['devices-list'].children.length, 0);
    assert.equal(f.ui['pairing-code'].value, '');
    assert.equal(f.timers.size, 0);
    assert.ok(f.calls.some(call => call.route === 'session' && call.method === 'DELETE'));
});

test('failed server logout clears local data and provides a retry action', async () => {
    const f = fixture({ loggedIn: true, devices: [device()] });
    await f.app.start();
    f.backend.override = (call, json) => call.route === 'session' ? json({ error: '暂时不可达' }, 503) : null;
    await f.ui['logout-button'].dispatch('click');
    assert.equal(f.ui['devices-list'].children.length, 0);
    assert.equal(f.timers.size, 0);
    assert.equal(f.ui['logout-retry-button'].hidden, false);
    assert.match(f.ui['page-status'].textContent, /服务器退出登录失败/);
    f.backend.override = null;
    await f.ui['logout-retry-button'].dispatch('click');
    assert.equal(f.ui['logout-retry-button'].hidden, true);
    assert.equal(f.backend.loggedIn, false);
    assert.equal(f.ui['page-status'].textContent, '已退出登录。');
});

test('revocation requires confirmation for the exact device and refreshes only after deletion', async () => {
    const f = fixture({ loggedIn: true, devices: [device({ deviceId: 'device/one' })] });
    await f.app.start();
    const revoke = descendants(f.ui['devices-list'], 'button')[0];
    f.backend.confirm = false;
    await revoke.dispatch('click');
    assert.equal(f.calls.filter(call => call.method === 'DELETE').length, 0);
    f.backend.confirm = true;
    await revoke.dispatch('click');
    const deleted = f.calls.find(call => call.method === 'DELETE');
    assert.equal(deleted.url, 'https://gateway.example.com/prefix/api/gateway/devices/device%2Fone');
    assert.match(f.confirmations[1], /剪辑设备/);
    assert.match(f.confirmations[1], /https:\/\/editor\.example\.com\/workbench\//);
    assert.match(f.confirmations[1], /device\/one/);
    assert.match(f.confirmations[1], /远端项目文件不会被删除/);
    assert.equal(f.ui['device-count'].textContent, '0');
    assert.match(f.ui['page-status'].textContent, /已撤销/);
    f.app.destroy();
});

test('gateway markup supports CSP, accessible status and responsive layouts without credential persistence', async () => {
    assert.match(html, /src="\.\/gateway\.js"/);
    assert.match(html, /href="\.\/gateway\.css"/);
    assert.match(html, /role="status" aria-live="polite"/);
    assert.doesNotMatch(html, /\son\w+=|<script(?![^>]*\bsrc=)/);
    const source = await fs.readFile(new URL('../web/gateway.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /localStorage|sessionStorage|innerHTML/);
    const css = await fs.readFile(new URL('../web/gateway.css', import.meta.url), 'utf8');
    assert.match(css, /@media \(max-width: 680px\)/);
    assert.match(css, /:focus-visible/);
});


test('proxy cards follow the browser entry, retain LAN links and do not silently fall back', async () => {
    const id = 'd-00000000-0000-4000-8000-000000000001';
    const f = fixture({ loggedIn: true, devices: [device({ deviceId: id }), device({ deviceId: 'unmapped' })],
        gatewaySessionUrl: new URL('https://gateway.example.com/prefix/api/v1/gateway-session') });
    f.backend.override = (call, json) => call.url.endsWith('/api/v1/device-workbenches')
        ? json({ data: { devices: { [id]: `./workbenches/${id}/` } } }) : null;
    await f.app.start();
    const cards = f.ui['devices-list'].children;
    const links = descendants(cards[0], 'a');
    assert.equal(links[0].href, `https://gateway.example.com/prefix/workbenches/${id}/`);
    assert.equal(links[1].href, device().workbenchUrl);
    assert.match(cards[1].textContent, /未配置代理入口/);
    assert.equal(descendants(cards[1], 'a').length, 1);
    assert.equal(descendants(cards[1], 'a')[0].textContent, '局域网直连 ↗');
    f.backend.override = (call, json) => call.url.endsWith('/api/v1/device-workbenches')
        ? json({ data: { devices: { [id]: '//evil.example/' } } }) : null;
    await f.app.refresh();
    assert.match(f.ui['devices-list'].children[0].textContent, /未配置代理入口/);
    f.app.destroy();
});
