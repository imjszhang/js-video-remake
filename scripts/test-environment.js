import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveInstalledBrowser } from '../src/repro/execution-environment.js';

const exec = promisify(execFile);
export const GSAP_VERSION = '3.14.2';
export const GSAP_SHA256 = 'c174bfce53a729418d57a8ad8625e7247c793a22fef8e2851e3cfa3de9cd8280';
const gsapUrl = `https://cdn.jsdelivr.net/npm/gsap@${GSAP_VERSION}/dist/gsap.min.js`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function testEnvironment({ workspace, env = process.env, prepare = false }, deps = {}) {
    const invoke = deps.execFile || exec;
    const resolveBrowser = deps.resolveInstalledBrowser || resolveInstalledBrowser;
    const fetchImpl = deps.fetchImpl || fetch;
    const log = deps.log || console.log;
    const manifest = JSON.parse(await fs.readFile(path.join(workspace, 'package.json'), 'utf8'));
    let installed;
    try { installed = JSON.parse(await fs.readFile(path.join(workspace, 'node_modules/hyperframes/package.json'), 'utf8')); }
    catch { throw new Error('缺少项目渲染器，请先运行 npm ci。'); }
    if (installed.version !== manifest.dependencies.hyperframes) throw new Error('项目渲染器版本与锁定声明不符，请运行 npm ci。');
    for (const executable of ['ffmpeg', 'ffprobe']) {
        try { await invoke(executable, ['-version'], { env, timeout: 15000, maxBuffer: 1024 * 1024 }); }
        catch { throw new Error(`完整验证需要 PATH 中可运行的 ${executable}；请安装 FFmpeg 后重试。`); }
    }
    let browser = await resolveBrowser({ ownerWorkspace: workspace });
    if (!browser && prepare) {
        log('准备项目锁定的 Chrome 浏览器……');
        const browserEnv = { ...env };
        delete browserEnv.HYPERFRAMES_BROWSER_PATH;
        await invoke(process.execPath, [path.join(workspace, 'node_modules/hyperframes/bin/hyperframes.mjs'), 'browser', 'ensure'], {
            cwd: workspace, env: browserEnv, timeout: 300000, maxBuffer: 4 * 1024 * 1024,
        });
        browser = await resolveBrowser({ ownerWorkspace: workspace });
    }
    if (!browser) throw new Error('缺少匹配项目渲染器的浏览器缓存，请运行 npm run test:prepare。');
    await fs.access(browser.executable, fs.constants.X_OK);
    const gsapFile = path.resolve(env.REPRO_NATIVE_GSAP || path.join(os.homedir(), '.cache', 'video-remake', 'tests', `gsap-${GSAP_VERSION}.min.js`));
    const cached = await fs.readFile(gsapFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!cached || digest(cached) !== GSAP_SHA256) {
        if (!prepare) throw new Error(`缺少或损坏的 GSAP ${GSAP_VERSION} 测试缓存；请运行 npm run test:prepare，或用 REPRO_NATIVE_GSAP 指定相同内容的本地文件。`);
        log(`准备 GSAP ${GSAP_VERSION} 测试缓存……`);
        const response = await fetchImpl(gsapUrl, { signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw new Error(`下载 GSAP 失败：HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (digest(bytes) !== GSAP_SHA256) throw new Error('GSAP 下载内容的 SHA-256 与固定测试版本不符，未写入缓存。');
        await fs.mkdir(path.dirname(gsapFile), { recursive: true });
        const temporary = `${gsapFile}.${randomUUID()}.tmp`;
        try {
            await fs.writeFile(temporary, bytes, { flag: 'wx' });
            await fs.rename(temporary, gsapFile);
        } finally { await fs.rm(temporary, { force: true }); }
    }
    return { ...env, HYPERFRAMES_BROWSER_PATH: browser.executable, REPRO_NATIVE_GSAP: gsapFile,
        REPRO_NATIVE_PREVIEW_TEST: '1', REPRO_NATIVE_STAGED_TEST: '1' };
}
