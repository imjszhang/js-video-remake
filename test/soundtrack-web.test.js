import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createWebServer, WEB_ASSETS } from '../src/web-server.js';
import { importReference } from '../src/references.js';
import { startProduction } from '../src/start.js';
import { newVideo } from '../src/videos.js';

function syntheticBeatPcm({ duration = 4, bpm = 120, dropAt = 1, sampleRate = 22050 } = {}) {
    const frames = Math.floor(duration * sampleRate);
    const interleaved = new Float32Array(frames * 2);
    const period = 60 / bpm;
    for (let i = 0; i < frames; i += 1) {
        const t = i / sampleRate;
        let s = 0;
        if (t < dropAt) {
            s = 0.08 * Math.sin(2 * Math.PI * 174.61 * t);
        } else {
            s = 0.16 * Math.sin(2 * Math.PI * 87.31 * t) + 0.14 * Math.sin(2 * Math.PI * 207.65 * t);
            const bp = ((t - dropAt) % period + period) % period;
            if (bp < 0.16) s += 0.7 * Math.sin(2 * Math.PI * (50 + 130 * Math.exp(-bp * 38)) * bp) * Math.exp(-bp * 14);
        }
        interleaved[i * 2] = s;
        interleaved[i * 2 + 1] = s * 0.96;
    }
    return { samples: interleaved, sampleRate, channels: 2 };
}

async function serverFixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-soundtrack-web-'));
    const mediaFile = path.join(root, 'incoming', 'ref.mp4');
    await fs.mkdir(path.dirname(mediaFile), { recursive: true });
    await fs.writeFile(mediaFile, 'synthetic-video');
    const config = {
        workspace: root,
        catalogPath: path.join(root, 'catalog.json'),
        assetRoot: path.join(root, 'assets/source'),
        source: { provider: 'local' },
        quality: '1080',
    };
    const imported = await importReference(config, { file: mediaFile, id: 'clip', title: '测试原片' });
    const refId = imported.references[0].id;
    await startProduction(config, { refId, slug: 'demo' });
    await newVideo(config, { slug: 'demo', name: 'film-v1', engine: 'film', width: 720, height: 1280, fps: 30, duration: 4 });

    const pcm = syntheticBeatPcm();
    const audioDeps = {
        probe: async () => ({ duration: 4, hasAudio: true, sampleRate: 48000, channels: 2 }),
        detectPythonMir: async () => ({ ready: false }),
        decodePcm: async () => pcm,
        runFfmpeg: async (args) => {
            await fs.copyFile(args[args.indexOf('-i') + 1], args.at(-1));
        },
    };
    const server = createWebServer({ root, referenceDeps: audioDeps, soundtrackDeps: audioDeps });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true });
    });
    return { root, base, refId };
}

test('references web API analyzes audio, returns listen metadata, serves qa.svg, and rejects cross-site writes', async (t) => {
    const f = await serverFixture(t);

    // Static asset manifest and HTML pages mount the new UI hooks.
    assert.ok(WEB_ASSETS.has('/soundtrack.js'));
    assert.ok(WEB_ASSETS.has('/soundtrack.css'));
    const indexHtml = await fs.readFile(new URL('../web/index.html', import.meta.url), 'utf8');
    assert.match(indexHtml, /id="soundtrack-tab"/);
    assert.match(indexHtml, /id="soundtrack-workspace"/);
    assert.match(indexHtml, /soundtrack\.css/);
    const refsHtml = await fs.readFile(new URL('../web/references.html', import.meta.url), 'utf8');
    assert.match(refsHtml, /id="listen-dialog"/);
    await fs.access(new URL('../web/soundtrack.js', import.meta.url));
    await fs.access(new URL('../web/soundtrack.css', import.meta.url));

    // Cross-site / missing header rejected.
    const denied = await fetch(`${f.base}/api/references/listen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
        body: JSON.stringify({ referenceId: f.refId }),
    });
    assert.equal(denied.status, 403);

    // Before analysis, listen is null and qa.svg is 404.
    const before = await (await fetch(`${f.base}/api/references`)).json();
    assert.equal(before.references[0].listen, null);
    assert.equal((await fetch(`${f.base}/api/references/listen/${encodeURIComponent(f.refId)}/qa.svg`)).status, 404);

    // Trigger analysis from reference page.
    const analyzed = await fetch(`${f.base}/api/references/listen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'references' },
        body: JSON.stringify({ referenceId: f.refId, backend: 'node' }),
    });
    assert.equal(analyzed.status, 200);
    const analyzedBody = await analyzed.json();
    assert.equal(analyzedBody.command, 'reference:listen');
    assert.ok(analyzedBody.listen.qaUrl);

    // GET /api/references now carries compact listen badge, detail returns full data, and qa.svg streams SVG.
    const after = await (await fetch(`${f.base}/api/references`)).json();
    assert.ok(after.references[0].listen.bpm > 60);
    const detail = await (await fetch(`${f.base}/api/references/listen/${encodeURIComponent(f.refId)}`)).json();
    assert.equal(detail.analyzed, true);
    assert.ok(detail.listen.sections.length >= 1);
    const svgRes = await fetch(`${f.base}/${detail.listen.qaUrl}`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-type'), /image\/svg\+xml/);
    assert.match(await svgRes.text(), /^<svg /);
});

test('project soundtrack web API runs listen, design+render, syncs film.json, and streams audio WAV with Range support', async (t) => {
    const f = await serverFixture(t);

    // Reject missing action header.
    const denied = await fetch(`${f.base}/api/projects/demo/soundtrack/design`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ video: 'film-v1' }),
    });
    assert.equal(denied.status, 403);

    // Initial GET shows film-v1 package and unanalyzed reference.
    const initial = await (await fetch(`${f.base}/api/projects/demo/soundtrack`)).json();
    assert.equal(initial.selectedVideo, 'film-v1');
    assert.equal(initial.blueprint, null);
    assert.equal(initial.wavUrl, null);
    assert.equal(initial.references[0].listen, null);

    // 1. Trigger listen from soundtrack workbench.
    const listenRes = await fetch(`${f.base}/api/projects/demo/soundtrack/listen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'soundtrack' },
        body: JSON.stringify({ referenceId: f.refId, backend: 'node', video: 'film-v1' }),
    });
    assert.equal(listenRes.status, 200);
    const listenBody = await listenRes.json();
    assert.ok(listenBody.soundtrack.references[0].listen.bpm > 60);

    // 2. Design + render soundtrack via API.
    const designRes = await fetch(`${f.base}/api/projects/demo/soundtrack/design`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'soundtrack' },
        body: JSON.stringify({ video: 'film-v1', style: 'slap-house', seed: 4242, bpm: 112, key: 'F', scale: 'minor', render: true }),
    });
    assert.equal(designRes.status, 200);
    const designBody = await designRes.json();
    assert.equal(designBody.designed.syncedFilm, true);
    assert.equal(designBody.soundtrack.filmSynced, true);
    assert.equal(designBody.soundtrack.blueprint.seed, 4242);
    assert.equal(designBody.soundtrack.blueprint.bpm, 112);
    assert.ok(designBody.soundtrack.wavUrl);

    // 3. Stream WAV audio with byte Range support.
    const wavRes = await fetch(`${f.base}/${designBody.soundtrack.wavUrl}`, {
        headers: { Range: 'bytes=0-15' },
    });
    assert.equal(wavRes.status, 206);
    assert.equal(wavRes.headers.get('content-type'), 'audio/wav');
    const chunk = Buffer.from(await wavRes.arrayBuffer());
    assert.equal(chunk.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(chunk.subarray(8, 12).toString('ascii'), 'WAVE');

    // 4. Projects list exposes soundtrack badge.
    const projects = await (await fetch(`${f.base}/api/projects`)).json();
    const demo = projects.projects.find(item => item.slug === 'demo');
    assert.equal(demo.soundtrack.hasSoundtrack, true);
    assert.equal(demo.soundtrack.bpm, 112);

    // 5. Re-render endpoint works cleanly.
    const rerender = await fetch(`${f.base}/api/projects/demo/soundtrack/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Remake-Action': 'soundtrack' },
        body: JSON.stringify({ video: 'film-v1', renderer: 'dsp' }),
    });
    assert.equal(rerender.status, 200);
    assert.equal((await rerender.json()).rendered.renderer, 'dsp');

    // 6. Object-shaped catalog production.drafts marks the imported package as frozen without crashing.
    const catalogFile = path.join(f.root, 'catalog.json');
    const catalog = JSON.parse(await fs.readFile(catalogFile, 'utf8'));
    catalog.productions[0].drafts = { version: 'film-v1', activeVersion: 'film-v1' };
    await fs.writeFile(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
    const frozenState = await (await fetch(`${f.base}/api/projects/demo/soundtrack`)).json();
    assert.equal(frozenState.packages.find(p => p.name === 'film-v1').frozen, true);
});
