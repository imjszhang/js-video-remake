import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgv, HELP } from '../src/args.js';
import { execute } from '../cli/remake.js';
import { printHuman } from '../src/format.js';
import { encodeMidi } from '../src/soundtrack/midi.js';
import { compileScore, scoreToMidiTracks, synthesizeScore, encodeStereoWav } from '../src/soundtrack/synth.js';
import { buildVoiceDuckingFilter, buildMasterFilter } from '../src/soundtrack/mix.js';
import { downloadedVideo, run, tempWorkspace } from './helpers.js';

const execFileAsync = promisify(execFile);
const exec = (argv, env, deps) => execute(parseArgv(argv), env, deps);

async function setupProductionWithListen(t) {
    const workspace = await tempWorkspace(t, { videos: { abcdefghijk: downloadedVideo() } });
    await run(['bind', 'abcdefghijk'], workspace.env);
    await run(['start', 'youtube-abcdefghijk', '--as', 'demo'], workspace.env);
    const listenDir = path.join(workspace.directory, 'references/youtube-abcdefghijk/listen');
    await fs.mkdir(listenDir, { recursive: true });
    await fs.writeFile(path.join(listenDir, 'audio.json'), `${JSON.stringify({
        schema: 'video-remake.reference-listen@1',
        referenceId: 'youtube-abcdefghijk',
        duration: 4,
        fps: 100,
        bpm: 120,
        beatPeriod: 0.5,
        timeSignature: 4,
        key: 'F',
        scale: 'minor',
        style: 'slap-house',
        chordDegrees: ['i', 'i', 'i', 'i'],
        dropTime: 1,
        timbre: { brightness: 0.78, bassRatio: 0.7, stereoWidth: 0.3 },
        beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5],
        downbeats: [1, 3],
        sections: [
            { name: 'intro1', role: 'intro', start: 0, end: 1, energy: 0.2, hasDrums: false },
            { name: 'drop2', role: 'drop', start: 1, end: 3, energy: 0.85, hasDrums: true },
            { name: 'groove3', role: 'groove', start: 3, end: 4, energy: 0.8, hasDrums: true },
        ],
    }, null, 2)}\n`);
    return workspace;
}

test('soundtrack commands are registered in CLI args and help', () => {
    assert.match(HELP, /soundtrack:design <slug>/);
    assert.match(HELP, /soundtrack:render <slug>/);
    const p1 = parseArgv(['soundtrack:design', 'demo', '--video', 'code-v1', '--seed', '42', '--style', 'slap-house', '--force']);
    assert.equal(p1.command, 'soundtrack:design');
    assert.equal(p1.flags.seed, '42');
    assert.equal(p1.flags.style, 'slap-house');
    assert.equal(p1.flags.force, true);
    const p2 = parseArgv(['soundtrack:render', 'demo', '--video', 'code-v1', '--renderer', 'dsp', '--voice', 'voice.wav']);
    assert.equal(p2.command, 'soundtrack:render');
    assert.equal(p2.flags.renderer, 'dsp');
    assert.equal(p2.flags.voice, 'voice.wav');
});

test('MIDI encoder produces valid SMF Format 1 header and tracks', () => {
    const score = compileScore({
        seed: 7, duration: 2, bpm: 120, key: 'F', scale: 'minor', style: 'slap-house',
        sections: [{ name: 'drop1', role: 'drop', start: 0, end: 2, energy: 0.8, drums: true, bass: true, pad: true, lead: true }],
    });
    const midi = encodeMidi(scoreToMidiTracks(score));
    assert.equal(Buffer.from(midi.subarray(0, 4)).toString('ascii'), 'MThd');
    assert.equal(midi[9], 1, 'SMF format 1');
    assert.equal(midi[11], 5, '1 meta + 4 instrument/drum tracks');
    assert.equal(Buffer.from(midi.subarray(14, 18)).toString('ascii'), 'MTrk');
});

test('pure-JS DSP synth is deterministic for identical seed and produces valid stereo 48kHz WAV', () => {
    const spec = {
        seed: 1337, duration: 2.5, bpm: 108, key: 'F', scale: 'minor', style: 'slap-house',
        sections: [
            { name: 'intro1', role: 'intro', start: 0, end: 0.8, energy: 0.2, drums: false, bass: true, pad: true, lead: false },
            { name: 'drop2', role: 'drop', start: 0.8, end: 2.5, energy: 0.85, drums: true, bass: true, pad: true, lead: true },
        ],
    };
    const a = synthesizeScore(compileScore(spec));
    const b = synthesizeScore(compileScore(spec));
    const wavA = encodeStereoWav(a.left, a.right, a.sampleRate);
    const wavB = encodeStereoWav(b.left, b.right, b.sampleRate);
    assert.equal(wavA.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wavA.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wavA.readUInt16LE(22), 2);
    assert.equal(wavA.readUInt32LE(24), 48000);
    assert.deepEqual(wavA, wavB);
    assert.ok(a.onsets.kick.length >= 2);
    assert.ok(a.onsets.hit.length >= 1);
    assert.equal(a.envelopes.fps, 100);
});

test('soundtrack:design syncs film.json and soundtrack:render synthesizes WAV + updates envelopes + embeds in film build', async (t) => {
    const w = await setupProductionWithListen(t);
    await exec(['video:new', 'demo', '--as', 'beat-v1', '--engine', 'film', '--width', '720', '--height', '1280', '--fps', '30', '--duration', '4'], w.env);
    const pkgDir = path.join(w.directory, 'productions/demo/videos/beat-v1');

    const designed = await exec(['soundtrack:design', 'demo', '--video', 'beat-v1', '--seed', '99'], w.env);
    assert.equal(designed.data.command, 'soundtrack:design');
    assert.equal(designed.data.syncedFilm, true);
    assert.equal(designed.data.bpm, 120);
    assert.equal(designed.data.style, 'slap-house');

    const filmJson = JSON.parse(await fs.readFile(path.join(pkgDir, 'film.json'), 'utf8'));
    assert.equal(filmJson.bpm, 120);
    assert.equal(filmJson.soundtrack.file, 'soundtrack.json');
    assert.equal(filmJson.soundtrack.wav, 'assets/soundtrack.wav');
    assert.equal(filmJson.beats.length, 3);
    assert.equal(filmJson.beats[1].name, 'drop2');

    // Static check inside film package must still pass after film.json sync.
    const checkOut = await execFileAsync(process.execPath, ['tools/check.mjs'], { cwd: pkgDir });
    assert.equal(JSON.parse(checkOut.stdout).ok, true);

    // Render with mocked ffmpeg mastering (copies raw WAV) and verify envelopes written back.
    const ffmpegCalls = [];
    const rendered = await exec(['soundtrack:render', 'demo', '--video', 'beat-v1'], w.env, {
        runFfmpeg: async (args) => {
            ffmpegCalls.push(args);
            const inFile = args[args.indexOf('-i') + 1];
            const outFile = args.at(-1);
            await fs.copyFile(inFile, outFile);
        },
    });
    assert.equal(rendered.data.command, 'soundtrack:render');
    assert.equal(rendered.data.renderer, 'dsp');
    assert.equal(rendered.data.mastered, true);
    assert.equal(rendered.data.ducked, false);
    assert.equal(ffmpegCalls.length, 1);
    assert.ok(ffmpegCalls[0].includes('-af'));

    const wavBytes = await fs.readFile(path.join(pkgDir, 'assets/soundtrack.wav'));
    assert.equal(wavBytes.subarray(0, 4).toString('ascii'), 'RIFF');

    const updatedBlueprint = JSON.parse(await fs.readFile(path.join(pkgDir, 'soundtrack.json'), 'utf8'));
    assert.ok(updatedBlueprint.onsets.kick.length >= 4);
    assert.ok(updatedBlueprint.envelopes.rms.length >= 390);

    // Verify film runtime audioAt() and single-file build embedding soundtrack.json.
    const { audioAt } = await import(new URL(`file://${path.join(pkgDir, 'runtime/film.js')}`).href);
    const sampleAtDrop = audioAt(updatedBlueprint, 1.02);
    assert.equal(sampleAtDrop.section.name, 'drop2');
    assert.ok(sampleAtDrop.hit > 0.5);
    assert.ok(sampleAtDrop.kick > 0.4);

    await execFileAsync(process.execPath, ['tools/build.mjs'], { cwd: pkgDir });
    const builtHtml = await fs.readFile(path.join(pkgDir, 'renders/beat-v1.html'), 'utf8');
    assert.match(builtHtml, /"soundtrack\.json"/);

    // Verify voice auto-ducking filtergraph when --voice is supplied.
    const voiceFile = path.join(w.directory, 'productions/demo/assets/voice.wav');
    await fs.mkdir(path.dirname(voiceFile), { recursive: true });
    await fs.writeFile(voiceFile, wavBytes.subarray(0, 44000));
    const duckCalls = [];
    const ducked = await exec([
        'soundtrack:render', 'demo', '--video', 'beat-v1',
        '--voice', 'productions/demo/assets/voice.wav',
        '--out', 'productions/demo/assets/ducked.wav',
        '--force',
    ], w.env, {
        runFfmpeg: async (args) => {
            duckCalls.push(args);
            const outFile = args.at(-1);
            await fs.writeFile(outFile, wavBytes.subarray(0, 2000));
        },
    });
    assert.equal(ducked.data.ducked, true);
    const filterIdx = duckCalls[0].indexOf('-filter_complex');
    assert.ok(filterIdx >= 0);
    assert.match(duckCalls[0][filterIdx + 1], /sidechaincompress/);
    assert.match(duckCalls[0][filterIdx + 1], /equalizer=f=2200/);

    // Verify optional fluidsynth renderer path with mocks.
    let fluidCalled = false;
    const fluid = await exec([
        'soundtrack:render', 'demo', '--video', 'beat-v1',
        '--renderer', 'fluidsynth', '--soundfont', voiceFile,
        '--out', 'productions/demo/assets/fluid.wav', '--force',
    ], w.env, {
        probeFluidsynth: async () => true,
        runFluidsynth: async (_args, { wavPath }) => {
            fluidCalled = true;
            await fs.writeFile(wavPath, wavBytes.subarray(0, 4000));
        },
        runFfmpeg: async (args) => {
            await fs.copyFile(args[args.indexOf('-i') + 1], args.at(-1));
        },
    });
    assert.equal(fluidCalled, true);
    assert.equal(fluid.data.renderer, 'fluidsynth');
    assert.ok(fluid.data.midi);

    // Human formatting check.
    const lines = [];
    printHuman(designed, (line) => lines.push(line));
    printHuman(rendered, (line) => lines.push(line));
    assert.match(lines.join('\n'), /已同步节拍与段落到 film\.json/);
    assert.match(lines.join('\n'), /已合成配乐/);
});

test('mix filters include mid-band voice pocket EQ, sidechaincompress, and loudnorm', () => {
    const duck = buildVoiceDuckingFilter({ targetLufs: -15, voiceEqCutDb: -4, musicBaseGain: 0.72 });
    assert.match(duck, /equalizer=f=2200:t=q:w=1\.2:g=-4/);
    assert.match(duck, /sidechaincompress/);
    assert.match(duck, /loudnorm=I=-15/);
    const master = buildMasterFilter({ targetLufs: -14 });
    assert.match(master, /highpass=f=28/);
    assert.match(master, /loudnorm=I=-14/);
});
