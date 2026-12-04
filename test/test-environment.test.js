import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { testEnvironment } from '../scripts/test-environment.js';

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'test-environment-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ dependencies: { hyperframes: '0.8.191' } }));
    const installed = path.join(directory, 'node_modules/hyperframes');
    await fs.mkdir(installed, { recursive: true });
    await fs.writeFile(path.join(installed, 'package.json'), JSON.stringify({ version: '0.8.191' }));
    const gsap = path.join(directory, 'gsap.min.js');
    const calls = [];
    return { directory, installed, gsap, calls, options: { workspace: directory, env: { REPRO_NATIVE_GSAP: gsap } }, deps: {
        execFile: async (...args) => { calls.push(args); return { stdout: '' }; },
        resolveInstalledBrowser: async () => ({ executable: process.execPath }),
        fetchImpl: async () => assert.fail('完整测试预检不得访问外网'),
        log() {},
    } };
}

test('完整验证拒绝缺失或漂移的项目渲染器', async t => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.installed, 'package.json'), JSON.stringify({ version: '0.0.0' }));
    await assert.rejects(testEnvironment(f.options, f.deps), /版本.*npm ci/);
    await fs.rm(f.installed, { recursive: true });
    await assert.rejects(testEnvironment(f.options, f.deps), /缺少.*npm ci/);
    assert.equal(f.calls.length, 0);
});

test('完整验证缺少 FFmpeg 时失败，不下载依赖', async t => {
    const f = await fixture(t);
    await assert.rejects(testEnvironment(f.options, { ...f.deps, execFile: async () => { throw new Error('ENOENT'); } }), /PATH.*ffmpeg/);
});

test('完整验证缺少浏览器时失败，不隐式调用 ensure 下载', async t => {
    const f = await fixture(t);
    await assert.rejects(testEnvironment(f.options, { ...f.deps, resolveInstalledBrowser: async () => null }), /浏览器缓存.*test:prepare/);
    assert.deepEqual(f.calls.map(([file]) => file), ['ffmpeg', 'ffprobe']);
});

test('完整验证拒绝缺失和损坏的 GSAP 缓存且不覆盖本地文件', async t => {
    const f = await fixture(t);
    await assert.rejects(testEnvironment(f.options, f.deps), /GSAP.*test:prepare/);
    await fs.writeFile(f.gsap, 'wrong version');
    await assert.rejects(testEnvironment(f.options, f.deps), /GSAP.*test:prepare/);
    assert.equal(await fs.readFile(f.gsap, 'utf8'), 'wrong version');
});

test('显式准备只调用锁定浏览器 CLI，校验失败的下载不落地', async t => {
    const f = await fixture(t);
    let resolved = 0;
    await assert.rejects(testEnvironment({ ...f.options, prepare: true, env: { ...f.options.env, HYPERFRAMES_BROWSER_PATH: '/unreviewed-browser' } }, {
        ...f.deps,
        resolveInstalledBrowser: async () => ++resolved === 1 ? null : { executable: process.execPath },
        fetchImpl: async url => {
            assert.equal(url, 'https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js');
            return { ok: true, arrayBuffer: async () => Buffer.from('unexpected response') };
        },
    }), /SHA-256/);
    const ensure = f.calls.at(-1);
    assert.equal(ensure[0], process.execPath);
    assert.deepEqual(ensure[1], [path.join(f.installed, 'bin/hyperframes.mjs'), 'browser', 'ensure']);
    assert.equal(ensure[2].env.HYPERFRAMES_BROWSER_PATH, undefined);
    await assert.rejects(fs.stat(f.gsap), { code: 'ENOENT' });
});
