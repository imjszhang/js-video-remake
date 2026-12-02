import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importReference } from '../src/references.js';
import { listenReference } from '../src/reference-listen.js';
import { analyzePcmStereo, renderQaSvg } from '../src/audio/dsp.js';
import { parseArgv, HELP } from '../src/args.js';
import { execute } from '../cli/remake.js';
import { printHuman } from '../src/format.js';

function syntheticBeatPcm({ duration = 8, bpm = 120, dropAt = 2, sampleRate = 22050 } = {}) {
    const frames = Math.floor(duration * sampleRate);
    const interleaved = new Float32Array(frames * 2);
    const period = 60 / bpm;
    // F minor triad frequencies (F3=174.61, Ab3=207.65, C4=261.63) + bass F2=87.31
    const notes = [87.31, 174.61, 207.65, 261.63];

    for (let i = 0; i < frames; i += 1) {
        const t = i / sampleRate;
        let sample = 0;
        if (t < dropAt) {
            // Soft intro pad only.
            sample = 0.08 * Math.sin(2 * Math.PI * 174.61 * t);
        } else {
            // Driving harmonic chord bed.
            for (const f of notes) sample += 0.14 * Math.sin(2 * Math.PI * f * t);
            // 4-on-the-floor kick aligned to dropAt + k * period.
            const beatPos = ((t - dropAt) % period + period) % period;
            if (beatPos < 0.18) {
                const kickFreq = 50 + 130 * Math.exp(-beatPos * 38);
                sample += 0.72 * Math.sin(2 * Math.PI * kickFreq * beatPos) * Math.exp(-beatPos * 14);
            }
            // Snare burst on beats 2 & 4.
            const barPos = ((t - dropAt) % (period * 4) + period * 4) % (period * 4);
            const distTo2 = Math.abs(barPos - period);
            const distTo4 = Math.abs(barPos - period * 3);
            const snDist = Math.min(distTo2, distTo4);
            if (snDist < 0.09) {
                const pseudo = Math.sin(i * 12.9898) * 43758.5453;
                const noise = (pseudo - Math.floor(pseudo)) * 2 - 1;
                sample += 0.35 * noise * Math.exp(-snDist * 28);
            }
        }
        interleaved[i * 2] = sample;
        interleaved[i * 2 + 1] = sample * 0.96;
    }
    return { samples: interleaved, sampleRate, channels: 2 };
}

async function fixture(t) {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'reference-listen-'));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const assetRoot = path.join(workspace, 'source-files');
    await fs.mkdir(assetRoot);
    const video = path.join(assetRoot, 'video.mp4');
    await fs.writeFile(video, 'video-audio-fixture');
    return {
        workspace,
        catalogPath: path.join(workspace, 'catalog.json'),
        assetRoot,
        source: { provider: 'local' },
        quality: '1080',
        video,
    };
}

test('reference:listen is registered in CLI args and help', () => {
    assert.match(HELP, /reference:listen <id>/);
    const parsed = parseArgv(['reference:listen', 'clip', '--start', '1', '--end', '9', '--backend', 'node']);
    assert.equal(parsed.command, 'reference:listen');
    assert.equal(parsed.positionals[0], 'clip');
    assert.equal(parsed.flags.start, '1');
    assert.equal(parsed.flags.end, '9');
    assert.equal(parsed.flags.backend, 'node');
});

test('DSP analyzer detects tempo, F minor key, drop section and generates QA SVG', () => {
    const pcm = syntheticBeatPcm({ duration: 8, bpm: 120, dropAt: 2 });
    const result = analyzePcmStereo(pcm.samples, { sampleRate: pcm.sampleRate, channels: 2, duration: 8 });

    assert.ok(Math.abs(result.bpm - 120) <= 2.5, `expected ~120 BPM, got ${result.bpm}`);
    assert.equal(result.key, 'F');
    assert.equal(result.scale, 'minor');
    assert.ok(result.onsets.kick.length >= 6, `expected >= 6 kicks, got ${result.onsets.kick.length}`);
    assert.ok(result.dropTime !== null && Math.abs(result.dropTime - 2) <= 0.35, `expected drop near 2s, got ${result.dropTime}`);
    assert.ok(result.sections.length >= 2);
    assert.equal(result.sections[0].role, 'intro');
    assert.equal(result.sections[0].hasDrums, false);
    assert.equal(result.features.rms.length, 800);

    const svg = renderQaSvg(result, { title: 'Test QA' });
    assert.match(svg, /^<svg /);
    assert.match(svg, /Test QA/);
    assert.match(svg, /F minor/);
});

test('reference:listen publishes listen artifacts read-only without modifying source or catalog', async (t) => {
    const config = await fixture(t);
    const imported = await importReference(config, { file: config.video, id: 'beat', title: '节拍测试' });
    const reference = imported.references[0];
    const refDir = path.join(config.workspace, reference.dir);
    const sourcePath = path.join(refDir, 'SOURCE.json');
    const sourceBefore = await fs.readFile(sourcePath, 'utf8');
    const catalogBefore = await fs.readFile(config.catalogPath, 'utf8');
    const videoBefore = await fs.readFile(config.video);

    const pcm = syntheticBeatPcm({ duration: 8, bpm: 120, dropAt: 2 });
    const deps = {
        probe: async () => ({ duration: 8, hasAudio: true, sampleRate: 48000, channels: 2 }),
        hashFile: async () => { throw new Error('should reuse recorded sha256'); },
        detectPythonMir: async () => ({ ready: false }),
        decodePcm: async () => pcm,
    };

    const result = await listenReference(config, { id: reference.id }, deps);
    assert.equal(result.command, 'reference:listen');
    assert.equal(result.backend, 'node');
    assert.equal(result.key, 'F minor');
    assert.deepEqual(await fs.readFile(config.video), videoBefore);
    assert.equal(await fs.readFile(sourcePath, 'utf8'), sourceBefore);
    assert.equal(await fs.readFile(config.catalogPath, 'utf8'), catalogBefore);

    const audioJson = JSON.parse(await fs.readFile(path.join(refDir, 'listen', 'audio.json'), 'utf8'));
    assert.equal(audioJson.schema, 'video-remake.reference-listen@1');
    assert.equal(audioJson.referenceId, reference.id);
    assert.ok(Math.abs(audioJson.bpm - 120) <= 2.5);
    const summary = await fs.readFile(path.join(refDir, 'listen', 'summary.md'), 'utf8');
    assert.match(summary, /参考配乐分析/);
    assert.match(summary, /F minor/);
    const qaSvg = await fs.readFile(path.join(refDir, 'listen', 'qa.svg'), 'utf8');
    assert.match(qaSvg, /<svg /);

    const lines = [];
    printHuman({ ok: true, data: result }, (line) => lines.push(line));
    assert.match(lines.join('\n'), /已分析参考配乐/);
    assert.match(lines.join('\n'), /QA 图:/);
});

test('reference:listen supports mocked python backend, auto fallback, and rejects invalid inputs', async (t) => {
    const config = await fixture(t);
    const imported = await importReference(config, { file: config.video, id: 'py', title: 'Py' });
    const refId = imported.references[0].id;
    const pcm = syntheticBeatPcm({ duration: 6, bpm: 124, dropAt: 1.5 });

    // Auto fallback to node when python analyzer fails.
    const fallback = await listenReference(config, { id: refId, backend: 'auto' }, {
        probe: async () => ({ duration: 6, hasAudio: true, sampleRate: 48000, channels: 2 }),
        detectPythonMir: async () => ({ ready: true, command: 'python3', args: ['mock.py'] }),
        runPythonAnalyzer: async () => { throw new Error('demucs missing'); },
        decodePcm: async () => pcm,
    });
    assert.equal(fallback.backend, 'node');
    assert.ok(fallback.warnings.some(w => w.includes('回退到内置 Node DSP')));

    // Explicit python backend succeeds with mocked payload.
    const pyResult = await listenReference(config, { id: refId, backend: 'python' }, {
        probe: async () => ({ duration: 6, hasAudio: true, sampleRate: 48000, channels: 2 }),
        detectPythonMir: async () => ({ ready: true, command: 'python3', args: ['mock.py'] }),
        runPythonAnalyzer: async () => ({
            duration: 6,
            fps: 100,
            bpm: 128,
            beatPeriod: 0.46875,
            timeSignature: 4,
            beatConfidence: 0.92,
            key: 'C',
            scale: 'minor',
            keyConfidence: 0.85,
            chordDegrees: ['i', 'VI', 'III', 'VII'],
            chords: [{ bar: 0, start: 0, end: 2, chord: 'Cm', degree: 'i' }],
            stemsUsed: true,
            loudness: { rmsDb: -12, peakDb: -1 },
            timbre: { brightness: 0.7, centroidHz: 2400, bassRatio: 0.6, stereoWidth: 0.4, drumDensity: 2.5, avgEnergy: 0.65 },
            beats: [0, 0.469, 0.938, 1.406, 1.875],
            downbeats: [0, 1.875, 3.75],
            onsets: { kick: [[0, 1], [1.875, 1]], snare: [[0.938, 0.9]], hat: [[0.234, 0.6]] },
            features: {
                rms: new Array(600).fill(0.7),
                low: new Array(600).fill(0.6),
                mid: new Array(600).fill(0.5),
                high: new Array(600).fill(0.4),
                vocal: new Array(600).fill(0.1),
            },
        }),
    });
    assert.equal(pyResult.backend, 'python-demucs');
    assert.equal(pyResult.bpm, 128);
    assert.equal(pyResult.key, 'C minor');

    // Missing audio stream & invalid backend / range rejected.
    await assert.rejects(listenReference(config, { id: refId, backend: 'nope' }), { code: 'INVALID_INPUT' });
    await assert.rejects(listenReference(config, { id: 'missing' }), { code: 'NOT_FOUND' });
    await assert.rejects(listenReference(config, { id: refId }, {
        probe: async () => ({ duration: 6, hasAudio: false }),
    }), { code: 'LISTEN_FAILED' });
    await assert.rejects(execute(parseArgv(['reference:listen']), { VIDEO_REMAKE_WORKSPACE: config.workspace }), { code: 'INVALID_INPUT' });
});
