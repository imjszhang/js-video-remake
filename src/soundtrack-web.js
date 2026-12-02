// Web controller for project soundtrack design, synthesis, auditioning and reference listen summaries.

import fs from 'node:fs/promises';
import path from 'node:path';
import { appError } from './errors.js';
import { resolveConfig } from './config.js';
import { findReference, readCatalog } from './catalog.js';
import { readReferenceCatalog } from './references.js';
import { listenReference } from './reference-listen.js';
import { designSoundtrack, renderSoundtrack } from './soundtrack/index.js';
import { listVideos } from './videos.js';
import { FILM_ENGINE } from './film/constants.js';
import { isWithin } from './schema.js';
import { STYLES } from './soundtrack/synth.js';

const BODY_LIMIT = 64 * 1024;
const STYLE_LIST = [
    { id: 'slap-house', label: 'Slap House · 重低音变装', note: '强底鼓、弹性 Slap Bass 与律动卡点' },
    { id: 'electro-runway', label: 'Electro Runway · 秀场电音', note: '密集 16 分律动与高亮合成器推进' },
    { id: 'tech-pulse', label: 'Tech Pulse · 科技脉冲', note: '干净极简 FM 拨弦与现代演示节奏' },
    { id: 'lofi-chill', label: 'Lo-fi Chill · 温暖轻律动', note: '电钢七和弦与放松摇摆鼓组' },
    { id: 'cinematic-minimal', label: 'Cinematic Minimal · 极简氛围', note: '长尾混响铺底与柔和脉冲' },
];
const KEY_LIST = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

function json(response, status, body, head = false) {
    if (response.destroyed || response.writableEnded) return;
    const output = JSON.stringify(body);
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(output),
        'Cache-Control': 'no-store',
    });
    response.end(head ? undefined : output);
}

function assertWriteOrigin(request) {
    if (request.headers['x-remake-action'] !== 'soundtrack' || request.headers['sec-fetch-site'] === 'cross-site') {
        request.resume();
        return false;
    }
    const origin = request.headers.origin;
    if (origin) {
        try {
            const parsed = new URL(origin);
            if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host !== request.headers.host) {
                request.resume();
                return false;
            }
        } catch {
            request.resume();
            return false;
        }
    }
    return true;
}

async function readJsonBody(request) {
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        request.resume();
        throw appError('UNSUPPORTED_MEDIA', '请求需要 JSON 内容。');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > BODY_LIMIT) {
            request.resume();
            throw appError('TOO_LARGE', '请求内容不能超过 64 KiB。');
        }
        chunks.push(chunk);
    }
    try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
        return body;
    } catch {
        throw appError('INVALID_INPUT', '请求内容不是有效的 JSON 对象。');
    }
}

function errorStatus(error) {
    if (error?.code === 'FORBIDDEN') return 403;
    if (error?.code === 'NOT_FOUND') return 404;
    if (error?.code === 'ALREADY_EXISTS') return 409;
    if (error?.code === 'TOO_LARGE') return 413;
    if (error?.code === 'UNSUPPORTED_MEDIA') return 415;
    if (error?.code) return 400;
    return 500;
}

async function safeReadFile(root, file) {
    try {
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) return null;
        const real = await fs.realpath(file);
        const realRoot = await fs.realpath(root);
        if (!isWithin(realRoot, real)) return null;
        return await fs.readFile(real, 'utf8');
    } catch {
        return null;
    }
}

async function safeFileStat(root, file) {
    try {
        const stat = await fs.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) return null;
        const real = await fs.realpath(file);
        const realRoot = await fs.realpath(root);
        if (!isWithin(realRoot, real)) return null;
        return { path: real, stat };
    } catch {
        return null;
    }
}

/**
 * Compact, UI-friendly summary of a reference's `listen/audio.json` (read-only).
 */
export async function readReferenceListenDetail(workspace, reference, { includeFull = false } = {}) {
    if (!reference?.dir || !reference?.id) return null;
    const refsRoot = path.resolve(workspace, 'references');
    const refDir = path.resolve(workspace, reference.dir);
    if (!isWithin(refsRoot, refDir)) return null;
    const rawJson = await safeReadFile(refsRoot, path.join(refDir, 'listen', 'audio.json'));
    if (!rawJson) return null;
    let parsed;
    try { parsed = JSON.parse(rawJson); }
    catch { return null; }
    if (parsed?.schema !== 'video-remake.reference-listen@1') return null;

    const qaInfo = await safeFileStat(refsRoot, path.join(refDir, 'listen', 'qa.svg'));
    const qaStamp = qaInfo ? Math.trunc(qaInfo.stat.mtimeMs) : 0;
    const qaUrl = qaInfo ? `api/references/listen/${encodeURIComponent(reference.id)}/qa.svg?v=${qaStamp}` : null;

    const base = {
        referenceId: reference.id,
        backend: parsed.backend || 'node',
        duration: parsed.duration,
        bpm: parsed.bpm,
        beatPeriod: parsed.beatPeriod,
        timeSignature: parsed.timeSignature || 4,
        beatConfidence: parsed.beatConfidence ?? null,
        key: parsed.key,
        scale: parsed.scale,
        keyLabel: `${parsed.key || 'F'} ${parsed.scale || 'minor'}`,
        keyConfidence: parsed.keyConfidence ?? null,
        style: parsed.style || 'slap-house',
        dropTime: parsed.dropTime ?? null,
        chordDegrees: parsed.chordDegrees || [],
        beatCount: Array.isArray(parsed.beats) ? parsed.beats.length : 0,
        downbeatCount: Array.isArray(parsed.downbeats) ? parsed.downbeats.length : 0,
        sectionCount: Array.isArray(parsed.sections) ? parsed.sections.length : 0,
        qaUrl,
    };

    if (!includeFull) return base;
    const summary = await safeReadFile(refsRoot, path.join(refDir, 'listen', 'summary.md'));
    return {
        ...base,
        range: parsed.range || { start: 0, end: parsed.duration },
        loudness: parsed.loudness || null,
        timbre: parsed.timbre || null,
        sections: parsed.sections || [],
        hitPoints: parsed.hitPoints || [],
        vocalWindows: parsed.vocalWindows || [],
        chords: parsed.chords || [],
        onsetCounts: {
            kick: parsed.onsets?.kick?.length || 0,
            snare: parsed.onsets?.snare?.length || 0,
            hat: parsed.onsets?.hat?.length || 0,
        },
        warnings: parsed.warnings || [],
        summary: summary || '',
    };
}

/**
 * Safely read `references/<id>/listen/qa.svg` bytes for HTTP serving.
 */
export async function readReferenceListenQaSvg(workspace, config, referenceId) {
    const catalog = await readReferenceCatalog(config);
    const reference = findReference(catalog, referenceId);
    if (!reference?.dir) return null;
    const refsRoot = path.resolve(workspace, 'references');
    const refDir = path.resolve(workspace, reference.dir);
    if (!isWithin(refsRoot, refDir)) return null;
    const svgPath = path.join(refDir, 'listen', 'qa.svg');
    const info = await safeFileStat(refsRoot, svgPath);
    if (!info) return null;
    return await fs.readFile(info.path);
}

function summarizeBlueprint(bp) {
    if (!bp || bp.schema !== 'video-remake.soundtrack@1') return null;
    return {
        schema: bp.schema,
        seed: bp.seed,
        referenceId: bp.referenceId || null,
        duration: bp.duration,
        fps: bp.fps || 30,
        bpm: bp.bpm,
        timeSignature: bp.timeSignature || 4,
        key: bp.key || 'F',
        scale: bp.scale || 'minor',
        style: bp.style || 'slap-house',
        chordDegrees: bp.chordDegrees || [],
        timbre: bp.timbre || null,
        dropTime: bp.dropTime ?? null,
        beats: bp.beats || [],
        downbeats: bp.downbeats || [],
        sections: bp.sections || [],
        hitPoints: bp.hitPoints || [],
        mixing: bp.mixing || null,
        rendered: bp.rendered || null,
        onsetCounts: {
            kick: bp.onsets?.kick?.length || 0,
            snare: bp.onsets?.snare?.length || 0,
            hat: bp.onsets?.hat?.length || 0,
            hit: bp.onsets?.hit?.length || 0,
        },
    };
}

async function resolveProjectContext(workspace, slug, requestedVideo) {
    const config = resolveConfig({ workspace });
    let catalog;
    try { catalog = await readCatalog(config.catalogPath); }
    catch { return null; }
    const production = (catalog.productions || []).find(item => item.slug === slug);
    if (!production) return null;
    const productionDir = path.resolve(workspace, production.dir || `productions/${slug}`);
    if (!isWithin(path.resolve(workspace, 'productions'), productionDir)) return null;

    const allPackages = await listVideos(productionDir);
    const activeDraftVersions = new Set([
        production.drafts?.version,
        production.drafts?.activeVersion,
        ...(Array.isArray(production.drafts) ? production.drafts.map(d => d?.video || d?.version || d?.name) : []),
    ].filter(Boolean));
    const packages = [];
    for (const pkg of allPackages) {
        const bpFile = await safeFileStat(productionDir, path.join(pkg.dir, 'soundtrack.json'));
        const wavFile = await safeFileStat(productionDir, path.join(pkg.dir, 'assets', 'soundtrack.wav'));
        const draftManifest = await safeFileStat(productionDir, path.join(productionDir, 'drafts', pkg.name, 'MANIFEST.json'));
        const isTemplate = pkg.manifest.template?.format === 'video-template@1';
        const isDrafted = activeDraftVersions.has(pkg.name) || Boolean(draftManifest);
        packages.push({
            name: pkg.name,
            title: pkg.manifest.title || pkg.name,
            engine: pkg.manifest.engine === FILM_ENGINE ? 'film' : 'hyperframes',
            isTemplate,
            frozen: isDrafted && !isTemplate,
            hasSoundtrack: Boolean(bpFile),
            hasWav: Boolean(wavFile),
            durationSec: pkg.manifest.frame?.frames && pkg.manifest.frame?.fps
                ? Math.round((pkg.manifest.frame.frames / pkg.manifest.frame.fps) * 1000) / 1000
                : null,
            dir: pkg.dir,
        });
    }

    // Choose selected target: explicit ?video, else first code package with soundtrack,
    // else sole/latest code package, else production-level assets/audio.
    let selectedPkg = null;
    if (requestedVideo && requestedVideo !== '__assets__') {
        selectedPkg = packages.find(item => item.name === requestedVideo) || null;
        if (!selectedPkg) throw appError('NOT_FOUND', `没有代码视频包: ${requestedVideo}`);
    } else if (requestedVideo !== '__assets__') {
        const codePkgs = packages.filter(item => !item.isTemplate);
        selectedPkg = codePkgs.find(item => item.hasSoundtrack) || codePkgs.at(-1) || packages.find(item => item.hasSoundtrack) || null;
    }

    const blueprintPath = selectedPkg
        ? path.join(selectedPkg.dir, 'soundtrack.json')
        : path.join(productionDir, 'assets', 'audio', 'soundtrack.json');
    const wavPath = selectedPkg
        ? path.join(selectedPkg.dir, 'assets', 'soundtrack.wav')
        : path.join(productionDir, 'assets', 'audio', 'soundtrack.wav');

    const rawBp = await safeReadFile(productionDir, blueprintPath);
    let blueprint = null;
    if (rawBp) {
        try { blueprint = summarizeBlueprint(JSON.parse(rawBp)); }
        catch { blueprint = null; }
    }
    const wavInfo = await safeFileStat(productionDir, wavPath);

    // Check if film.json in selected package is synced.
    let filmSynced = false;
    if (selectedPkg?.engine === 'film') {
        const rawFilm = await safeReadFile(productionDir, path.join(selectedPkg.dir, 'film.json'));
        if (rawFilm) {
            try { filmSynced = Boolean(JSON.parse(rawFilm)?.soundtrack?.file); }
            catch { filmSynced = false; }
        }
    }

    // Load bound references + listen details.
    const references = [];
    for (const refId of production.referenceIds || []) {
        const ref = findReference(catalog, refId);
        if (!ref) continue;
        let title = ref.title || ref.archiveVideoId || ref.id;
        let available = false;
        const sourceRaw = ref.dir ? await safeReadFile(path.resolve(workspace, 'references'), path.join(workspace, ref.dir, 'SOURCE.json')) : null;
        if (sourceRaw) {
            try {
                const src = JSON.parse(sourceRaw);
                if (src.title) title = src.title;
                if (src.videoPath) {
                    const s = await fs.stat(src.videoPath).catch(() => null);
                    available = Boolean(s?.isFile() && s.size > 0);
                }
            } catch { /* ignore */ }
        }
        const listen = await readReferenceListenDetail(workspace, ref, { includeFull: true });
        references.push({ id: ref.id, title, available, listen });
    }

    const videoQuery = selectedPkg ? `video=${encodeURIComponent(selectedPkg.name)}` : 'video=__assets__';
    const wavUrl = wavInfo
        ? `api/projects/${encodeURIComponent(slug)}/soundtrack/audio?${videoQuery}&v=${Math.trunc(wavInfo.stat.mtimeMs)}`
        : null;

    return {
        config,
        production,
        productionDir,
        selectedPkg,
        wavInfo,
        payload: {
            slug,
            selectedVideo: selectedPkg ? selectedPkg.name : '__assets__',
            filmSynced,
            packages: packages.map(({ dir: _dir, ...rest }) => rest),
            references,
            blueprint,
            wavUrl,
            wavBytes: wavInfo ? wavInfo.stat.size : 0,
            styles: STYLE_LIST,
            keys: KEY_LIST,
        },
    };
}

/**
 * Lightweight badge info attached to `/api/projects` entries.
 */
export async function readProjectSoundtrackBadge(workspace, slug, packages = []) {
    const productionDir = path.resolve(workspace, 'productions', slug);
    for (const pkg of packages) {
        const bp = await safeFileStat(productionDir, path.join(pkg.dir, 'soundtrack.json'));
        if (bp) {
            try {
                const parsed = JSON.parse(await fs.readFile(bp.path, 'utf8'));
                if (parsed?.schema === 'video-remake.soundtrack@1') {
                    return { hasSoundtrack: true, bpm: parsed.bpm, style: parsed.style };
                }
            } catch { /* ignore */ }
        }
    }
    const standalone = await safeFileStat(productionDir, path.join(productionDir, 'assets', 'audio', 'soundtrack.json'));
    if (standalone) {
        try {
            const parsed = JSON.parse(await fs.readFile(standalone.path, 'utf8'));
            if (parsed?.schema === 'video-remake.soundtrack@1') {
                return { hasSoundtrack: true, bpm: parsed.bpm, style: parsed.style };
            }
        } catch { /* ignore */ }
    }
    return { hasSoundtrack: false };
}

export function createSoundtrackController({ root, deps = {}, sendAsset }) {
    const workspace = path.resolve(root);
    let busy = false;

    async function handle(request, response, url) {
        const match = /^\/api\/projects\/([a-z0-9-]+)\/soundtrack(?:\/(audio|listen|design|render))?$/.exec(url.pathname);
        if (!match) return false;
        const slug = match[1];
        const action = match[2] || '';
        const method = request.method;
        const head = method === 'HEAD';

        try {
            if (!action || action === 'audio') {
                if (!['GET', 'HEAD'].includes(method)) {
                    response.setHeader('Allow', 'GET, HEAD');
                    json(response, 405, { error: '此接口只支持读取。' });
                    return true;
                }
                const videoParam = url.searchParams.get('video') || undefined;
                const ctx = await resolveProjectContext(workspace, slug, videoParam);
                if (!ctx) {
                    json(response, 404, { error: '项目不存在。' }, head);
                    return true;
                }
                if (action === 'audio') {
                    if (!ctx.wavInfo) {
                        json(response, 404, { error: '尚未合成配乐音频。' }, head);
                        return true;
                    }
                    await sendAsset(request, response, {
                        path: ctx.wavInfo.path,
                        type: 'audio/wav',
                        name: `${slug}-${ctx.selectedPkg?.name || 'audio'}-soundtrack.wav`,
                    }, url.searchParams.has('download'));
                    return true;
                }
                json(response, 200, ctx.payload, head);
                return true;
            }

            if (method !== 'POST') {
                response.setHeader('Allow', 'POST');
                json(response, 405, { error: '此接口只支持 POST。' });
                return true;
            }
            if (!assertWriteOrigin(request)) {
                json(response, 403, { error: '请从配乐工坊页面发起操作。' });
                return true;
            }
            if (busy) {
                request.resume();
                json(response, 409, { error: '正在执行音频分析或合成，请稍候。' });
                return true;
            }

            const body = await readJsonBody(request);
            const env = deps.env ?? process.env;
            const config = resolveConfig({ workspace }, env, workspace);
            busy = true;
            try {
                if (action === 'listen') {
                    const ctx = await resolveProjectContext(workspace, slug);
                    if (!ctx) throw appError('NOT_FOUND', '项目不存在。');
                    const refId = typeof body.referenceId === 'string' && body.referenceId.trim()
                        ? body.referenceId.trim()
                        : ctx.references?.[0]?.id || ctx.production.referenceIds?.[0];
                    if (!refId) throw appError('NOT_FOUND', '该项目未绑定参考视频，无法分析配乐。');
                    const backend = typeof body.backend === 'string' ? body.backend : 'auto';
                    const listenResult = await listenReference(config, { id: refId, backend }, deps);
                    const refreshed = await resolveProjectContext(workspace, slug, body.video || undefined);
                    json(response, 200, { ok: true, result: listenResult, soundtrack: refreshed.payload });
                    return true;
                }

                const videoArg = body.video && body.video !== '__assets__' ? String(body.video) : undefined;
                if (action === 'design') {
                    if (body.style !== undefined && !STYLES.has(body.style)) {
                        throw appError('INVALID_INPUT', `不支持的配乐风格: ${body.style}`);
                    }
                    const designed = await designSoundtrack(config, {
                        slug,
                        video: videoArg,
                        ref: typeof body.referenceId === 'string' && body.referenceId ? body.referenceId : undefined,
                        seed: body.seed !== undefined && body.seed !== '' ? Number(body.seed) : undefined,
                        style: typeof body.style === 'string' && body.style ? body.style : undefined,
                        bpm: body.bpm !== undefined && body.bpm !== '' ? Number(body.bpm) : undefined,
                        key: typeof body.key === 'string' && body.key ? body.key : undefined,
                        scale: typeof body.scale === 'string' && body.scale ? body.scale : undefined,
                        duration: body.duration !== undefined && body.duration !== '' ? Number(body.duration) : undefined,
                        force: true,
                    });
                    let rendered = null;
                    if (body.render !== false) {
                        rendered = await renderSoundtrack(config, {
                            slug,
                            video: videoArg,
                            renderer: typeof body.renderer === 'string' ? body.renderer : 'auto',
                            force: true,
                        }, deps);
                    }
                    const refreshed = await resolveProjectContext(workspace, slug, body.video || undefined);
                    json(response, 200, { ok: true, designed, rendered, soundtrack: refreshed.payload });
                    return true;
                }

                if (action === 'render') {
                    const rendered = await renderSoundtrack(config, {
                        slug,
                        video: videoArg,
                        renderer: typeof body.renderer === 'string' ? body.renderer : 'auto',
                        force: true,
                    }, deps);
                    const refreshed = await resolveProjectContext(workspace, slug, body.video || undefined);
                    json(response, 200, { ok: true, rendered, soundtrack: refreshed.payload });
                    return true;
                }
            } finally {
                busy = false;
            }
        } catch (error) {
            if (response.destroyed || response.headersSent) return true;
            json(response, errorStatus(error), { error: error.message || '配乐操作失败。', code: error.code || 'SOUNDTRACK_FAILED' }, head);
            return true;
        }
        return false;
    }

    return { handle, close: () => Promise.resolve() };
}
