import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWebServer } from '../src/web-server.js';

async function setupServer(t, storyboardDeps = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-sb-web-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (rel, content) => {
        const file = path.join(root, rel);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : `${JSON.stringify(content, null, 2)}\n`);
    };
    await write('catalog.json', {
        references: [{ id: 'ref-a', dir: 'references/ref-a' }],
        productions: [{ slug: 'movie', dir: 'productions/movie', status: 'commissioned', referenceIds: ['ref-a'] }],
    });
    await write('references/ref-a/look/index.json', { frames: [{ file: 'frames/001.jpg', time: 0.2 }] });
    await write('references/ref-a/look/frames/001.jpg', 'ref-jpg-bytes');
    await write('productions/movie/shots.json', [
        { id: 'c001', start: 0, end: 4, desc: 'opening shot', cls: 'MF', text: 'HI' },
        { id: 'c002', start: 4, end: 8, desc: 'second shot', cls: 'ST', text: '' },
    ]);
    await write('productions/movie/assets/image/anchor-front.png', 'anchor-png');
    await write('productions/movie/assets/video/vid-c001.mp4', '0123456789abcdef');
    await write('productions/movie/pipeline-state.json', {
        schema: 'video-remake-pipeline@1',
        production: 'movie',
        anchors: {
            front: { status: 'landed', localPath: 'productions/movie/assets/image/anchor-front.png', ledgerId: 'anchor-front' },
        },
        shots: {
            c001: {
                keyframe: { status: 'landed', localPath: 'productions/movie/assets/image/anchor-front.png', ledgerId: 'kf-c001' },
                video: { status: 'landed', mode: 'turbo', landedPath: 'productions/movie/assets/video/vid-c001.mp4', ledgerId: 'vid-c001' },
            },
        },
    });

    const server = createWebServer({ root, storyboardDeps });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    return { root, base };
}

test('storyboard web endpoints expose summary, stream Range video, enforce CSRF, and run background jobs', async (t) => {
    let generatedRoot;
    const { root, base } = await setupServer(t, {
        async generateImage(_config, flags) {
            const abs = path.resolve(generatedRoot, flags.out);
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, 'new-kf-png');
            return { path: abs, provider: 'openai-image.edit' };
        },
    });
    generatedRoot = root;

    // 1. GET /api/projects exposes hasStoryboard & storyboardSummary
    const listRes = await fetch(`${base}/api/projects`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.projects[0].hasStoryboard, true);
    assert.equal(listData.projects[0].storyboardSummary.remadeDurationSec, 4);
    assert.equal(listData.projects[0].storyboardSummary.totalDurationSec, 8);

    // 2. GET /api/projects/movie/storyboard
    const sbRes = await fetch(`${base}/api/projects/movie/storyboard`);
    assert.equal(sbRes.status, 200);
    const board = await sbRes.json();
    assert.equal(board.available, true);
    assert.equal(board.shots.length, 2);
    assert.ok(board.shots[0].video.url);

    // 3. Video Range streaming on storyboard media route
    const mediaRes = await fetch(`${base}/${board.shots[0].video.url}`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(mediaRes.status, 206);
    assert.equal(await mediaRes.text(), '0123');

    // 4. CSRF rejection on POST without header or with cross-site
    const blocked1 = await fetch(`${base}/api/projects/movie/storyboard/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shotIds: ['c001'], decision: 'approve' }),
    });
    assert.equal(blocked1.status, 403);

    const blocked2 = await fetch(`${base}/api/projects/movie/storyboard/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'storyboard', 'Sec-Fetch-Site': 'cross-site' },
        body: JSON.stringify({ shotIds: ['c001'], decision: 'approve' }),
    });
    assert.equal(blocked2.status, 403);

    // 5. Anchor freeze + shot review + custom prompt save
    const freezeRes = await fetch(`${base}/api/projects/movie/storyboard/anchors/front/freeze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'storyboard' },
        body: JSON.stringify({ frozen: true }),
    });
    assert.equal(freezeRes.status, 200);

    const reviewRes = await fetch(`${base}/api/projects/movie/storyboard/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'storyboard' },
        body: JSON.stringify({ shotIds: ['c001'], decision: 'approve', note: 'OK' }),
    });
    assert.equal(reviewRes.status, 200);

    const shotRes = await fetch(`${base}/api/projects/movie/storyboard/shots/c002`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'storyboard' },
        body: JSON.stringify({ prompt: 'Night street', note: 'Keep neon' }),
    });
    assert.equal(shotRes.status, 200);

    // 6. Enqueue keyframe generation for c002 via POST /jobs
    const jobRes = await fetch(`${base}/api/projects/movie/storyboard/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'storyboard' },
        body: JSON.stringify({ kind: 'keyframe', shotIds: ['c002'], concurrency: 2 }),
    });
    assert.equal(jobRes.status, 202);
    const jobData = await jobRes.json();
    assert.equal(jobData.queued.length, 1);

    // Wait briefly for mock keyframe generation to finish
    let updated;
    for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
        updated = await (await fetch(`${base}/api/projects/movie/storyboard`)).json();
        if (updated.shots[1].keyframe) break;
    }
    assert.ok(updated.shots[1].keyframe?.url, 'c002 keyframe generated and landed via background queue');
    assert.equal(updated.summary.remadeDurationSec, 8);
    assert.equal(updated.summary.progressPercent, 100);
    assert.equal(updated.anchors[0].frozen, true);
});
