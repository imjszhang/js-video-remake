import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '../src/config.js';
import { httpFetch, shouldBypassProxy } from '../src/http.js';
import { run, tempWorkspace } from './helpers.js';

test('项目代理来自环境变量，其次是配置文件', async (t) => {
    const workspace = await tempWorkspace(t);
    const file = JSON.parse(await fs.readFile(path.join(workspace.directory, 'video-remake.json'), 'utf8'));
    await fs.writeFile(path.join(workspace.directory, 'video-remake.json'), JSON.stringify({ ...file, proxy: 'socks5://10.1.0.8:1080' }));
    assert.equal(resolveConfig({ workspace: workspace.directory }, workspace.env, workspace.directory).proxy, 'socks5://10.1.0.8:1080');
    const env = { ...workspace.env, VIDEO_REMAKE_PROXY: 'socks5://127.0.0.1:1080' };
    assert.equal(resolveConfig({ workspace: workspace.directory }, env, workspace.directory).proxy, 'socks5://127.0.0.1:1080');
    assert.throws(() => resolveConfig({ workspace: workspace.directory }, { ...workspace.env, VIDEO_REMAKE_PROXY: 'http://127.0.0.1:1080' }, workspace.directory), /socks5/);
    const paths = await run(['paths'], env);
    assert.equal(paths.data.proxy, 'socks5://127.0.0.1:1080');
});

test('本机地址不走已配置的代理', async (t) => {
    let tunneled = 0;
    const proxy = net.createServer(() => { tunneled += 1; });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(() => new Promise((resolve) => proxy.close(resolve)));
    const site = http.createServer((_request, response) => response.end('{"ok":true}'));
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    t.after(() => new Promise((resolve) => site.close(resolve)));
    const response = await httpFetch(`socks5://127.0.0.1:${proxy.address().port}`)(`http://127.0.0.1:${site.address().port}/health`);
    assert.equal(await response.text(), '{"ok":true}');
    assert.equal(tunneled, 0);
});

test('Tailscale CGNAT、私网地址与内网后缀不走代理，公网地址保持走代理', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1', '100.64.0.1', '100.89.177.54', '100.127.255.254',
        '::ffff:100.89.177.54', '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.0.135',
        '169.254.1.1', 'fd00::1', 'fe80::1', 'mac-studio.local', 'mac-studio.tailnet.ts.net']) {
        assert.equal(shouldBypassProxy(host), true, `expected bypass for ${host}`);
    }
    for (const host of ['100.63.255.254', '100.128.0.1', '172.15.0.1', '172.32.0.1', '8.8.8.8', 'gateway.invalid', 'example.com']) {
        assert.equal(shouldBypassProxy(host), false, `expected proxy for ${host}`);
    }
});
