import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHubClient } from '../src/media/mcp-hub.js';
import { readStoryboard, updatePipelineState } from '../src/storyboard.js';
import { createStoryboardQueue, patchComfyVideoWorkflow } from '../src/storyboard-queue.js';

const SAMPLE_MF_WORKFLOW = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'h3.safetensors' } },
    '5': { class_type: 'LoadImage', inputs: { image: 'placeholder-ref.png' } },
    '6': { class_type: 'LoadImage', inputs: { image: 'placeholder-g0.png' } },
    '7': { class_type: 'LoadImage', inputs: { image: 'placeholder-g45.png' } },
    '9': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: 'turbo.safetensors', strength_model: 1.0 } },
    '10': { class_type: 'MiniMaxH3ReferenceToVideo', inputs: { prompt: 'PROMPT', length: 90, 'ref_images.ref_image_0': ['5', 0] } },
    '11': { class_type: 'MiniMaxH3AddGuide', inputs: { positive: ['10', 0], latent: ['10', 1], image: ['6', 0], frame_idx: 0 } },
    '12': { class_type: 'MiniMaxH3AddGuide', inputs: { positive: ['11', 0], latent: ['11', 1], image: ['7', 0], frame_idx: 45 } },
    '13': { class_type: 'BasicScheduler', inputs: { model: ['1', 0], steps: 4 } },
    '14': { class_type: 'BasicGuider', inputs: { model: ['9', 0], conditioning: ['12', 0] } },
    '15': { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['14', 0], latent_image: ['12', 1] } },
    '16': { class_type: 'RandomNoise', inputs: { noise_seed: 1 } },
    '17': { class_type: 'SaveVideo', inputs: { filename_prefix: 'old' } },
};

const SAMPLE_R2V_WORKFLOW = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'h3.safetensors' } },
    '5': { class_type: 'LoadImage', inputs: { image: 'a.png' } },
    '6': { class_type: 'LoadImage', inputs: { image: 'b.png' } },
    '7': { class_type: 'LoadImage', inputs: { image: 'c.png' } },
    '8': { class_type: 'LoadAudio', inputs: { audio: 'a.wav' } },
    '9': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: 'turbo.safetensors', strength_model: 1.0 } },
    '10': {
        class_type: 'MiniMaxH3ReferenceToVideo',
        inputs: {
            prompt: 'PROMPT',
            length: 90,
            'ref_images.ref_image_0': ['5', 0],
            'ref_images.ref_image_1': ['6', 0],
            'ref_images.ref_image_2': ['7', 0],
            'ref_audios.ref_audio_0': ['8', 0],
        },
    },
    '13': { class_type: 'BasicScheduler', inputs: { model: ['1', 0], steps: 4 } },
    '14': { class_type: 'BasicGuider', inputs: { model: ['9', 0], conditioning: ['10', 0] } },
    '16': { class_type: 'RandomNoise', inputs: { noise_seed: 1 } },
    '17': { class_type: 'SaveVideo', inputs: { filename_prefix: 'old' } },
};

async function setupWorkspace(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-sbq-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (rel, content) => {
        const file = path.join(root, rel);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : `${JSON.stringify(content, null, 2)}\n`);
    };
    await write('catalog.json', {
        references: [{ id: 'ref-1', dir: 'references/ref-1' }],
        productions: [{ slug: 'film-demo', dir: 'productions/film-demo', status: 'commissioned', referenceIds: ['ref-1'] }],
    });
    await write('references/ref-1/look/index.json', {
        frames: [
            { file: 'frames/001.jpg', time: 0.1 },
            { file: 'frames/002.jpg', time: 3.1 },
            { file: 'frames/003.jpg', time: 6.1 },
            { file: 'frames/004.jpg', time: 9.1 },
            { file: 'frames/005.jpg', time: 12.1 },
        ],
    });
    for (let i = 1; i <= 5; i += 1) await write(`references/ref-1/look/frames/00${i}.jpg`, `ref-${i}`);
    await write('productions/film-demo/shots.json', [
        { id: 'c001', start: 0, end: 3, desc: 'shot 1', cls: 'MF', text: '' },
        { id: 'c002', start: 3, end: 6, desc: 'shot 2', cls: 'R2V', text: 'sing' },
        { id: 'c003', start: 6, end: 9, desc: 'shot 3', cls: 'CN', text: '' },
        { id: 'c004', start: 9, end: 12, desc: 'shot 4', cls: 'ST', text: '' },
        { id: 'c005', start: 12, end: 15, desc: 'shot 5', cls: 'MF', text: '' },
    ]);
    await write('productions/film-demo/assets/image/anchor-front.png', 'anchor-front');
    await write('productions/film-demo/assets/audio/source-audio.wav', 'RIFF0000WAVE');
    await write('productions/film-demo/work/comfy/h3_multiframe.json', SAMPLE_MF_WORKFLOW);
    await write('productions/film-demo/work/comfy/h3_r2v_audio.json', SAMPLE_R2V_WORKFLOW);
    await write('productions/film-demo/pipeline-state.json', {
        schema: 'video-remake-pipeline@1',
        production: 'film-demo',
        anchors: {
            front: { status: 'frozen', localPath: 'productions/film-demo/assets/image/anchor-front.png', ledgerId: 'anchor-front' },
        },
        workflows: {
            h3_multiframe: { status: 'validated', localPath: 'productions/film-demo/work/comfy/h3_multiframe.json' },
            h3_r2v_audio: { status: 'validated', localPath: 'productions/film-demo/work/comfy/h3_r2v_audio.json' },
        },
        shots: {},
    });
    return { root, write };
}

test('patchComfyVideoWorkflow removes extra guides, puts anchors in ref_images, and toggles turbo vs full', () => {
    const turbo = patchComfyVideoWorkflow(SAMPLE_MF_WORKFLOW, {
        isR2V: false,
        keyframeRemote: 'kf-c001.png',
        anchorRemotes: ['anchor-front.png', 'anchor-profile.png'],
        prompt: 'test',
        frames: 84,
        mode: 'turbo',
        filenamePrefix: 'out-turbo',
    });
    assert.equal(turbo['12'], undefined, 'extra frame_idx=45 guide is removed');
    assert.deepEqual(turbo['14'].inputs.conditioning, ['11', 0]);
    assert.deepEqual(turbo['15'].inputs.latent_image, ['11', 1]);
    assert.equal(turbo['5'].inputs.image, 'anchor-front.png');
    assert.equal(turbo['6'].inputs.image, 'kf-c001.png');
    assert.equal(turbo['13'].inputs.steps, 4);
    assert.ok(turbo['9'], 'turbo LoRA stays active in turbo mode');

    const full = patchComfyVideoWorkflow(SAMPLE_MF_WORKFLOW, {
        isR2V: false,
        keyframeRemote: 'kf-c001.png',
        anchorRemotes: ['anchor-front.png'],
        prompt: 'test full',
        frames: 84,
        mode: 'full',
        filenamePrefix: 'out-full',
    });
    assert.equal(full['9'], undefined, 'turbo LoRA removed in full mode');
    assert.equal(full['13'].inputs.steps, 20);
    assert.deepEqual(full['14'].inputs.model, ['1', 0]);
});

test('image pool runs out-of-order jobs concurrently and skips completed shots on breakpoint resume', async (t) => {
    const { root } = await setupWorkspace(t);
    let active = 0;
    let peak = 0;
    const seenOrder = [];
    const seenRefs = new Map();

    const queue = createStoryboardQueue({
        root,
        deps: {
            imageConcurrency: 3,
            async generateImage(_config, flags) {
                active += 1;
                peak = Math.max(peak, active);
                seenOrder.push(path.basename(path.dirname(flags.out)));
                seenRefs.set(path.basename(path.dirname(flags.out)), flags.image || []);
                await new Promise((r) => setTimeout(r, 35));
                const abs = path.resolve(root, flags.out);
                await fs.mkdir(path.dirname(abs), { recursive: true });
                await fs.writeFile(abs, `img-${path.basename(abs)}`);
                active -= 1;
                return { path: abs, provider: 'openai-image.edit' };
            },
        },
    });
    t.after(() => queue.close());

    // Enqueue out-of-order across shots
    const res = await queue.enqueue('film-demo', { kind: 'keyframe', shotIds: ['c005', 'c002', 'c001', 'c004', 'c003'], concurrency: 3 });
    assert.equal(res.queued.length, 5);
    assert.equal(res.skipped.length, 0);
    await queue.idle();

    assert.equal(peak, 3, 'image pool should execute 3 jobs concurrently');
    assert.deepEqual(new Set(seenOrder.slice(0, 3)), new Set(['c005', 'c002', 'c001']), 'first concurrent wave matches out-of-order priority');
    assert.ok(seenRefs.get('c005').includes('productions/film-demo/assets/image/anchor-front.png'));
    assert.ok(seenRefs.get('c005').includes('references/ref-1/look/frames/005.jpg'));

    const board = await readStoryboard(root, 'film-demo');
    assert.equal(board.summary.keyframeShotsDone, 5);
    assert.equal(board.summary.staticShotsDone, 1, 'c004 static shot counts as remade once keyframe lands');
    assert.equal(board.summary.remadeDurationSec, 3);

    // Re-enqueuing without force skips all 5 completed shots (breakpoint resume)
    const resumeRes = await queue.enqueue('film-demo', { kind: 'keyframe', shotIds: ['c001', 'c002', 'c003', 'c004', 'c005'] });
    assert.equal(resumeRes.queued.length, 0);
    assert.equal(resumeRes.skipped.length, 5);
});

test('video GPU queue enforces single concurrency, slices R2V audio, resumes submitted taskId, and protects uncertain state', async (t) => {
    const { root, write } = await setupWorkspace(t);
    // Pre-seed landed keyframes for c001, c002, c003, c005
    for (const id of ['c001', 'c002', 'c003', 'c005']) {
        await write(`productions/film-demo/assets/image/kf-${id}.png`, `kf-${id}`);
    }
    await updatePipelineState(root, 'film-demo', (state) => {
        state.shots.c001 = {
            keyframe: { status: 'landed', localPath: 'productions/film-demo/assets/image/kf-c001.png', ledgerId: 'kf-c001' },
            // Already submitted before a restart: queue must resume polling without calling run_workflow again!
            video: { status: 'submitted', mode: 'turbo', requestId: 'film-demo-c001-turbo-v1', taskId: 'resumed-task-001' },
        };
        state.shots.c002 = {
            keyframe: { status: 'landed', localPath: 'productions/film-demo/assets/image/kf-c002.png', ledgerId: 'kf-c002' },
        };
        state.shots.c003 = {
            keyframe: { status: 'landed', localPath: 'productions/film-demo/assets/image/kf-c003.png', ledgerId: 'kf-c003' },
            video: { status: 'submitted_uncertain', mode: 'turbo', requestId: 'film-demo-c003-turbo-v1', taskId: 'uncertain-task' },
        };
        state.shots.c005 = {
            keyframe: { status: 'landed', localPath: 'productions/film-demo/assets/image/kf-c005.png', ledgerId: 'kf-c005' },
        };
    });

    let activeVideo = 0;
    let peakVideo = 0;
    const submittedRequests = [];
    const polledTasks = [];
    let audioSlicedFor = null;
    let uploadCounter = 0;

    const queue = createStoryboardQueue({
        root,
        deps: {
            pollIntervalMs: 5,
            async sliceAudio({ outPath }) {
                audioSlicedFor = outPath;
                await fs.mkdir(path.dirname(outPath), { recursive: true });
                await fs.writeFile(outPath, 'RIFFslice');
                return outPath;
            },
            createHubClient() {
                return {
                    async uploadAsset(filePath) {
                        uploadCounter += 1;
                        return { id: String(uploadCounter).padStart(32, 'a'), name: path.basename(filePath), sha256: '0'.repeat(64) };
                    },
                    async callTool(name, args) {
                        if (name === 'upload_file') return { files: [{ remote_name: `remote-${uploadCounter}` }] };
                        if (name === 'validate_workflow') return { valid: true };
                        if (name === 'run_workflow') {
                            activeVideo += 1;
                            peakVideo = Math.max(peakVideo, activeVideo);
                            submittedRequests.push(args.request_id);
                            await new Promise((r) => setTimeout(r, 25));
                            return { task: { id: `task-${submittedRequests.length}`, status: 'running', prompt_id: 'p1' } };
                        }
                        if (name === 'job') {
                            polledTasks.push(args.task_id);
                            await new Promise((r) => setTimeout(r, 10));
                            if (activeVideo > 0) activeVideo -= 1;
                            return { task: { id: args.task_id, status: 'completed' } };
                        }
                        if (name === 'fetch_outputs') {
                            return { assets: [{ id: 'b'.repeat(32), name: 'out.mp4', sha256: '1'.repeat(64) }] };
                        }
                        return {};
                    },
                    async downloadAsset(_assetId, outPath) {
                        await fs.mkdir(path.dirname(outPath), { recursive: true });
                        await fs.writeFile(outPath, 'mp4-bytes');
                        return { path: outPath };
                    },
                    async close() {},
                };
            },
        },
    });
    t.after(() => queue.close());

    const res = await queue.enqueue('film-demo', { kind: 'video', shotIds: ['c001', 'c002', 'c003', 'c005'], mode: 'turbo' });
    // c003 is uncertain -> skipped safely; c001, c002, c005 queued
    assert.deepEqual(res.queued.map((j) => j.shotId), ['c001', 'c002', 'c005']);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].shotId, 'c003');

    await queue.idle();
    assert.equal(peakVideo, 1, 'video GPU queue must strictly run 1 job at a time');
    assert.ok(polledTasks.includes('resumed-task-001'), 'resumed c001 taskId directly without resubmitting');
    assert.equal(submittedRequests.length, 2, 'only c002 and c005 triggered new run_workflow calls');
    assert.ok(audioSlicedFor && audioSlicedFor.includes('c002'), 'sliced audio for R2V shot c002');

    const board = await readStoryboard(root, 'film-demo');
    assert.equal(board.summary.videoShotsDone, 3);
    assert.equal(board.summary.videoDoneSec, 9);
});

test('createHubClient performs MCP session tools/call and verified upload/download', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-hub-client-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const srcFile = path.join(root, 'input.png');
    const payload = Buffer.from('mock-image-bytes');
    await fs.writeFile(srcFile, payload);
    const expectedHash = createHash('sha256').update(payload).digest('hex');
    const assetId = 'f'.repeat(32);
    const calls = [];

    const client = createHubClient(
        { hubUrl: 'http://127.0.0.1:8899/mcp/comfyui' },
        {
            token: `mcp_hub_${'a'.repeat(40)}`,
            async fetchImpl(url, init) {
                calls.push(`${init.method} ${url}`);
                if (init.method === 'POST' && url.endsWith('/mcp/comfyui')) {
                    const body = JSON.parse(init.body);
                    if (body.method === 'initialize') {
                        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
                            status: 200,
                            headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' },
                        });
                    }
                    if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
                    if (body.method === 'tools/call') {
                        return new Response(JSON.stringify({
                            jsonrpc: '2.0',
                            id: body.id,
                            result: { structuredContent: { ok: true, tool: body.params.name } },
                        }), { status: 200, headers: { 'content-type': 'application/json' } });
                    }
                }
                if (init.method === 'PUT' && url.includes('/assets?')) {
                    const chunks = [];
                    for await (const c of init.body) chunks.push(Buffer.from(c));
                    const raw = Buffer.concat(chunks);
                    return new Response(JSON.stringify({ id: assetId, service: 'comfyui', bytes: raw.length, sha256: expectedHash }), {
                        status: 201,
                        headers: { 'content-type': 'application/json' },
                    });
                }
                if (init.method === 'GET' && url.endsWith(`/assets/${assetId}`)) {
                    return new Response(payload, {
                        status: 200,
                        headers: { 'content-length': String(payload.length) },
                    });
                }
                if (init.method === 'DELETE') return new Response('', { status: 204 });
                return new Response('not found', { status: 404 });
            },
        },
    );

    const up = await client.uploadAsset(srcFile);
    assert.equal(up.id, assetId);
    assert.equal(up.sha256, expectedHash);
    const info = await client.callTool('server_info', {});
    assert.equal(info.tool, 'server_info');
    const outFile = path.join(root, 'downloaded.png');
    const dl = await client.downloadAsset(assetId, outFile, expectedHash);
    assert.equal(dl.sha256, expectedHash);
    assert.deepEqual(await fs.readFile(outFile), payload);
    await client.close();
    assert.ok(calls.some((c) => c.startsWith('DELETE ')));
});
