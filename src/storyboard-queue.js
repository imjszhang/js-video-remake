import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveConfig } from './config.js';
import { appError } from './errors.js';
import { httpFetch } from './http.js';
import { mediaProxy } from './media/config.js';
import { mediaImage } from './media/index.js';
import { land } from './media/land.js';
import { createHubClient } from './media/mcp-hub.js';
import { readStoryboard, updatePipelineState } from './storyboard.js';

const execFileAsync = promisify(execFile);

const DEFAULT_IMAGE_CONCURRENCY = 3;
const MAX_IMAGE_CONCURRENCY = 6;
const DEFAULT_POLL_MS = 15000;
const MAX_RECENT_JOBS = 60;
const SHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

async function sha256File(filePath) {
    const data = await fs.readFile(filePath);
    return createHash('sha256').update(data).digest('hex');
}

async function nextVersionFile(dir, prefix, ext) {
    await fs.mkdir(dir, { recursive: true });
    let version = 1;
    while (true) {
        const candidate = path.join(dir, `${prefix}-v${version}${ext}`);
        try {
            await fs.lstat(candidate);
            version += 1;
        } catch (error) {
            if (error.code === 'ENOENT') return { version, filePath: candidate };
            throw error;
        }
    }
}

async function defaultSliceAudio({ sourceAudio, start, duration, outPath, signal }) {
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    const args = [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-ss', String(Math.max(0, start)),
        '-t', String(Math.max(0.5, duration)),
        '-i', sourceAudio,
        '-c:a', 'pcm_s16le',
        outPath,
    ];
    await execFileAsync('ffmpeg', args, { signal });
    return outPath;
}

function buildKeyframePrompt(shot, { hasAnchors, hasLook, hasRefFrame }) {
    if (shot.prompt) return shot.prompt;
    const parts = [];
    if (hasAnchors && hasRefFrame) {
        parts.push('Subject replacement film still. Replace ONLY the person identity, face, and hair with the EXACT character shown in the first anchor reference images (preserve identical facial features, hairstyle, hair color accents, and accessories; do NOT copy the face from the final scene reference frame).');
        if (hasLook) parts.push('Match the outfit details from the LOOK reference image and the scene reference frame.');
        parts.push('Strictly preserve the exact camera framing, background, lighting direction, pose, props, and composition from the final reference frame.');
        parts.push('COMPLETELY REMOVE all overlaid text, subtitles, HUD graphics, borders, badges, ticker bars, CRT scanlines, and grain from the scene reference frame.');
    } else if (hasAnchors) {
        parts.push('Keep the EXACT character from the anchor reference images (identical facial features, hairstyle, and signature accessories).');
    } else if (hasRefFrame) {
        parts.push('Recreate the exact scene, camera framing, lighting, and atmosphere from the reference frame, completely removing all overlaid text, HUD graphics, borders, and CRT scanlines.');
    }
    if (shot.desc) parts.push(`Shot description: ${shot.desc}.`);
    parts.push('Output a clean, sharp, photorealistic 16:9 widescreen film still with zero text, zero watermark, and zero HUD.');
    return parts.join(' ');
}

function buildVideoPrompt(shot, isR2V) {
    if (shot.videoPrompt) return shot.videoPrompt;
    const parts = [
        'Cinematic 24fps film shot, keep the exact character identity, face, hairstyle, accessories, lighting, and background consistent with the reference images throughout the entire clip.',
    ];
    if (isR2V) parts.push('Natural lip movement singing/speaking directly to camera matching the reference audio.');
    else parts.push('Smooth natural cinematic motion matching the shot composition.');
    if (shot.desc) parts.push(`Scene action: ${shot.desc}.`);
    parts.push('No text, no subtitles, no HUD, no watermark.');
    return parts.join(' ');
}

/**
 * Patch a ComfyUI MiniMax H3 workflow JSON in-memory for either multiframe or r2v+audio.
 * Keeps anchors strictly in ref_images (never placing studio anchors on timeline guides).
 */
export function patchComfyVideoWorkflow(template, {
    isR2V,
    keyframeRemote,
    anchorRemotes = [],
    audioRemote = null,
    prompt,
    frames,
    mode = 'turbo',
    seed = 21043609,
    filenamePrefix = 'remake-shot',
}) {
    const graph = structuredClone(template);
    const entries = Object.entries(graph);
    const findByClass = (name) => entries.filter(([, node]) => node?.class_type === name);

    const h3Nodes = findByClass('MiniMaxH3ReferenceToVideo');
    if (!h3Nodes.length) throw appError('WORKFLOW_INVALID', '工作流缺少 MiniMaxH3ReferenceToVideo 节点。');
    const [h3Id, h3Node] = h3Nodes[0];
    h3Node.inputs.prompt = prompt;
    h3Node.inputs.length = frames;

    // Assign reference image LoadImage nodes
    const refs = [keyframeRemote, ...anchorRemotes.filter((name) => name && name !== keyframeRemote)];
    const loadImageNodes = findByClass('LoadImage');

    if (isR2V) {
        const refSlots = ['ref_images.ref_image_0', 'ref_images.ref_image_1', 'ref_images.ref_image_2'];
        refSlots.forEach((slot, idx) => {
            const link = h3Node.inputs[slot];
            const nodeId = Array.isArray(link) ? String(link[0]) : null;
            if (nodeId && graph[nodeId]?.class_type === 'LoadImage') {
                graph[nodeId].inputs.image = refs[Math.min(idx, refs.length - 1)] || keyframeRemote;
            }
        });
        if (audioRemote) {
            const audioNodes = findByClass('LoadAudio');
            if (!audioNodes.length) throw appError('WORKFLOW_INVALID', 'R2V 工作流缺少 LoadAudio 节点。');
            audioNodes[0][1].inputs.audio = audioRemote;
        }
    } else {
        // Multiframe: ref_images hold identity anchors + keyframe; only frame_idx=0 guide holds keyframe.
        const guides = findByClass('MiniMaxH3AddGuide');
        const guideIds = new Set(guides.map(([id]) => id));
        const guideImageIds = new Set(guides.map(([, node]) => (Array.isArray(node.inputs?.image) ? String(node.inputs.image[0]) : null)).filter(Boolean));
        const ref0Link = h3Node.inputs['ref_images.ref_image_0'];
        const ref0Id = Array.isArray(ref0Link) ? String(ref0Link[0]) : null;
        if (ref0Id && graph[ref0Id]?.class_type === 'LoadImage') {
            graph[ref0Id].inputs.image = anchorRemotes[0] || keyframeRemote;
        }
        // Attach additional identity refs if unused LoadImage nodes exist or add dedicated LoadImage nodes.
        const unusedImgNodes = loadImageNodes.filter(([id]) => id !== ref0Id && !guideImageIds.has(id));
        const extraRefs = [keyframeRemote, anchorRemotes[1]].filter(Boolean);
        extraRefs.forEach((remoteName, idx) => {
            const slot = `ref_images.ref_image_${idx + 1}`;
            if (unusedImgNodes[idx]) {
                unusedImgNodes[idx][1].inputs.image = remoteName;
                h3Node.inputs[slot] = [unusedImgNodes[idx][0], 0];
            } else {
                const newId = `ref_extra_${idx + 1}`;
                graph[newId] = { class_type: 'LoadImage', inputs: { image: remoteName } };
                h3Node.inputs[slot] = [newId, 0];
            }
        });

        // Keep only frame_idx=0 guide; remove extra guides (e.g. 45/89) to avoid flashing mismatched frames.
        const primaryGuide = guides.find(([, node]) => node.inputs?.frame_idx === 0) || guides[0];
        if (primaryGuide) {
            const [keepId, keepNode] = primaryGuide;
            keepNode.inputs.positive = [h3Id, 0];
            keepNode.inputs.latent = [h3Id, 1];
            keepNode.inputs.frame_idx = 0;
            const imgLink = keepNode.inputs.image;
            const imgId = Array.isArray(imgLink) ? String(imgLink[0]) : null;
            if (imgId && graph[imgId]?.class_type === 'LoadImage') {
                graph[imgId].inputs.image = keyframeRemote;
            }
            const removedGuides = new Set([...guideIds].filter((id) => id !== keepId));
            for (const removedId of removedGuides) {
                const remImgLink = graph[removedId]?.inputs?.image;
                const remImgId = Array.isArray(remImgLink) ? String(remImgLink[0]) : null;
                delete graph[removedId];
                if (remImgId && remImgId !== imgId && remImgId !== ref0Id) delete graph[remImgId];
            }
            // Rewire any downstream node referencing a removed guide to keepId.
            for (const [, node] of Object.entries(graph)) {
                if (!node?.inputs) continue;
                for (const [k, v] of Object.entries(node.inputs)) {
                    if (Array.isArray(v) && removedGuides.has(String(v[0]))) {
                        node.inputs[k] = [keepId, v[1]];
                    }
                }
            }
        }
    }

    // Steps and turbo LoRA toggle
    const schedulers = findByClass('BasicScheduler');
    const guiders = findByClass('BasicGuider');
    const unets = findByClass('UNETLoader');
    const loras = findByClass('LoraLoaderModelOnly');
    if (mode === 'full') {
        for (const [, node] of schedulers) node.inputs.steps = 20;
        if (unets.length) {
            const unetId = unets[0][0];
            for (const [, node] of guiders) node.inputs.model = [unetId, 0];
        }
        for (const [loraId] of loras) delete graph[loraId];
    } else {
        for (const [, node] of schedulers) node.inputs.steps = 4;
    }

    for (const [, node] of findByClass('RandomNoise')) node.inputs.noise_seed = seed;
    for (const [, node] of findByClass('SaveVideo')) {
        node.inputs.filename_prefix = filenamePrefix;
        if (!node.inputs.format) node.inputs.format = 'auto';
        if (!node.inputs['format.codec']) node.inputs['format.codec'] = 'auto';
    }
    return graph;
}

function summarizeJob(job) {
    return {
        id: job.id,
        slug: job.slug,
        shotId: job.shotId,
        kind: job.kind,
        mode: job.mode || null,
        status: job.status,
        createdAt: job.createdAt,
        startedAt: job.startedAt || null,
        finishedAt: job.finishedAt || null,
        taskId: job.taskId || null,
        requestId: job.requestId || null,
        ledgerId: job.ledgerId || null,
        gpuSeconds: job.gpuSeconds ?? null,
        error: job.error || null,
    };
}

/**
 * Independent dual-channel background media pipeline:
 *  - Image channel: concurrent pool (default 3, 1..6) for double-reference keyframes
 *  - Video channel: strict single-concurrency FIFO GPU queue for ComfyUI Hub
 * Runs independently of LLM agent runs and supports out-of-order enqueue & breakpoint resume.
 */
export function createStoryboardQueue({ root, deps = {} } = {}) {
    const workspace = path.resolve(root);
    const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS;
    const sleep = deps.sleep || ((ms, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(appError('ABORTED', '已取消。')); return; }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(appError('ABORTED', '已取消。')); }, { once: true });
    }));

    let imageConcurrency = Math.min(MAX_IMAGE_CONCURRENCY, Math.max(1, Number(deps.imageConcurrency) || DEFAULT_IMAGE_CONCURRENCY));
    const imageQueue = [];
    const imageRunning = new Map();
    const videoQueue = [];
    const videoRunning = new Map();
    const recentJobs = [];
    let closed = false;

    function recordRecent(job) {
        recentJobs.unshift(summarizeJob(job));
        if (recentJobs.length > MAX_RECENT_JOBS) recentJobs.length = MAX_RECENT_JOBS;
    }

    function snapshot(slug) {
        const match = (item) => !slug || item.slug === slug;
        return {
            imageConcurrency,
            imageRunning: [...imageRunning.values()].filter(match).map(summarizeJob),
            imageQueued: imageQueue.filter(match).map(summarizeJob),
            videoRunning: [...videoRunning.values()].filter(match).map(summarizeJob),
            videoQueued: videoQueue.filter(match).map(summarizeJob),
            recent: recentJobs.filter(match).slice(0, 20),
        };
    }

    async function runKeyframeJob(job) {
        const { slug, shotId, signal } = job;
        const board = await readStoryboard(workspace, slug);
        if (!board?.available) throw appError('NOT_FOUND', `制作 ${slug} 缺少分镜表 shots.json。`);
        const shot = board.shots.find((item) => item.id === shotId);
        if (!shot) throw appError('NOT_FOUND', `找不到镜头: ${shotId}`);

        const config = resolveConfig({ workspace });
        const frozenAnchors = board.anchors.filter((a) => a.frozen && a.localPath);
        const usableAnchors = (frozenAnchors.length ? frozenAnchors : board.anchors.filter((a) => a.localPath)).slice(0, 3);
        const lookEntry = shot.look ? board.looks.find((l) => l.key === shot.look && l.localPath) : null;
        const refImages = [
            ...usableAnchors.map((a) => a.localPath),
            ...(lookEntry?.localPath ? [lookEntry.localPath] : []),
            ...(shot.referenceFramePath ? [shot.referenceFramePath] : []),
        ];
        const intent = buildKeyframePrompt(shot, {
            hasAnchors: usableAnchors.length > 0,
            hasLook: Boolean(lookEntry?.localPath),
            hasRefFrame: Boolean(shot.referenceFramePath),
        });

        const shotWorkDir = path.join(workspace, 'productions', slug, 'work', 'shots', shotId);
        const { version, filePath: outPath } = await nextVersionFile(shotWorkDir, 'kf', '.png');
        const outRel = path.relative(workspace, outPath).split(path.sep).join('/');

        const generate = deps.generateImage || ((cfg, flags, callDeps) => mediaImage(cfg, flags, callDeps));
        const generated = await generate(config, {
            intent,
            image: refImages.length ? refImages : undefined,
            size: job.size || '1536x1024',
            imageQuality: job.imageQuality || 'high',
            out: outRel,
        }, { signal, fetchImpl: deps.fetchImpl });

        signal?.throwIfAborted();
        const landFn = deps.land || land;
        const providerName = generated?.provider || (refImages.length ? 'openai-image.edit' : 'openai-image.generate');
        const desiredId = `kf-${shotId}-v${version}`;
        const landed = landFn({
            workspace,
            slug,
            kind: 'image',
            from: generated?.path || outPath,
            intent: `${shotId} 双参考首帧关键帧 (v${version})`,
            provider: providerName,
            id: desiredId,
        });
        job.ledgerId = landed.id;

        await updatePipelineState(workspace, slug, (state) => {
            const entry = (state.shots[shotId] && typeof state.shots[shotId] === 'object') ? state.shots[shotId] : {};
            delete entry.keyframeV2;
            entry.approved = false;
            entry.keyframe = {
                status: 'landed',
                localPath: landed.path,
                workPath: outRel,
                ledgerId: landed.id,
                provider: providerName,
                referencesUsed: refImages,
                generatedAt: new Date().toISOString(),
            };
            state.shots[shotId] = entry;
        });
    }

    async function ensureHubUpload(hub, workspaceRoot, slug, cacheKey, localRelOrAbs, signal) {
        const abs = path.isAbsolute(localRelOrAbs) ? localRelOrAbs : path.resolve(workspaceRoot, localRelOrAbs);
        const digest = await sha256File(abs);
        let cached = null;
        await updatePipelineState(workspaceRoot, slug, (state) => {
            const uploads = state.hubUploads || {};
            const hit = uploads[cacheKey];
            if (hit && hit.sha256 === digest && hit.remoteFilename) cached = hit;
        });
        if (cached) return cached;

        const uploaded = await hub.uploadAsset(abs, { callSignal: signal });
        const transferred = await hub.callTool('upload_file', { asset_ids: [uploaded.id] }, { callSignal: signal });
        const first = Array.isArray(transferred?.files) ? transferred.files[0]
            : Array.isArray(transferred?.uploaded) ? transferred.uploaded[0]
                : transferred;
        const remoteFilename = first?.remote_name || first?.name || first?.filename || path.basename(abs);
        const record = {
            localPath: path.relative(workspaceRoot, abs).split(path.sep).join('/'),
            hubAssetId: uploaded.id,
            sha256: digest,
            remoteFilename,
            status: 'comfy_input',
            uploadedAt: new Date().toISOString(),
        };
        await updatePipelineState(workspaceRoot, slug, (state) => {
            if (!state.hubUploads || typeof state.hubUploads !== 'object') state.hubUploads = {};
            state.hubUploads[cacheKey] = record;
        });
        return record;
    }

    async function findSourceAudioPath(slug) {
        const direct = path.join(workspace, 'productions', slug, 'assets', 'audio', 'source-audio.wav');
        try {
            const st = await fs.lstat(direct);
            if (st.isFile() && !st.isSymbolicLink()) return direct;
        } catch { /* fallback to ledger */ }
        try {
            const ledger = JSON.parse(await fs.readFile(path.join(workspace, 'productions', slug, 'assets', 'ledger.json'), 'utf8'));
            const audio = (ledger.items || []).find((item) => item?.kind === 'audio' && item?.path);
            if (audio) return path.resolve(workspace, audio.path);
        } catch { /* none */ }
        return null;
    }

    async function runVideoJob(job) {
        const { slug, shotId, mode, force, signal } = job;
        const board = await readStoryboard(workspace, slug);
        if (!board?.available) throw appError('NOT_FOUND', `制作 ${slug} 缺少分镜表 shots.json。`);
        const shot = board.shots.find((item) => item.id === shotId);
        if (!shot) throw appError('NOT_FOUND', `找不到镜头: ${shotId}`);
        if (!shot.keyframe?.localPath) {
            throw appError('KEYFRAME_REQUIRED', `镜头 ${shotId} 还没有首帧关键帧，请先生成关键帧。`);
        }

        const existingVideo = shot.video;
        if (existingVideo?.status === 'submitted_uncertain' && !force) {
            throw appError('HUB_UNCERTAIN', `镜头 ${shotId} 上次提交状态未知（uncertain），请核对远端队列后再强制重提。`);
        }

        const config = resolveConfig({ workspace });
        const hubSettings = config.media.video.settings;
        const hubFactory = deps.createHubClient || ((settings, opts) => createHubClient(settings, {
            ...opts,
            fetchImpl: httpFetch(mediaProxy(config, 'video'), deps.fetchImpl),
        }));
        const hub = hubFactory(hubSettings, { signal });
        const startedAtMs = Date.now();

        try {
            let taskId = null;
            let requestId = null;
            let isResumed = false;

            if (existingVideo?.status === 'submitted' && existingVideo.taskId && !force) {
                taskId = existingVideo.taskId;
                requestId = existingVideo.requestId || `${slug}-${shotId}-${mode}-resume`;
                isResumed = true;
                job.taskId = taskId;
                job.requestId = requestId;
            } else {
                const isR2V = shot.cls.toUpperCase().startsWith('R2V');
                const wfKey = isR2V ? 'h3_r2v_audio' : 'h3_multiframe';
                const wfRel = board.workflows?.[wfKey]?.localPath || `productions/${slug}/work/comfy/${wfKey}.json`;
                const wfAbs = path.resolve(workspace, wfRel);
                let template;
                try {
                    template = JSON.parse(await fs.readFile(wfAbs, 'utf8'));
                } catch {
                    throw appError('WORKFLOW_MISSING', `找不到工作流模板: ${wfRel}`);
                }

                const anchors = board.anchors.filter((a) => a.localPath).slice(0, 2);
                const anchorUploads = [];
                for (const anchor of anchors) {
                    const up = await ensureHubUpload(hub, workspace, slug, `anchor-${anchor.key}`, anchor.localPath, signal);
                    anchorUploads.push(up.remoteFilename);
                }
                const kfUpload = await ensureHubUpload(hub, workspace, slug, `kf-${shotId}`, shot.keyframe.localPath, signal);

                let audioRemote = null;
                if (isR2V) {
                    const srcAudio = await findSourceAudioPath(slug);
                    if (!srcAudio) throw appError('AUDIO_MISSING', `镜头 ${shotId} 为 R2V，但项目缺少已落地的原片音轨 WAV。`);
                    const sliceDir = path.join(workspace, 'productions', slug, 'work', 'shots', shotId);
                    const audioOut = path.join(sliceDir, 'audio.wav');
                    const sliceFn = deps.sliceAudio || defaultSliceAudio;
                    await sliceFn({ sourceAudio: srcAudio, start: shot.start, duration: shot.duration + 0.25, outPath: audioOut, signal });
                    const audUpload = await ensureHubUpload(hub, workspace, slug, `audio-${shotId}`, audioOut, signal);
                    audioRemote = audUpload.remoteFilename;
                }

                const shotDir = path.join(workspace, 'productions', slug, 'work', 'shots', shotId);
                const { version, filePath: wfOutPath } = await nextVersionFile(shotDir, `wf-${mode}`, '.json');
                const frames = Math.max(48, Math.min(360, Math.round((shot.duration + 0.5) * 24)));
                const patched = patchComfyVideoWorkflow(template, {
                    isR2V,
                    keyframeRemote: kfUpload.remoteFilename,
                    anchorRemotes: anchorUploads,
                    audioRemote,
                    prompt: buildVideoPrompt(shot, isR2V),
                    frames,
                    mode,
                    seed: 21043609 + shot.index * 17 + version,
                    filenamePrefix: `${slug}-${shotId}-${mode}-v${version}`,
                });
                await fs.writeFile(wfOutPath, `${JSON.stringify(patched, null, 2)}\n`, 'utf8');
                const wfUploaded = await hub.uploadAsset(wfOutPath, { callSignal: signal });
                await hub.callTool('validate_workflow', { workflow_id: wfUploaded.id }, { callSignal: signal });

                requestId = `${slug}-${shotId}-${mode}-v${version}`;
                job.requestId = requestId;
                const submitted = await hub.callTool('run_workflow', { workflow_id: wfUploaded.id, request_id: requestId }, { callSignal: signal });
                const task = submitted?.task || submitted;
                taskId = task?.id || task?.task_id;
                if (!taskId) throw appError('HUB_RESPONSE_INVALID', 'Hub 未返回有效的 task_id。');
                job.taskId = taskId;

                if (task.status === 'uncertain') {
                    await updatePipelineState(workspace, slug, (state) => {
                        const entry = (state.shots[shotId] && typeof state.shots[shotId] === 'object') ? state.shots[shotId] : {};
                        entry.video = {
                            status: 'submitted_uncertain',
                            mode,
                            requestId,
                            taskId,
                            workflowId: wfUploaded.id,
                            submittedAt: new Date().toISOString(),
                            error: task.error || 'Hub 返回 uncertain，请核对远端队列。',
                        };
                        state.shots[shotId] = entry;
                        state.blockers.push({
                            at: new Date().toISOString(),
                            item: shotId,
                            taskId,
                            requestId,
                            reason: task.error || 'run_workflow 返回 uncertain。',
                        });
                    });
                    throw appError('HUB_UNCERTAIN', task.error || `镜头 ${shotId} 提交返回 uncertain，已停止并记录断点。`);
                }

                await updatePipelineState(workspace, slug, (state) => {
                    const entry = (state.shots[shotId] && typeof state.shots[shotId] === 'object') ? state.shots[shotId] : {};
                    entry.video = {
                        status: 'submitted',
                        mode,
                        requestId,
                        taskId,
                        promptId: task.prompt_id || null,
                        workflowId: wfUploaded.id,
                        submittedAt: new Date().toISOString(),
                    };
                    state.shots[shotId] = entry;
                });
            }

            // Poll remote job until completion or abort (on abort, taskId stays persisted as 'submitted').
            let remoteStatus = 'running';
            let pollCount = 0;
            const maxPolls = deps.maxPolls ?? 240;
            while (pollCount < maxPolls) {
                signal?.throwIfAborted();
                const polled = await hub.callTool('job', { task_id: taskId, action: 'status' }, { callSignal: signal });
                const task = polled?.task || polled;
                remoteStatus = task?.status || 'unknown';
                if (remoteStatus === 'completed') break;
                if (remoteStatus === 'failed' || remoteStatus === 'cancelled') {
                    throw appError('HUB_JOB_FAILED', task?.error || `远端视频任务失败（${remoteStatus}）。`);
                }
                if (remoteStatus === 'uncertain') {
                    await updatePipelineState(workspace, slug, (state) => {
                        if (state.shots[shotId]?.video) {
                            state.shots[shotId].video.status = 'submitted_uncertain';
                            state.shots[shotId].video.error = task?.error || '远端任务状态未知。';
                        }
                    });
                    throw appError('HUB_UNCERTAIN', task?.error || '远端任务状态变为 uncertain。');
                }
                pollCount += 1;
                await sleep(pollIntervalMs, signal);
            }
            if (remoteStatus !== 'completed') {
                throw appError('HUB_JOB_TIMEOUT', `镜头 ${shotId} 远端任务轮询超时，taskId=${taskId} 已保留。`);
            }

            const fetched = await hub.callTool('fetch_outputs', { task_id: taskId }, { callSignal: signal });
            const assets = Array.isArray(fetched?.assets) ? fetched.assets : [];
            const videoAsset = assets.find((item) => /\.(mp4|mov|webm)$/i.test(item?.name || item?.filename || '')) || assets[0];
            if (!videoAsset?.id) throw appError('HUB_OUTPUT_MISSING', `远端任务 ${taskId} 未返回视频输出。`);

            const shotDir = path.join(workspace, 'productions', slug, 'work', 'shots', shotId);
            const { version, filePath: videoOut } = await nextVersionFile(shotDir, `vid-${mode}`, '.mp4');
            await hub.downloadAsset(videoAsset.id, videoOut, videoAsset.sha256, { callSignal: signal });

            const landFn = deps.land || land;
            const landed = landFn({
                workspace,
                slug,
                kind: 'video',
                from: videoOut,
                intent: `${shotId} ComfyUI 出片 (${mode}, v${version})`,
                provider: 'comfy.run_workflow',
                id: `vid-${shotId}-${mode}-v${version}`,
            });
            const gpuSeconds = Math.round((Date.now() - startedAtMs) / 1000);
            job.ledgerId = landed.id;
            job.gpuSeconds = isResumed ? null : gpuSeconds;

            await updatePipelineState(workspace, slug, (state) => {
                const entry = (state.shots[shotId] && typeof state.shots[shotId] === 'object') ? state.shots[shotId] : {};
                entry.approved = false;
                entry.video = {
                    ...(entry.video || {}),
                    status: 'landed',
                    mode,
                    requestId,
                    taskId,
                    hubAssetId: videoAsset.id,
                    outputSha256: videoAsset.sha256 || null,
                    localPath: path.relative(workspace, videoOut).split(path.sep).join('/'),
                    landedPath: landed.path,
                    ledgerId: landed.id,
                    gpuSeconds: isResumed ? null : gpuSeconds,
                    completedAt: new Date().toISOString(),
                    error: null,
                };
                state.shots[shotId] = entry;
            });
        } finally {
            await hub.close().catch(() => {});
        }
    }

    function pumpImagePool() {
        if (closed) return;
        while (imageRunning.size < imageConcurrency && imageQueue.length > 0) {
            const job = imageQueue.shift();
            if (job.status === 'cancelled') continue;
            job.status = 'running';
            job.startedAt = new Date().toISOString();
            const controller = new AbortController();
            job.controller = controller;
            job.signal = controller.signal;
            imageRunning.set(job.id, job);

            runKeyframeJob(job).then(
                () => {
                    job.status = 'completed';
                },
                async (error) => {
                    const aborted = controller.signal.aborted || error?.code === 'ABORTED';
                    job.status = aborted ? 'cancelled' : 'failed';
                    job.error = aborted ? '已取消' : (error?.message || '关键帧生成失败');
                    if (!aborted) {
                        await updatePipelineState(workspace, job.slug, (state) => {
                            const entry = (state.shots[job.shotId] && typeof state.shots[job.shotId] === 'object') ? state.shots[job.shotId] : {};
                            entry.keyframe = { ...(entry.keyframe || {}), status: entry.keyframe?.localPath ? entry.keyframe.status : 'failed', error: job.error };
                            state.shots[job.shotId] = entry;
                        }).catch(() => {});
                    }
                },
            ).finally(() => {
                job.finishedAt = new Date().toISOString();
                imageRunning.delete(job.id);
                recordRecent(job);
                pumpImagePool();
            });
        }
    }

    function pumpVideoQueue() {
        if (closed || videoRunning.size >= 1 || videoQueue.length === 0) return;
        const job = videoQueue.shift();
        if (job.status === 'cancelled') {
            pumpVideoQueue();
            return;
        }
        job.status = 'running';
        job.startedAt = new Date().toISOString();
        const controller = new AbortController();
        job.controller = controller;
        job.signal = controller.signal;
        videoRunning.set(job.id, job);

        runVideoJob(job).then(
            () => {
                job.status = 'completed';
            },
            async (error) => {
                const aborted = controller.signal.aborted || error?.code === 'ABORTED';
                job.status = aborted ? 'cancelled' : 'failed';
                job.error = aborted ? '已取消' : (error?.message || '视频生成失败');
                if (!aborted && error?.code !== 'HUB_UNCERTAIN') {
                    await updatePipelineState(workspace, job.slug, (state) => {
                        const entry = (state.shots[job.shotId] && typeof state.shots[job.shotId] === 'object') ? state.shots[job.shotId] : {};
                        const prev = entry.video || {};
                        entry.video = {
                            ...prev,
                            status: prev.status === 'submitted' ? 'submitted' : (prev.landedPath ? prev.status : 'failed'),
                            error: job.error,
                        };
                        state.shots[job.shotId] = entry;
                    }).catch(() => {});
                }
            },
        ).finally(() => {
            job.finishedAt = new Date().toISOString();
            videoRunning.delete(job.id);
            recordRecent(job);
            pumpVideoQueue();
        });
    }

    async function enqueue(slug, { kind, shotIds, mode = 'turbo', force = false, concurrency, size, imageQuality } = {}) {
        if (!['keyframe', 'video'].includes(kind)) throw appError('INVALID_INPUT', '任务类型只能是 keyframe 或 video。');
        if (!Array.isArray(shotIds) || !shotIds.length) throw appError('INVALID_INPUT', '请至少选择一个镜头。');
        if (kind === 'video' && !['turbo', 'full'].includes(mode)) throw appError('INVALID_INPUT', '出片模式只能是 turbo 或 full。');
        if (concurrency !== undefined) {
            const parsed = Number(concurrency);
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_IMAGE_CONCURRENCY) {
                throw appError('INVALID_INPUT', `并发数须为 1–${MAX_IMAGE_CONCURRENCY} 的整数。`);
            }
            if (kind === 'keyframe') imageConcurrency = parsed;
        }

        const board = await readStoryboard(workspace, slug, { queueSnapshot: snapshot(slug) });
        if (!board) throw appError('NOT_FOUND', `制作不存在: ${slug}`);
        if (!board.available) throw appError('INVALID_INPUT', '这个项目还没有分镜表 shots.json。');

        const shotMap = new Map(board.shots.map((item) => [item.id, item]));
        const uniqueIds = [...new Set(shotIds.map(String))];
        const queued = [];
        const skipped = [];

        const isActive = (shotId) => {
            if (kind === 'keyframe') {
                return [...imageRunning.values(), ...imageQueue].some((j) => j.slug === slug && j.shotId === shotId);
            }
            return [...videoRunning.values(), ...videoQueue].some((j) => j.slug === slug && j.shotId === shotId);
        };

        for (const shotId of uniqueIds) {
            if (!SHOT_ID_RE.test(shotId) || !shotMap.has(shotId)) {
                skipped.push({ shotId, reason: '镜头不存在' });
                continue;
            }
            const shot = shotMap.get(shotId);
            if (shot.category === 'gfx') {
                skipped.push({ shotId, reason: '纯代码 GFX 镜不需要生成素材' });
                continue;
            }
            if (isActive(shotId)) {
                skipped.push({ shotId, reason: '已在队列或运行中' });
                continue;
            }
            if (kind === 'keyframe' && shot.keyframe && !force) {
                skipped.push({ shotId, reason: '已有关键帧（断点跳过）' });
                continue;
            }
            if (kind === 'video') {
                if (!shot.keyframe) {
                    skipped.push({ shotId, reason: '缺少首帧关键帧' });
                    continue;
                }
                if (shot.video?.status === 'landed' && !force) {
                    skipped.push({ shotId, reason: '已出片（断点跳过）' });
                    continue;
                }
                if (shot.video?.status === 'submitted_uncertain' && !force) {
                    skipped.push({ shotId, reason: '上次提交为 uncertain，需核对后勾选强制重跑' });
                    continue;
                }
            }
            const job = {
                id: `j_${Date.now()}_${randomBytes(3).toString('hex')}`,
                slug,
                shotId,
                kind,
                mode: kind === 'video' ? mode : null,
                force: Boolean(force),
                size,
                imageQuality,
                status: 'queued',
                createdAt: new Date().toISOString(),
            };
            if (kind === 'keyframe') imageQueue.push(job);
            else videoQueue.push(job);
            queued.push(summarizeJob(job));
        }

        if (kind === 'keyframe') pumpImagePool();
        else pumpVideoQueue();

        return { queued, skipped, queue: snapshot(slug) };
    }

    function cancelJob(slug, jobId) {
        for (const list of [imageQueue, videoQueue]) {
            const idx = list.findIndex((item) => item.slug === slug && item.id === jobId);
            if (idx >= 0) {
                const [removed] = list.splice(idx, 1);
                removed.status = 'cancelled';
                removed.finishedAt = new Date().toISOString();
                recordRecent(removed);
                return { cancelled: true, id: jobId };
            }
        }
        for (const running of [imageRunning, videoRunning]) {
            const job = running.get(jobId);
            if (job && job.slug === slug) {
                job.controller?.abort();
                return { cancelled: true, id: jobId };
            }
        }
        throw appError('NOT_FOUND', `找不到进行中或排队中的任务: ${jobId}`);
    }

    function cancelAll(slug, kind) {
        let count = 0;
        const cancelList = (list) => {
            for (let i = list.length - 1; i >= 0; i -= 1) {
                if (list[i].slug === slug) {
                    const [removed] = list.splice(i, 1);
                    removed.status = 'cancelled';
                    removed.finishedAt = new Date().toISOString();
                    recordRecent(removed);
                    count += 1;
                }
            }
        };
        const abortMap = (map) => {
            for (const job of map.values()) {
                if (job.slug === slug) {
                    job.controller?.abort();
                    count += 1;
                }
            }
        };
        if (!kind || kind === 'keyframe') {
            cancelList(imageQueue);
            abortMap(imageRunning);
        }
        if (!kind || kind === 'video') {
            cancelList(videoQueue);
            abortMap(videoRunning);
        }
        return { cancelled: count, queue: snapshot(slug) };
    }

    async function idle() {
        while (imageQueue.length || imageRunning.size || videoQueue.length || videoRunning.size) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }

    async function close() {
        closed = true;
        for (const list of [imageQueue, videoQueue]) {
            while (list.length) {
                const job = list.pop();
                job.status = 'cancelled';
            }
        }
        for (const map of [imageRunning, videoRunning]) {
            for (const job of map.values()) job.controller?.abort();
        }
    }

    return { enqueue, snapshot, cancelJob, cancelAll, idle, close };
}
