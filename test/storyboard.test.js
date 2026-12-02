import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readStoryboard, readStoryboardSummary, reviewShots, setAnchorFrozen, updateShotMeta } from '../src/storyboard.js';

async function createFixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-sb-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (rel, content) => {
        const file = path.join(root, rel);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : `${JSON.stringify(content, null, 2)}\n`);
    };
    await write('catalog.json', {
        references: [{ id: 'local-ref', dir: 'references/local-ref' }],
        productions: [
            { slug: 'demo', dir: 'productions/demo', status: 'commissioned', referenceIds: ['local-ref'] },
            { slug: 'plain', dir: 'productions/plain', status: 'commissioned', referenceIds: [] },
        ],
    });
    await write('references/local-ref/look/index.json', {
        frames: [
            { file: 'frames/001.jpg', time: 2.05 },
            { file: 'frames/002.jpg', time: 5.05 },
            { file: 'frames/003.jpg', time: 8.05 },
        ],
    });
    await write('references/local-ref/look/frames/001.jpg', 'jpg1');
    await write('references/local-ref/look/frames/002.jpg', 'jpg2');
    await write('references/local-ref/look/frames/003.jpg', 'jpg3');
    await write('productions/demo/shots.json', [
        { id: '000', start: 0, end: 2, desc: '片头图形', cls: 'GFX', text: 'INTRO' },
        { id: 'c001', start: 2, end: 5, desc: '人物特写', cls: 'R2V', text: 'HELLO' },
        { id: 'c002', start: 5, end: 8, desc: '夜景空镜', cls: 'ST', text: '' },
        { id: 'c003', start: 8, end: 12, desc: '走秀动作', cls: 'CN', text: '' },
    ]);
    await write('productions/demo/assets/image/anchor-front.png', 'anchor');
    await write('productions/demo/assets/image/kf-c001.png', 'kf1');
    await write('productions/demo/assets/image/kf-c002.png', 'kf2');
    await write('productions/demo/assets/video/vid-c001.mp4', '0123456789');
    await write('productions/demo/assets/image/old-sample.png', 'old');
    await write('productions/demo/assets/ledger.json', {
        format: 'remake-asset-ledger@1',
        items: [
            { id: 'anchor-front', kind: 'image', path: 'productions/demo/assets/image/anchor-front.png', provider: 'openai-image.generate' },
            { id: 'kf-c001', kind: 'image', path: 'productions/demo/assets/image/kf-c001.png', provider: 'openai-image.edit' },
            { id: 'kf-c002', kind: 'image', path: 'productions/demo/assets/image/kf-c002.png', provider: 'openai-image.edit' },
            { id: 'vid-c001', kind: 'video', path: 'productions/demo/assets/video/vid-c001.mp4', provider: 'comfy.run_workflow' },
            { id: 'kf-c003', kind: 'image', path: 'productions/demo/assets/image/old-sample.png', provider: 'openai-image.edit' },
        ],
    });
    await write('productions/demo/pipeline-state.json', {
        schema: 'video-remake-pipeline@1',
        production: 'demo',
        engine: 'film',
        currentStage: '2B',
        anchors: {
            front: { status: 'landed', localPath: 'productions/demo/assets/image/anchor-front.png', ledgerId: 'anchor-front' },
        },
        shots: {
            c001: {
                keyframe: { status: 'landed', localPath: 'productions/demo/assets/image/kf-c001.png', ledgerId: 'kf-c001' },
                video: { status: 'landed', mode: 'turbo', landedPath: 'productions/demo/assets/video/vid-c001.mp4', ledgerId: 'vid-c001', gpuSeconds: 42 },
            },
            c002: {
                keyframe: { status: 'landed', localPath: 'productions/demo/assets/image/kf-c002.png', ledgerId: 'kf-c002' },
            },
            c003: {
                keyframe: { status: 'landed', localPath: 'productions/demo/assets/image/old-sample.png', ledgerId: 'kf-c003', note: '阶段1B管线测速样片（已废弃）' },
            },
        },
    });
    await fs.mkdir(path.join(root, 'productions/plain'), { recursive: true });
    return { root, write };
}

test('readStoryboard aggregates accurate remade seconds, matches reference frames, and skips deprecated samples', async (t) => {
    const { root } = await createFixture(t);
    const board = await readStoryboard(root, 'demo');
    assert.equal(board.available, true);
    assert.equal(board.summary.totalShots, 4);
    assert.equal(board.summary.totalDurationSec, 12);
    // c001 (3s video ready) + c002 (3s static keyframe ready) = 6s remade; c003 sample ignored; 000 GFX unapproved
    assert.equal(board.summary.remadeDurationSec, 6);
    assert.equal(board.summary.progressPercent, 50);
    assert.equal(board.summary.videoShotsTotal, 2);
    assert.equal(board.summary.videoShotsDone, 1);
    assert.equal(board.summary.keyframeShotsTotal, 3);
    assert.equal(board.summary.keyframeShotsDone, 2);

    const byId = new Map(board.shots.map((s) => [s.id, s]));
    assert.equal(byId.get('000').status, 'code_only');
    assert.equal(byId.get('000').referenceFrameUrl, null);
    assert.equal(byId.get('c001').status, 'video_ready');
    assert.equal(byId.get('c001').referenceFramePath, 'references/local-ref/look/frames/001.jpg');
    assert.equal(byId.get('c002').status, 'keyframe_ready');
    assert.equal(byId.get('c003').status, 'pending');
    assert.equal(byId.get('c003').keyframe, null);

    const plain = await readStoryboardSummary(root, 'plain');
    assert.equal(plain.hasStoryboard, false);
    assert.equal(plain.storyboardSummary, null);
});

test('reviewShots, updateShotMeta, and setAnchorFrozen persist atomically', async (t) => {
    const { root } = await createFixture(t);
    await reviewShots(root, 'demo', { shotIds: ['c001', '000'], decision: 'approve', note: '口型自然' });
    await updateShotMeta(root, 'demo', 'c003', { prompt: 'Custom runway prompt', videoPrompt: 'Walk forward', note: '注意红光' });
    await setAnchorFrozen(root, 'demo', 'front', true);

    const board = await readStoryboard(root, 'demo');
    assert.equal(board.anchors[0].frozen, true);
    const c001 = board.shots.find((s) => s.id === 'c001');
    const c003 = board.shots.find((s) => s.id === 'c003');
    assert.equal(c001.status, 'approved');
    assert.equal(c001.reviewNote, '口型自然');
    assert.equal(c003.prompt, 'Custom runway prompt');
    assert.equal(c003.videoPrompt, 'Walk forward');
    assert.equal(c003.reviewNote, '注意红光');
    // 000 (2s approved GFX) + c001 (3s) + c002 (3s) = 8s
    assert.equal(board.summary.remadeDurationSec, 8);
    assert.equal(board.summary.approvedShots, 2);
});

test('readStoryboard rejects symlink escapes outside production directory', async (t) => {
    const { root, write } = await createFixture(t);
    const outside = path.join(root, 'secret.png');
    await fs.writeFile(outside, 'secret');
    const link = path.join(root, 'productions/demo/assets/image/evil.png');
    await fs.symlink(outside, link);
    await write('productions/demo/pipeline-state.json', {
        schema: 'video-remake-pipeline@1',
        production: 'demo',
        anchors: { evil: { status: 'landed', localPath: 'productions/demo/assets/image/evil.png' } },
        shots: {},
    });
    const board = await readStoryboard(root, 'demo');
    assert.equal(board.anchors[0].url, null);
    assert.equal(board.anchors[0].localPath, null);
});
