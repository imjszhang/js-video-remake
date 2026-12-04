import { readCatalog, withCatalogTransaction } from './catalog.js';
import { readProductionActivity } from './agent-activity.js';
import { agentExecutionCatalog, formatAgentConsole } from './agent-console.js';
import { combineAgent } from './template-agent-selection.js';
import { displayModel } from './template-agent-details.js';
import { appError } from './errors.js';
import { FILM_ENGINE } from './film/constants.js';
import { listVideos, packVideo, unpackVideo } from './videos.js';
import { adoptVideo } from './template-adopt.js';
import { resolveConfig } from './config.js';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import { readWebLibrary } from './web-library.js';
import { createReferencePoster } from './reference-poster.js';
import { createReproController } from './repro/web.js';
import { createReferenceController } from './reference-web.js';
import { createTemplateController } from './template-web.js';
import { createStoryboardController } from './storyboard-web.js';
import { readStoryboardSummary } from './storyboard.js';
import { createSoundtrackController, readProjectSoundtrackBadge } from './soundtrack-web.js';

const staticFiles = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/api.js', ['api.js', 'text/javascript; charset=utf-8']],
    ['/ui.js', ['ui.js', 'text/javascript; charset=utf-8']],
    ['/state.js', ['state.js', 'text/javascript; charset=utf-8']],
    ['/library.js', ['library.js', 'text/javascript; charset=utf-8']],
    ['/playback.js', ['playback.js', 'text/javascript; charset=utf-8']],
    ['/projects.js', ['projects.js', 'text/javascript; charset=utf-8']],
    ['/templates.js', ['templates.js', 'text/javascript; charset=utf-8']],
    ['/library-model.js', ['library-model.js', 'text/javascript; charset=utf-8']],
    ['/comparison.js', ['comparison.js', 'text/javascript; charset=utf-8']],
    ['/versions.js', ['versions.js', 'text/javascript; charset=utf-8']],
    ['/workspace.js', ['workspace.js', 'text/javascript; charset=utf-8']],
    ['/caption-editor.js', ['caption-editor.js', 'text/javascript; charset=utf-8']],
    ['/voice-editor.js', ['voice-editor.js', 'text/javascript; charset=utf-8']],
    ['/template-editor.js', ['template-editor.js', 'text/javascript; charset=utf-8']],
    ['/storyboard.js', ['storyboard.js', 'text/javascript; charset=utf-8']],
    ['/storyboard.css', ['storyboard.css', 'text/css; charset=utf-8']],
    ['/soundtrack.js', ['soundtrack.js', 'text/javascript; charset=utf-8']],
    ['/soundtrack.css', ['soundtrack.css', 'text/css; charset=utf-8']],
    ['/references', ['references.html', 'text/html; charset=utf-8']],
    ['/references.html', ['references.html', 'text/html; charset=utf-8']],
    ['/references.js', ['references.js', 'text/javascript; charset=utf-8']],
    ['/references.css', ['references.css', 'text/css; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
    ['/navigation.css', ['navigation.css', 'text/css; charset=utf-8']],
    ['/theme.css', ['theme.css', 'text/css; charset=utf-8']],
    ['/repro', ['repro.html', 'text/html; charset=utf-8']],
    ['/repro.html', ['repro.html', 'text/html; charset=utf-8']],
    ['/repro.js', ['repro.js', 'text/javascript; charset=utf-8']],
    ['/repro.css', ['repro.css', 'text/css; charset=utf-8']],
]);

/** 前端静态资源的唯一清单；页面里的 <script>/<link> 必须在这里登记。 */
export const WEB_ASSETS = staticFiles;

export function parseByteRange(header, size) {
    if (!header) return null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || (!match[1] && !match[2]) || size === 0) return false;
    let start;
    let end;
    if (!match[1]) {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) return false;
        start = Math.max(0, size - suffix);
        end = size - 1;
    } else {
        start = Number(match[1]);
        end = match[2] ? Number(match[2]) : size - 1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return false;
        end = Math.min(end, size - 1);
    }
    return { start, end };
}

function json(response, status, body, head = false) {
    const output = JSON.stringify(body);
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(output), 'Cache-Control': 'no-store' });
    response.end(head ? undefined : output);
}

async function readSmallJson(request) {
    if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        request.resume();
        throw appError('INVALID_INPUT', '请求需要 JSON 内容。');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 32 * 1024) {
            request.resume();
            throw appError('TOO_LARGE', '请求内容过大。');
        }
        chunks.push(chunk);
    }
    try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw appError('INVALID_INPUT', '请求内容必须是 JSON 对象。');
        return body;
    } catch (error) {
        if (error.code) throw error;
        throw appError('INVALID_INPUT', '请求内容不是有效的 JSON。');
    }
}

async function sendMedia(request, response, asset, download) {
    // Recheck the resolved file on every request, including after a catalog refresh.
    if (await fs.realpath(asset.path) !== asset.path) return json(response, 404, { error: '媒体不存在。' }, request.method === 'HEAD');
    const file = await fs.open(asset.path, 'r');
    let streamed = false;
    try {
        const stat = await file.stat();
        if (!stat.isFile()) return json(response, 404, { error: '媒体不存在。' }, request.method === 'HEAD');
        const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
        const range = request.headers['if-range'] && request.headers['if-range'] !== etag
            ? null : parseByteRange(request.headers.range, stat.size);
        const headers = {
            'Content-Type': asset.type,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, no-cache',
            'ETag': etag,
            'Last-Modified': stat.mtime.toUTCString(),
        };
        if (download) {
            const fallback = asset.name.replace(/[^a-zA-Z0-9._-]/g, '_');
            headers['Content-Disposition'] = `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(asset.name).replace(/'/g, '%27')}`;
        }
        if (range === false) {
            response.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}`, 'Content-Length': 0 });
            response.end();
            return;
        }
        if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
        headers['Content-Length'] = range ? range.end - range.start + 1 : stat.size;
        response.writeHead(range ? 206 : 200, headers);
        if (request.method === 'HEAD' || stat.size === 0) { response.end(); return; }
        const stream = file.createReadStream(range || {});
        streamed = true;
        try { await pipeline(stream, response); }
        catch (error) {
            if (!['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ABORT_ERR'].includes(error.code)) throw error;
        }
    } finally { if (!streamed) await file.close(); }
}

/** The gateway strips /remake/; every frontend URL is relative to that mount. */
const AGENT_TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function cleanInstruction(value, { required }) {
    if (value == null || value === '') {
        if (required) throw appError('INVALID_INPUT', '请填写提示词。');
        return undefined;
    }
    if (typeof value !== 'string' || value.includes('\0') || value.trim().length > 8000) {
        throw appError('INVALID_INPUT', '提示词需要是不超过 8000 字的文本。');
    }
    const text = value.trim();
    if (!text) {
        if (required) throw appError('INVALID_INPUT', '请填写提示词。');
        return undefined;
    }
    return text;
}

function optionalName(value, message) {
    if (value == null || value === '') return undefined;
    if (typeof value !== 'string' || !AGENT_TARGET.test(value)) throw appError('INVALID_INPUT', message);
    return value;
}

function optionalModel(value) {
    if (value == null || value === '') return undefined;
    if (value === 'configured' || displayModel(value)) return value;
    throw appError('INVALID_INPUT', '模型 ID 无效，请填写不含空格的模型名称。');
}

function videoEngine(value) {
    if (value == null || value === '') return 'hyperframes';
    if (value === 'hyperframes' || value === 'film') return value;
    throw appError('INVALID_INPUT', '视频引擎只能是 hyperframes 或 film。');
}

export function createWebServer({ root = process.cwd(), reproDeps, reproConfig, templateDeps, referenceDeps, agentDeps, storyboardDeps, soundtrackDeps } = {}) {
    const workspace = path.resolve(root);
    const referencePoster = createReferencePoster(referenceDeps);
    const reproduction = createReproController({ root: workspace, config: reproConfig, deps: reproDeps, sendAsset: sendMedia });
    let catalogQueue = Promise.resolve();
    const withCatalogWrite = operation => {
        const pending = catalogQueue.then(operation);
        catalogQueue = pending.catch(() => {});
        return pending;
    };
    const templates = createTemplateController({ root: workspace, deps: { ...templateDeps, withCatalogWrite }, sendAsset: sendMedia });
    const references = createReferenceController({ root: workspace, deps: { ...referenceDeps, withCatalogWrite } });
    const storyboard = createStoryboardController({ root: workspace, deps: storyboardDeps, sendAsset: sendMedia });
    const soundtrack = createSoundtrackController({ root: workspace, deps: soundtrackDeps, sendAsset: sendMedia });
    const agentAbort = new AbortController();
    let agentLaunch = null;
    const runAgent = async (action, options) => {
        const execute = agentDeps?.executeAgent || (await import('./agent.js')).executeAgent;
        return execute(resolveConfig({ workspace }), action, options, { signal: agentAbort.signal });
    };
    async function projectRecord(slug) {
        let catalog;
        try { catalog = JSON.parse(await fs.readFile(path.join(workspace, 'catalog.json'), 'utf8')); }
        catch { return null; }
        const project = Array.isArray(catalog.productions) ? catalog.productions.find(item => item?.slug === slug) : null;
        if (!project) return null;
        return { project, activity: await readProductionActivity(workspace, project.dir || `productions/${slug}`) };
    }
    async function agentView(slug) {
        const found = await projectRecord(slug);
        if (!found) return null;
        let text = '';
        if (found.activity?.runId) {
            try { text = (await runAgent('logs', { runId: found.activity.runId, stream: 'events', lines: 160 })).text || ''; }
            catch { text = ''; }
        }
        let execution = { harnesses: [], providers: [], targets: [], defaultTarget: null };
        try {
            const config = resolveConfig({ workspace });
            const { loadAgentConfig } = await import('./agent-config.js');
            const { readTemplateProviders } = await import('./template-providers.js');
            const settings = await loadAgentConfig(config);
            settings.providers = await readTemplateProviders(config);
            execution = agentExecutionCatalog(settings);
            const enabled = settings.targets.filter(item => item.enabled);
            for (const provider of execution.providers) {
                const compatible = enabled.filter(item => {
                    try { combineAgent(config, settings, { target: item.name, providerTarget: provider.id }); return true; }
                    catch { return false; }
                }).map(item => item.name);
                provider.harnesses = compatible.length ? compatible : enabled.map(item => item.name);
            }
        } catch {
            try { execution = agentExecutionCatalog(await runAgent('config')); }
            catch { /* 没有本机 Agent 配置时仍显示监视窗口。 */ }
        }
        return { activity: found.activity, lines: formatAgentConsole(text), targets: execution.targets, execution };
    }
    const modelCache = new Map();
    async function agentModels(provider, target) {
        const key = `${provider || ''}\n${target || ''}`;
        const cached = modelCache.get(key);
        if (cached && Date.now() - cached.at < 60000) return cached.value;
        const list = agentDeps?.listConnectionModels || (await import('./agent-models.js')).listConnectionModels;
        const value = await list(resolveConfig({ workspace }), { providerTarget: provider, target });
        modelCache.set(key, { at: Date.now(), value });
        return value;
    }
    async function launchAgent(options) {
        if (agentLaunch) throw appError('AGENT_BUSY', '已有 Agent 在运行。');
        const task = runAgent('run', options).then(
            () => ({ ok: true }),
            error => ({ ok: false, error }),
        );
        agentLaunch = task.finally(() => { agentLaunch = null; });
        const outcome = await Promise.race([
            task,
            new Promise(resolve => { setTimeout(() => resolve({ pending: true }), 4000); }),
        ]);
        if (outcome.pending) return { started: true };
        if (!outcome.ok) throw outcome.error;
        return { started: true, finished: true };
    }
    const server = http.createServer(async (request, response) => {
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Referrer-Policy', 'same-origin');
        response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; base-uri 'self'; frame-ancestors 'self'");
        try {
            const url = new URL(request.url, 'http://localhost');
            const head = request.method === 'HEAD';
            if (await references.handle(request, response, url)) return;
            if (await reproduction.handle(request, response, url)) return;
            if (await templates.handle(request, response, url)) return;
            if (await storyboard.handle(request, response, url)) return;
            if (await soundtrack.handle(request, response, url)) return;
            if (url.pathname === '/api/templates/import' && request.method === 'POST') {
                if (request.headers['x-remake-action'] !== 'import' || request.headers['sec-fetch-site'] === 'cross-site') {
                    request.resume();
                    return json(response, 403, { error: '请从项目页面导入模板。' });
                }
                if (request.headers['content-type']?.split(';')[0].trim() !== 'application/octet-stream') {
                    request.resume();
                    return json(response, 415, { error: '请选择 .video 模板文件。' });
                }
                const limit = 100 * 1024 * 1024;
                if (Number(request.headers['content-length']) > limit) {
                    request.resume();
                    return json(response, 413, { error: '模板文件不能超过 100 MiB。' });
                }
                let temporary;
                try {
                    temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-upload-'));
                    const file = path.join(temporary, 'template.video');
                    const handle = await fs.open(file, 'wx');
                    let size = 0;
                    try {
                        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
                            size += chunk.length;
                            if (size > limit) {
                                request.resume();
                                return json(response, 413, { error: '模板文件不能超过 100 MiB。' });
                            }
                            await handle.writeFile(chunk);
                        }
                    } finally { await handle.close(); }
                    if (!size) return json(response, 400, { error: '模板文件为空，请重新选择。' });
                    const pending = withCatalogWrite(() => unpackVideo(resolveConfig({ workspace }), {
                        file, slug: url.searchParams.get('slug') || undefined,
                    }));
                    const result = await pending;
                    return json(response, 201, result);
                } catch (error) {
                    if (!response.destroyed) return json(response, error.code === 'ALREADY_EXISTS' ? 409 : 400, { error: error.message });
                } finally {
                    if (temporary) await fs.rm(temporary, { recursive: true, force: true });
                }
                return;
            }
            const archive = /^\/api\/projects\/([a-z0-9-]+)\/(archive|restore)$/.exec(url.pathname);
            if (archive && request.method === 'POST') {
                if (request.headers['x-remake-action'] !== 'archive' || request.headers['sec-fetch-site'] === 'cross-site') {
                    return json(response, 403, { error: '请从项目页面操作归档。' });
                }
                try {
                    await withCatalogWrite(async () => {
                        const config = resolveConfig({ workspace });
                        const project = await withCatalogTransaction(config.catalogPath, catalog => {
                            const entry = catalog.productions.find(item => item.slug === archive[1]);
                            if (!entry) return null;
                            entry.archived = archive[2] === 'archive';
                            return entry;
                        });
                        if (!project) return json(response, 404, { error: '项目不存在。' });
                        json(response, 200, { archived: project.archived });
                    });
                } catch (error) {
                    // 列表按宽松规则读取台账，写入则要求当前格式；格式不符时不改动台账。
                    if (error.code !== 'CATALOG_INVALID') throw error;
                    json(response, 409, { error: '台账不是当前格式，无法保存归档状态。请运行 remake doctor 查看原因。' });
                }
                return;
            }
            const adopt = /^\/api\/projects\/([a-z0-9-]+)\/packages\/([a-z0-9-]+-v[0-9]+)\/template$/.exec(url.pathname);
            if (adopt && request.method === 'POST') {
                if (request.headers['x-remake-action'] !== 'adopt' || request.headers['sec-fetch-site'] === 'cross-site') {
                    request.resume();
                    return json(response, 403, { error: '请从项目页面把复刻工程收成模板。' });
                }
                try {
                    const body = await readSmallJson(request);
                    const result = await adoptVideo(resolveConfig({ workspace }), {
                        slug: adopt[1], name: adopt[2], title: body.title, skipInstall: true,
                    });
                    return json(response, 201, result);
                } catch (error) {
                    if (response.headersSent || response.destroyed) return;
                    const status = error.code === 'ALREADY_EXISTS' ? 409 : error.code === 'NOT_FOUND' ? 404 : error.code === 'TOO_LARGE' ? 413 : 400;
                    return json(response, status, { error: error.message || '无法收成模板。' });
                }
            }
            const pack = /^\/api\/projects\/([a-z0-9-]+)\/templates\/([a-z0-9-]+-v[0-9]+)$/.exec(url.pathname);
            if (pack && request.method === 'POST') {
                if (request.headers['x-remake-action'] !== 'pack' || request.headers['sec-fetch-site'] === 'cross-site') {
                    return json(response, 403, { error: '请从项目页面发起打包。' });
                }
                try {
                    const options = { slug: pack[1], name: pack[2] };
                    const result = await templates.withPackageLock(options, () => withCatalogWrite(() => packVideo(resolveConfig({ workspace }), options)));
                    return json(response, 200, result);
                } catch (error) {
                    return json(response, error.code === 'TEMPLATE_BUSY' ? 409 : 400, { error: error.message });
                }
            }
            const modelRoute = /^\/api\/projects\/([a-z0-9-]+)\/agent\/models$/.exec(url.pathname);
            if (modelRoute && request.method === 'GET') {
                const found = await projectRecord(modelRoute[1]);
                if (!found) return json(response, 404, { error: '项目不存在。' });
                try {
                    const provider = optionalName(url.searchParams.get('provider'), '请选择 Provider。');
                    const target = optionalName(url.searchParams.get('target'), '请选择已配置的执行器。');
                    return json(response, 200, await agentModels(provider, target));
                } catch (error) {
                    return json(response, 400, { error: error.message || '无法读取可选模型。' });
                }
            }
            const agentRoute = /^\/api\/projects\/([a-z0-9-]+)\/agent$/.exec(url.pathname);
            if (agentRoute && request.method === 'POST') {
                if (request.headers['x-remake-action'] !== 'agent' || request.headers['sec-fetch-site'] === 'cross-site') {
                    request.resume();
                    return json(response, 403, { error: '请从项目页面操作 Agent。' });
                }
                try {
                    const body = await readSmallJson(request);
                    const found = await projectRecord(agentRoute[1]);
                    if (!found) return json(response, 404, { error: '项目不存在。' });
                    const running = found.activity && ['preparing', 'running'].includes(found.activity.status);
                    if (body.mode === 'cancel') {
                        if (!found.activity?.runId || !running) return json(response, 409, { error: '当前没有正在运行的 Agent。' });
                        return json(response, 200, await runAgent('cancel', { runId: found.activity.runId }));
                    }
                    if (!['prompt', 'continue'].includes(body.mode)) return json(response, 400, { error: '不支持的 Agent 操作。' });
                    if (running || agentLaunch) return json(response, 409, { error: '已有 Agent 在运行。' });
                    const target = optionalName(body.target, '请选择已配置的执行器。');
                    const providerTarget = optionalName(body.providerTarget, '请选择 Provider。');
                    const model = optionalModel(body.model);
                    const instruction = cleanInstruction(body.instruction, { required: body.mode === 'prompt' });
                    const engine = videoEngine(body.engine);
                    const options = body.mode === 'continue'
                        ? { continueRun: found.activity?.runId, instruction, target, providerTarget, model, engine }
                        : { production: agentRoute[1], instruction, target, providerTarget, model, engine };
                    if (body.mode === 'continue' && !found.activity?.runId) return json(response, 400, { error: '这个项目还没有可以继续的运行。' });
                    const result = await launchAgent(options);
                    return json(response, result.finished ? 200 : 202, result);
                } catch (error) {
                    if (response.headersSent || response.destroyed) return;
                    const status = error.code === 'AGENT_BUSY' ? 409 : error.code === 'NOT_FOUND' ? 404 : 400;
                    return json(response, status, { error: error.message || '无法启动 Agent。' });
                }
            }
            if (!['GET', 'HEAD'].includes(request.method)) {
                response.setHeader('Allow', 'GET, HEAD');
                return json(response, 405, { error: '只支持读取。' });
            }
            if (url.pathname === '/api/health') return json(response, 200, { ok: true, service: 'video-remake' }, head);
            if (agentRoute && ['GET', 'HEAD'].includes(request.method)) {
                const view = await agentView(agentRoute[1]);
                if (!view) return json(response, 404, { error: '项目不存在。' }, head);
                return json(response, 200, view, head);
            }
            const activityRoute = /^\/api\/projects\/([a-z0-9-]+)\/activity$/.exec(url.pathname);
            if (activityRoute && ['GET', 'HEAD'].includes(request.method)) {
                let catalog;
                try { catalog = JSON.parse(await fs.readFile(path.join(workspace, 'catalog.json'), 'utf8')); }
                catch { return json(response, 404, { error: '项目不存在。' }, head); }
                const project = Array.isArray(catalog.productions) ? catalog.productions.find(item => item?.slug === activityRoute[1]) : null;
                if (!project) return json(response, 404, { error: '项目不存在。' }, head);
                return json(response, 200, { activity: await readProductionActivity(workspace, project.dir || `productions/${project.slug}`) }, head);
            }
            if (url.pathname === '/api/projects') {
                const { projects, warnings } = await readWebLibrary(workspace);
                for (const project of projects) {
                    const packages = await listVideos(path.join(workspace, 'productions', project.slug));
                    const describe = pkg => ({ name: pkg.name, title: pkg.manifest.title || pkg.name, lineage: pkg.lineage });
                    project.templatePackages = packages.filter(pkg => pkg.manifest.template?.format === 'video-template@1').map(describe);
                    project.codePackages = packages.filter(pkg => pkg.manifest.template?.format !== 'video-template@1').map(pkg => ({
                        name: pkg.name, title: pkg.manifest.title || pkg.name, engine: pkg.manifest.engine === FILM_ENGINE ? 'film' : 'hyperframes',
                    }));
                    const sb = await readStoryboardSummary(workspace, project.slug);
                    project.hasStoryboard = sb.hasStoryboard;
                    project.storyboardSummary = sb.storyboardSummary;
                    project.soundtrack = await readProjectSoundtrackBadge(workspace, project.slug, packages);
                }
                return json(response, 200, { projects, warnings }, head);
            }
            const staticFile = staticFiles.get(url.pathname);
            if (staticFile) {
                const output = await fs.readFile(path.join(workspace, 'web', staticFile[0]));
                response.writeHead(200, { 'Content-Type': staticFile[1], 'Content-Length': output.length, 'Cache-Control': 'no-cache' });
                return response.end(head ? undefined : output);
            }
            const posterMatch = /^\/media\/([a-f0-9]{32})\/first-frame.jpg$/.exec(url.pathname);
            if (posterMatch) {
                const { media, referenceMedia } = await readWebLibrary(workspace);
                const asset = media.get(posterMatch[1]);
                if (asset && referenceMedia.some(item => item.url === `media/${posterMatch[1]}`)) {
                    try {
                        const output = await referencePoster(asset);
                        response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': output.length,
                            'Cache-Control': 'no-store' });
                        return response.end(head ? undefined : output);
                    } catch { return json(response, 404, { error: '暂时无法生成原片封面。' }, head); }
                }
            }
            const match = /^\/media\/([a-f0-9]{32})$/.exec(url.pathname);
            if (match) {
                const { media } = await readWebLibrary(workspace);
                const asset = media.get(match[1]);
                if (asset) return await sendMedia(request, response, asset, url.searchParams.has('download'));
            }
            json(response, 404, { error: '页面或媒体不存在。' }, head);
        } catch (error) {
            if (response.destroyed) return;
            if (response.headersSent) { response.destroy(); return; }
            json(response, error.code === 'ENOENT' ? 404 : 500, { error: error.code === 'ENOENT' ? '文件不存在。' : '暂时无法读取视频目录。' }, request.method === 'HEAD');
        }
    });
    let shutdown;
    server.shutdownTasks = () => shutdown ||= Promise.allSettled([references.close(), reproduction.close(), templates.close(), storyboard.close(), soundtrack.close(), Promise.resolve(agentAbort.abort())]);
    server.on('close', () => { void server.shutdownTasks(); });
    return server;
}
