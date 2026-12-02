import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { appError } from './errors.js';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ANCHOR_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VIDEO_CLASSES = new Set(['MF', 'R2V', 'CN', 'I2V']);
const MEDIA_TYPES = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.mp4', 'video/mp4'],
    ['.mov', 'video/quicktime'],
    ['.webm', 'video/webm'],
    ['.wav', 'audio/wav'],
]);

const stateQueues = new Map();

function round1(value) {
    return Math.round((Number(value) || 0) * 10) / 10;
}

function round3(value) {
    return Math.round((Number(value) || 0) * 1000) / 1000;
}

function inside(root, file) {
    const rel = path.relative(root, file);
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function normalizeClass(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : 'ST';
}

export function shotCategory(cls) {
    const normalized = normalizeClass(cls);
    const upper = normalized.toUpperCase();
    if (upper === 'GFX' || upper.startsWith('GFX')) return 'gfx';
    if (upper.startsWith('ST')) return 'static';
    if (VIDEO_CLASSES.has(upper) || upper.startsWith('MF') || upper.startsWith('R2V') || upper.startsWith('CN')) return 'video';
    return 'static';
}

function inferAct(shot, totalDuration, declaredActs) {
    if (shot.act != null && String(shot.act).trim()) return String(shot.act).trim();
    if (Array.isArray(declaredActs) && declaredActs.length) {
        const hit = declaredActs.find((act) => shot.start >= act.start - 0.01 && shot.start < act.end - 0.01);
        if (hit?.name) return String(hit.name);
    }
    if (totalDuration <= 90) return '一';
    const quarter = totalDuration / 4;
    const index = Math.min(3, Math.max(0, Math.floor(shot.start / quarter)));
    return ['一', '二', '三', '四'][index];
}

function isDeprecatedRecord(record) {
    if (!record || typeof record !== 'object') return true;
    if (record.deprecated === true || record.status === 'discarded') return true;
    const note = typeof record.note === 'string' ? record.note : '';
    return /已废弃|测速样片|仅作.*样片|不进正式成片/.test(note);
}

async function readJsonOptional(file) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
        return null;
    }
}

async function resolveSafeFile(realRoot, allowedBase, relativeOrAbs) {
    if (typeof relativeOrAbs !== 'string' || !relativeOrAbs.trim() || relativeOrAbs.includes('\0')) return null;
    const candidate = path.isAbsolute(relativeOrAbs) ? path.resolve(relativeOrAbs) : path.resolve(realRoot, relativeOrAbs);
    if (!inside(allowedBase, candidate)) return null;
    try {
        const stat = await fs.lstat(candidate);
        if (!stat.isFile() || stat.isSymbolicLink()) return null;
        const real = await fs.realpath(candidate);
        if (!inside(allowedBase, real)) return null;
        const ext = path.extname(real).toLowerCase();
        const type = MEDIA_TYPES.get(ext);
        if (!type) return null;
        return { path: real, type, name: path.basename(real), size: stat.size };
    } catch {
        return null;
    }
}

function mediaToken(realPath) {
    return createHash('sha256').update(realPath).digest('hex').slice(0, 32);
}

function registerMedia(mediaMap, slug, resolved) {
    if (!resolved) return null;
    const token = mediaToken(resolved.path);
    if (!mediaMap.has(token)) {
        mediaMap.set(token, { path: resolved.path, type: resolved.type, name: resolved.name });
    }
    return `api/projects/${encodeURIComponent(slug)}/storyboard/media/${token}`;
}

function matchReferenceFrame(shot, refFrames) {
    if (!Array.isArray(refFrames) || !refFrames.length) return null;
    const category = shotCategory(shot.cls);
    const inRange = refFrames.filter((frame) => frame.time >= shot.start - 0.02 && frame.time < shot.end - 0.02);
    if (inRange.length) {
        inRange.sort((a, b) => Math.abs(a.time - (shot.start + 0.05)) - Math.abs(b.time - (shot.start + 0.05)));
        return inRange[0];
    }
    if (category === 'gfx' && shot.start === 0) return null;
    const target = shot.start + Math.min(0.25, shot.duration / 2);
    let best = null;
    let bestDist = Infinity;
    for (const frame of refFrames) {
        const dist = Math.abs(frame.time - target);
        if (dist < bestDist) {
            bestDist = dist;
            best = frame;
        }
    }
    return best && bestDist <= 1.0 ? best : null;
}

async function resolveProduction(workspace, slug) {
    if (!SLUG_RE.test(slug || '')) return null;
    const realRoot = await fs.realpath(path.resolve(workspace));
    const catalog = await readJsonOptional(path.join(realRoot, 'catalog.json'));
    const productions = Array.isArray(catalog?.productions) ? catalog.productions : [];
    const production = productions.find((item) => item?.slug === slug);
    if (!production) return null;
    const dirRel = typeof production.dir === 'string' && production.dir ? production.dir : `productions/${slug}`;
    const prodAbs = path.resolve(realRoot, dirRel);
    if (!inside(realRoot, prodAbs)) return null;
    try {
        const stat = await fs.lstat(prodAbs);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
        const realProd = await fs.realpath(prodAbs);
        if (!inside(realRoot, realProd)) return null;
        const refs = Array.isArray(catalog?.references) ? catalog.references : [];
        const refId = Array.isArray(production.referenceIds) ? production.referenceIds[0] : null;
        const refEntry = refId ? refs.find((item) => item?.id === refId) : null;
        let realRef = null;
        if (refEntry?.dir) {
            const refCandidate = path.resolve(realRoot, refEntry.dir);
            if (inside(realRoot, refCandidate)) {
                try {
                    const rstat = await fs.lstat(refCandidate);
                    if (rstat.isDirectory() && !rstat.isSymbolicLink()) {
                        const resolved = await fs.realpath(refCandidate);
                        if (inside(realRoot, resolved)) realRef = resolved;
                    }
                } catch { /* optional reference dir */ }
            }
        }
        return { realRoot, realProd, realRef, production, referenceId: refId || null };
    } catch {
        return null;
    }
}

function parseShotsDocument(raw) {
    if (Array.isArray(raw)) return { rawShots: raw, declaredActs: null };
    if (raw && typeof raw === 'object' && Array.isArray(raw.shots)) {
        return { rawShots: raw.shots, declaredActs: Array.isArray(raw.acts) ? raw.acts : null };
    }
    return null;
}

function resolveKeyframeEntry(shotState, ledgerById, shotId) {
    const deprecatedIds = new Set();
    for (const raw of [shotState?.keyframe, shotState?.keyframeV2]) {
        if (raw && isDeprecatedRecord(raw) && raw.ledgerId) deprecatedIds.add(raw.ledgerId);
    }
    const candidates = [];
    if (shotState?.keyframeV2 && !isDeprecatedRecord(shotState.keyframeV2)) candidates.push(shotState.keyframeV2);
    if (shotState?.keyframe && !isDeprecatedRecord(shotState.keyframe)) candidates.push(shotState.keyframe);
    for (const candidate of candidates) {
        if (candidate.localPath || candidate.workPath) return candidate;
        if (candidate.ledgerId && ledgerById.has(candidate.ledgerId)) {
            return { ...candidate, localPath: ledgerById.get(candidate.ledgerId).path };
        }
    }
    for (const key of [`kf-${shotId}-v2`, `kf-${shotId}`]) {
        if (deprecatedIds.has(key)) continue;
        const item = ledgerById.get(key);
        if (item?.kind === 'image') return { status: 'landed', localPath: item.path, ledgerId: item.id, provider: item.provider };
    }
    return null;
}

function resolveVideoEntry(shotState, ledgerById, shotId) {
    const candidate = shotState?.video;
    if (candidate && !isDeprecatedRecord(candidate)) {
        if (candidate.landedPath || candidate.localPath || candidate.status) {
            if (!candidate.landedPath && !candidate.localPath && candidate.ledgerId && ledgerById.has(candidate.ledgerId)) {
                return { ...candidate, landedPath: ledgerById.get(candidate.ledgerId).path };
            }
            return candidate;
        }
    }
    for (const key of [`vid-${shotId}`, `video-${shotId}`]) {
        const item = ledgerById.get(key);
        if (item?.kind === 'video') return { status: 'landed', landedPath: item.path, ledgerId: item.id, provider: item.provider };
    }
    return null;
}

function emptyQueueSnapshot() {
    return {
        imageConcurrency: 3,
        imageRunning: [],
        imageQueued: [],
        videoRunning: [],
        videoQueued: [],
        recent: [],
    };
}

/**
 * Read-only storyboard aggregation. Never creates missing files or directories.
 */
export async function readStoryboard(workspace, slug, { queueSnapshot } = {}) {
    const resolved = await resolveProduction(workspace, slug);
    if (!resolved) return null;
    const { realRoot, realProd, realRef, referenceId } = resolved;
    const queue = queueSnapshot || emptyQueueSnapshot();

    const rawShotsDoc = await readJsonOptional(path.join(realProd, 'shots.json'));
    const parsed = parseShotsDocument(rawShotsDoc);
    if (!parsed) {
        return {
            available: false,
            slug,
            referenceId,
            currentStage: null,
            summary: null,
            anchors: [],
            looks: [],
            workflows: {},
            shots: [],
            blockers: [],
            queue,
            media: new Map(),
        };
    }

    const [pipelineState, ledgerDoc, lookIndex] = await Promise.all([
        readJsonOptional(path.join(realProd, 'pipeline-state.json')),
        readJsonOptional(path.join(realProd, 'assets', 'ledger.json')),
        realRef ? readJsonOptional(path.join(realRef, 'look', 'index.json')) : Promise.resolve(null),
    ]);

    const ledgerById = new Map();
    for (const item of Array.isArray(ledgerDoc?.items) ? ledgerDoc.items : []) {
        if (item?.id) ledgerById.set(item.id, item);
    }

    const refFrames = Array.isArray(lookIndex?.frames)
        ? lookIndex.frames
            .filter((frame) => typeof frame?.file === 'string' && typeof frame?.time === 'number' && Number.isFinite(frame.time))
            .map((frame) => ({ file: frame.file, time: frame.time }))
        : [];

    const mediaMap = new Map();
    const rawAnchors = pipelineState?.anchors && typeof pipelineState.anchors === 'object' ? pipelineState.anchors : {};
    const anchors = [];
    for (const [key, entry] of Object.entries(rawAnchors)) {
        if (!entry || typeof entry !== 'object') continue;
        const filePath = entry.localPath || (entry.ledgerId && ledgerById.get(entry.ledgerId)?.path) || entry.workPath || null;
        const file = await resolveSafeFile(realRoot, realProd, filePath);
        anchors.push({
            key,
            status: entry.status || (file ? 'landed' : 'pending'),
            frozen: entry.status === 'frozen',
            ledgerId: entry.ledgerId || null,
            provider: entry.provider || null,
            url: registerMedia(mediaMap, slug, file),
            localPath: file ? path.relative(realRoot, file.path).split(path.sep).join('/') : null,
        });
    }

    const reviewSheetFile = await resolveSafeFile(realRoot, realProd, pipelineState?.reviewSheet);
    const reviewSheetUrl = registerMedia(mediaMap, slug, reviewSheetFile);

    const rawLooks = pipelineState?.looks && typeof pipelineState.looks === 'object' ? pipelineState.looks : {};
    const looks = [];
    for (const [key, entry] of Object.entries(rawLooks)) {
        if (!entry || typeof entry !== 'object') continue;
        const filePath = entry.localPath || (entry.ledgerId && ledgerById.get(entry.ledgerId)?.path) || entry.workPath || null;
        const file = await resolveSafeFile(realRoot, realProd, filePath);
        looks.push({
            key,
            label: entry.label || key,
            status: entry.status || (file ? 'landed' : 'pending'),
            ledgerId: entry.ledgerId || null,
            url: registerMedia(mediaMap, slug, file),
            localPath: file ? path.relative(realRoot, file.path).split(path.sep).join('/') : null,
        });
    }

    const workflows = {};
    if (pipelineState?.workflows && typeof pipelineState.workflows === 'object') {
        for (const [key, wf] of Object.entries(pipelineState.workflows)) {
            if (!wf || typeof wf !== 'object') continue;
            workflows[key] = {
                status: wf.status || 'pending',
                localPath: wf.localPath || null,
                workflowId: wf.workflowId || null,
                note: wf.note || '',
            };
        }
    }

    const activeJobs = new Map();
    for (const job of [...(queue.imageRunning || []), ...(queue.videoRunning || [])]) {
        activeJobs.set(`${job.shotId}:${job.kind}`, { state: 'running', job });
    }
    for (const job of [...(queue.imageQueued || []), ...(queue.videoQueued || [])]) {
        if (!activeJobs.has(`${job.shotId}:${job.kind}`)) activeJobs.set(`${job.shotId}:${job.kind}`, { state: 'queued', job });
    }

    const cleanedRaw = parsed.rawShots
        .filter((item) => item && typeof item === 'object' && SHOT_ID_RE.test(String(item.id || '')))
        .map((item, idx) => {
            const start = Number(item.start) || 0;
            const end = Math.max(start, Number(item.end) || start);
            return {
                index: idx,
                id: String(item.id),
                start: round3(start),
                end: round3(end),
                duration: round3(Math.max(0, end - start)),
                desc: typeof item.desc === 'string' ? item.desc : '',
                cls: normalizeClass(item.cls),
                text: typeof item.text === 'string' ? item.text : '',
                act: item.act != null ? String(item.act) : null,
                look: item.look != null ? String(item.look) : null,
                referenceFrame: typeof item.referenceFrame === 'string' ? item.referenceFrame : null,
            };
        });

    const totalDurationSec = cleanedRaw.length
        ? round3(Math.max(...cleanedRaw.map((item) => item.end)) - Math.min(...cleanedRaw.map((item) => item.start)))
        : 0;

    const shotsState = pipelineState?.shots && typeof pipelineState.shots === 'object' ? pipelineState.shots : {};
    const shots = [];

    let keyframeShotsTotal = 0;
    let keyframeShotsDone = 0;
    let keyframeCoveredSec = 0;
    let videoShotsTotal = 0;
    let videoShotsDone = 0;
    let videoDurationSec = 0;
    let videoDoneSec = 0;
    let staticShotsTotal = 0;
    let staticShotsDone = 0;
    let staticDurationSec = 0;
    let staticDoneSec = 0;
    let gfxShotsTotal = 0;
    let gfxDurationSec = 0;
    let approvedShots = 0;
    let approvedDurationSec = 0;
    let remadeDurationSec = 0;
    const actMap = new Map();
    const classMap = new Map();

    for (const item of cleanedRaw) {
        const sState = shotsState[item.id] && typeof shotsState[item.id] === 'object' ? shotsState[item.id] : {};
        const cls = normalizeClass(sState.clsOverride || item.cls);
        const category = shotCategory(cls);
        const act = inferAct(item, totalDurationSec, parsed.declaredActs);
        const look = sState.look || item.look || null;

        let refFrameFile = null;
        let refFrameRel = null;
        if (realRef) {
            if (item.referenceFrame) {
                refFrameFile = await resolveSafeFile(realRef, realRef, item.referenceFrame);
                if (refFrameFile) refFrameRel = path.relative(realRoot, refFrameFile.path).split(path.sep).join('/');
            } else {
                const matched = matchReferenceFrame({ ...item, cls }, refFrames);
                if (matched) {
                    refFrameFile = await resolveSafeFile(path.join(realRef, 'look'), realRef, matched.file);
                    if (refFrameFile) refFrameRel = path.relative(realRoot, refFrameFile.path).split(path.sep).join('/');
                }
            }
        }

        const kfEntry = resolveKeyframeEntry(sState, ledgerById, item.id);
        const kfFile = kfEntry ? await resolveSafeFile(realRoot, realProd, kfEntry.localPath || kfEntry.workPath) : null;
        const hasKeyframe = Boolean(kfFile && kfEntry?.status !== 'failed');

        const vidEntry = resolveVideoEntry(sState, ledgerById, item.id);
        const vidFile = vidEntry ? await resolveSafeFile(realRoot, realProd, vidEntry.landedPath || vidEntry.localPath) : null;
        const hasVideo = Boolean(vidFile && ['landed', 'completed', 'approved'].includes(vidEntry?.status || 'landed'));

        const kfActive = activeJobs.get(`${item.id}:keyframe`);
        const vidActive = activeJobs.get(`${item.id}:video`);

        let status = 'pending';
        if (category === 'gfx') {
            status = sState.approved ? 'approved' : 'code_only';
        } else if (vidActive?.state === 'running') {
            status = 'generating_video';
        } else if (kfActive?.state === 'running') {
            status = 'generating_keyframe';
        } else if (vidEntry?.status === 'submitted_uncertain') {
            status = 'uncertain';
        } else if (vidEntry?.status === 'submitted') {
            status = 'generating_video';
        } else if (vidActive?.state === 'queued' || kfActive?.state === 'queued') {
            status = 'queued';
        } else if (sState.approved && ((category === 'video' && hasVideo) || (category === 'static' && hasKeyframe))) {
            status = 'approved';
        } else if (category === 'video' && hasVideo) {
            status = 'video_ready';
        } else if (vidEntry?.status === 'failed' || kfEntry?.status === 'failed') {
            status = 'failed';
        } else if (hasKeyframe) {
            status = 'keyframe_ready';
        }

        const approved = Boolean(sState.approved);
        if (approved) {
            approvedShots += 1;
            approvedDurationSec += item.duration;
        }

        if (category === 'gfx') {
            gfxShotsTotal += 1;
            gfxDurationSec += item.duration;
            if (approved) remadeDurationSec += item.duration;
        } else if (category === 'static') {
            keyframeShotsTotal += 1;
            staticShotsTotal += 1;
            staticDurationSec += item.duration;
            if (hasKeyframe) {
                keyframeShotsDone += 1;
                keyframeCoveredSec += item.duration;
                staticShotsDone += 1;
                staticDoneSec += item.duration;
                remadeDurationSec += item.duration;
            }
        } else {
            keyframeShotsTotal += 1;
            videoShotsTotal += 1;
            videoDurationSec += item.duration;
            if (hasKeyframe) {
                keyframeShotsDone += 1;
                keyframeCoveredSec += item.duration;
            }
            if (hasVideo) {
                videoShotsDone += 1;
                videoDoneSec += item.duration;
                remadeDurationSec += item.duration;
            }
        }

        if (!actMap.has(act)) {
            actMap.set(act, { name: act, totalShots: 0, videoShotsTotal: 0, videoShotsDone: 0, keyframeShotsTotal: 0, keyframeShotsDone: 0, totalDurationSec: 0, remadeDurationSec: 0 });
        }
        const actStat = actMap.get(act);
        actStat.totalShots += 1;
        actStat.totalDurationSec += item.duration;
        if (category !== 'gfx') {
            actStat.keyframeShotsTotal += 1;
            if (hasKeyframe) actStat.keyframeShotsDone += 1;
        }
        if (category === 'video') {
            actStat.videoShotsTotal += 1;
            if (hasVideo) {
                actStat.videoShotsDone += 1;
                actStat.remadeDurationSec += item.duration;
            }
        } else if (category === 'static' && hasKeyframe) {
            actStat.remadeDurationSec += item.duration;
        } else if (category === 'gfx' && approved) {
            actStat.remadeDurationSec += item.duration;
        }

        const clsBucket = cls.startsWith('ST') ? 'ST' : cls;
        if (!classMap.has(clsBucket)) classMap.set(clsBucket, { cls: clsBucket, total: 0, done: 0, durationSec: 0 });
        const cStat = classMap.get(clsBucket);
        cStat.total += 1;
        cStat.durationSec += item.duration;
        if ((category === 'video' && hasVideo) || (category === 'static' && hasKeyframe) || (category === 'gfx' && approved)) {
            cStat.done += 1;
        }

        shots.push({
            id: item.id,
            index: item.index,
            start: item.start,
            end: item.end,
            duration: item.duration,
            act,
            look,
            cls,
            category,
            desc: item.desc,
            text: item.text,
            status,
            approved,
            reviewNote: typeof sState.reviewNote === 'string' ? sState.reviewNote : '',
            prompt: typeof sState.prompt === 'string' ? sState.prompt : '',
            videoPrompt: typeof sState.videoPrompt === 'string' ? sState.videoPrompt : '',
            referenceFrameUrl: registerMedia(mediaMap, slug, refFrameFile),
            referenceFramePath: refFrameRel,
            keyframe: hasKeyframe ? {
                url: registerMedia(mediaMap, slug, kfFile),
                localPath: path.relative(realRoot, kfFile.path).split(path.sep).join('/'),
                ledgerId: kfEntry?.ledgerId || null,
                provider: kfEntry?.provider || null,
            } : null,
            video: vidEntry ? {
                status: vidEntry.status || (hasVideo ? 'landed' : 'pending'),
                mode: vidEntry.mode || null,
                url: hasVideo ? registerMedia(mediaMap, slug, vidFile) : null,
                localPath: hasVideo ? path.relative(realRoot, vidFile.path).split(path.sep).join('/') : null,
                ledgerId: vidEntry.ledgerId || null,
                requestId: vidEntry.requestId || null,
                taskId: vidEntry.taskId || null,
                gpuSeconds: vidEntry.gpuSeconds ?? null,
                error: vidEntry.error || null,
            } : null,
            lastError: vidEntry?.error || kfEntry?.error || null,
        });
    }

    const acts = [...actMap.values()].map((entry) => ({
        ...entry,
        totalDurationSec: round1(entry.totalDurationSec),
        remadeDurationSec: round1(entry.remadeDurationSec),
        progressPercent: entry.totalDurationSec > 0 ? Math.min(100, Math.round((entry.remadeDurationSec / entry.totalDurationSec) * 100)) : 0,
    }));

    const byClass = [...classMap.values()].map((entry) => ({
        ...entry,
        durationSec: round1(entry.durationSec),
    }));

    const remadeSecRounded = round1(remadeDurationSec);
    const totalSecRounded = round1(totalDurationSec);
    const summary = {
        totalShots: shots.length,
        totalDurationSec: totalSecRounded,
        remadeDurationSec: remadeSecRounded,
        coveredDurationSec: remadeSecRounded,
        progressPercent: totalDurationSec > 0 ? Math.min(100, Math.round((remadeDurationSec / totalDurationSec) * 100)) : 0,
        keyframeShotsTotal,
        keyframeShotsDone,
        keyframeCoveredSec: round1(keyframeCoveredSec),
        videoShotsTotal,
        videoShotsDone,
        videoDurationSec: round1(videoDurationSec),
        videoDoneSec: round1(videoDoneSec),
        staticShotsTotal,
        staticShotsDone,
        staticDurationSec: round1(staticDurationSec),
        staticDoneSec: round1(staticDoneSec),
        gfxShotsTotal,
        gfxDurationSec: round1(gfxDurationSec),
        approvedShots,
        approvedDurationSec: round1(approvedDurationSec),
        acts,
        byClass,
    };

    return {
        available: true,
        slug,
        referenceId,
        currentStage: pipelineState?.currentStage || null,
        engine: pipelineState?.engine || null,
        decisions: pipelineState?.decisions || {},
        reviewSheetUrl,
        summary,
        anchors,
        looks,
        workflows,
        shots,
        blockers: Array.isArray(pipelineState?.blockers) ? pipelineState.blockers : [],
        queue,
        media: mediaMap,
    };
}

/**
 * Lightweight read-only summary for GET /api/projects.
 */
export async function readStoryboardSummary(workspace, slug) {
    const board = await readStoryboard(workspace, slug);
    if (!board?.available) return { hasStoryboard: false, storyboardSummary: null };
    const s = board.summary;
    return {
        hasStoryboard: true,
        storyboardSummary: {
            totalShots: s.totalShots,
            totalDurationSec: s.totalDurationSec,
            remadeDurationSec: s.remadeDurationSec,
            progressPercent: s.progressPercent,
            keyframeShotsTotal: s.keyframeShotsTotal,
            keyframeShotsDone: s.keyframeShotsDone,
            videoShotsTotal: s.videoShotsTotal,
            videoShotsDone: s.videoShotsDone,
            approvedShots: s.approvedShots,
        },
    };
}

/**
 * Serialized atomic updater for productions/<slug>/pipeline-state.json.
 */
export async function updatePipelineState(workspace, slug, mutator) {
    const resolved = await resolveProduction(workspace, slug);
    if (!resolved) throw appError('NOT_FOUND', `制作不存在: ${slug}`);
    const key = path.join(resolved.realProd, 'pipeline-state.json');
    const prev = stateQueues.get(key) || Promise.resolve();
    const next = prev.then(async () => {
        const current = (await readJsonOptional(key)) || {
            schema: 'video-remake-pipeline@1',
            production: slug,
            currentStage: 'storyboard',
            anchors: {},
            looks: {},
            workflows: {},
            shots: {},
            blockers: [],
        };
        if (!current.shots || typeof current.shots !== 'object') current.shots = {};
        if (!current.anchors || typeof current.anchors !== 'object') current.anchors = {};
        if (!current.looks || typeof current.looks !== 'object') current.looks = {};
        if (!current.workflows || typeof current.workflows !== 'object') current.workflows = {};
        if (!Array.isArray(current.blockers)) current.blockers = [];
        const output = await mutator(current, resolved);
        current.updatedAt = new Date().toISOString();
        const tmp = `${key}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        await fs.writeFile(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
        await fs.rename(tmp, key);
        return output ?? current;
    });
    stateQueues.set(key, next.catch(() => {}));
    return next;
}

export async function reviewShots(workspace, slug, { shotIds, decision, note = '' }) {
    if (!Array.isArray(shotIds) || !shotIds.length) throw appError('INVALID_INPUT', '请至少选择一个镜头。');
    if (!['approve', 'reject', 'reset'].includes(decision)) throw appError('INVALID_INPUT', '审阅操作只能是 approve、reject 或 reset。');
    if (typeof note !== 'string' || note.length > 1000) throw appError('INVALID_INPUT', '审阅备注不能超过 1000 字。');
    const cleanIds = [...new Set(shotIds.map(String))];
    for (const id of cleanIds) {
        if (!SHOT_ID_RE.test(id)) throw appError('INVALID_INPUT', `镜头 ID 无效: ${id}`);
    }
    return updatePipelineState(workspace, slug, (state) => {
        for (const id of cleanIds) {
            const entry = (state.shots[id] && typeof state.shots[id] === 'object') ? state.shots[id] : {};
            if (decision === 'approve') {
                entry.approved = true;
                entry.approvedAt = new Date().toISOString();
                if (note.trim()) entry.reviewNote = note.trim();
            } else if (decision === 'reject') {
                entry.approved = false;
                delete entry.approvedAt;
                entry.reviewNote = note.trim() || '待重做';
            } else {
                entry.approved = false;
                delete entry.approvedAt;
                entry.reviewNote = '';
            }
            state.shots[id] = entry;
        }
        return { updated: cleanIds.length, decision };
    });
}

export async function updateShotMeta(workspace, slug, shotId, patch = {}) {
    if (!SHOT_ID_RE.test(String(shotId || ''))) throw appError('INVALID_INPUT', '镜头 ID 无效。');
    if (!patch || typeof patch !== 'object') throw appError('INVALID_INPUT', '更新内容无效。');
    return updatePipelineState(workspace, slug, (state) => {
        const entry = (state.shots[shotId] && typeof state.shots[shotId] === 'object') ? state.shots[shotId] : {};
        if (patch.prompt !== undefined) {
            if (typeof patch.prompt !== 'string' || patch.prompt.length > 4000) throw appError('INVALID_INPUT', '生图提示词不能超过 4000 字。');
            entry.prompt = patch.prompt.trim();
        }
        if (patch.videoPrompt !== undefined) {
            if (typeof patch.videoPrompt !== 'string' || patch.videoPrompt.length > 4000) throw appError('INVALID_INPUT', '出片提示词不能超过 4000 字。');
            entry.videoPrompt = patch.videoPrompt.trim();
        }
        if (patch.cls !== undefined) {
            if (typeof patch.cls !== 'string' || patch.cls.trim().length > 24) throw appError('INVALID_INPUT', '镜头分级无效。');
            entry.clsOverride = patch.cls.trim();
        }
        if (patch.look !== undefined) {
            if (patch.look !== null && (typeof patch.look !== 'string' || patch.look.trim().length > 64)) throw appError('INVALID_INPUT', 'LOOK 标识无效。');
            entry.look = patch.look ? patch.look.trim() : null;
        }
        if (patch.note !== undefined) {
            if (typeof patch.note !== 'string' || patch.note.length > 1000) throw appError('INVALID_INPUT', '备注不能超过 1000 字。');
            entry.reviewNote = patch.note.trim();
        }
        if (patch.decision !== undefined) {
            if (!['approve', 'reject', 'reset'].includes(patch.decision)) throw appError('INVALID_INPUT', '审阅操作无效。');
            entry.approved = patch.decision === 'approve';
            if (patch.decision === 'approve') entry.approvedAt = new Date().toISOString();
            else delete entry.approvedAt;
        }
        state.shots[shotId] = entry;
        return entry;
    });
}

export async function setAnchorFrozen(workspace, slug, key, frozen) {
    if (!ANCHOR_KEY_RE.test(String(key || ''))) throw appError('INVALID_INPUT', '锚点名称无效。');
    return updatePipelineState(workspace, slug, (state) => {
        const anchor = state.anchors[key];
        if (!anchor || typeof anchor !== 'object') throw appError('NOT_FOUND', `找不到锚点: ${key}`);
        anchor.status = frozen ? 'frozen' : 'landed';
        if (frozen) anchor.frozenAt = new Date().toISOString();
        else delete anchor.frozenAt;
        return anchor;
    });
}
