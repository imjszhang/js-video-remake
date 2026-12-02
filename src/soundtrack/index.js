// High-level soundtrack workflows:
// - `soundtrack:design <slug>`: turn a reference's `listen/audio.json` into a declarative,
//   original `soundtrack.json` blueprint and sync shared beats into `film.json`.
// - `soundtrack:render <slug>`: deterministically synthesize `soundtrack.json` into WAV
//   via built-in DSP or optional FluidSynth MIDI renderer, plus FFmpeg mastering & voice ducking.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appError } from '../errors.js';
import { findReference, readCatalog } from '../catalog.js';
import { openProduction } from '../start.js';
import { listVideos, resolveVideo } from '../videos.js';
import { FILM_ENGINE } from '../film/constants.js';
import { isWithin } from '../schema.js';
import { compileScore, encodeStereoWav, mulberry32, scoreToMidiTracks, STYLES, synthesizeScore } from './synth.js';
import { encodeMidi, findSoundfont, probeFluidsynth, renderMidiWithFluidsynth } from './midi.js';
import { masterAndMixSoundtrack } from './mix.js';

export const SOUNDTRACK_SCHEMA = 'video-remake.soundtrack@1';
const RENDERERS = new Set(['auto', 'dsp', 'fluidsynth']);

function invalid(message) {
    throw appError('INVALID_INPUT', message);
}

function round(value, digits = 3) {
    const scale = 10 ** digits;
    return Math.round(value * scale) / scale;
}

function rel(config, file) {
    return path.relative(config.workspace, file).split(path.sep).join('/');
}

async function readJsonFile(file, label) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') throw appError('NOT_FOUND', `找不到${label}: ${file}`);
        throw appError('INVALID_INPUT', `${label}不是有效的 JSON: ${file}`);
    }
}

function hashSeed(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0) || 1337;
}

async function resolveTargetPackage(config, slug, videoName) {
    const { production, dir } = await openProduction(config, slug);
    if (videoName !== undefined) {
        const pkg = await resolveVideo(config, slug, videoName);
        return { production, productionDir: dir, pkg };
    }
    const videos = await listVideos(dir);
    if (videos.length === 1) return { production, productionDir: dir, pkg: { production, productionDir: dir, ...videos[0] } };
    if (videos.length > 1) {
        invalid(`${slug} 有多个代码视频包，请用 --video 指定: ${videos.map(v => v.name).join(', ')}`);
    }
    return { production, productionDir: dir, pkg: null };
}

async function resolveListenBlueprint(config, production, { ref, from }) {
    if (from) {
        const file = path.resolve(config.workspace, from);
        if (!isWithin(config.workspace, file)) throw appError('ASSET_OUTSIDE_ROOT', '--from 必须位于工作区内。');
        const data = await readJsonFile(file, '音频分析文件');
        return { data, file, referenceId: data.referenceId || ref || null };
    }
    const refId = ref || production.referenceIds?.[0];
    if (!refId) throw appError('NOT_FOUND', '制作没有绑定参考视频，请用 --ref 或 --from 指定音频分析文件。');
    const catalog = await readCatalog(config.catalogPath);
    const reference = findReference(catalog, refId);
    if (!reference?.dir) throw appError('NOT_FOUND', `没有这条参考: ${refId}`);
    const refDir = path.resolve(config.workspace, reference.dir);
    if (!isWithin(path.resolve(config.workspace, 'references'), refDir)) {
        throw appError('ASSET_OUTSIDE_ROOT', '参考目录越出 references。');
    }
    const audioFile = path.join(refDir, 'listen', 'audio.json');
    try {
        const data = await readJsonFile(audioFile, '参考音频分析');
        return { data, file: audioFile, referenceId: reference.id };
    } catch (error) {
        if (error.code === 'NOT_FOUND') {
            throw appError('NOT_FOUND', `参考 ${reference.id} 尚未分析配乐。请先运行: remake reference:listen ${reference.id}`);
        }
        throw error;
    }
}

function adaptSectionsToDuration(rawSections, sourceDuration, targetDuration) {
    if (!Array.isArray(rawSections) || !rawSections.length) {
        return [{
            name: 'main1',
            role: 'drop',
            start: 0,
            end: round(targetDuration, 3),
            energy: 0.75,
            drums: true,
            bass: true,
            pad: true,
            lead: true,
        }];
    }
    const scale = sourceDuration > 0 && Math.abs(targetDuration - sourceDuration) > 0.25
        ? targetDuration / sourceDuration
        : 1;
    const out = [];
    for (let i = 0; i < rawSections.length; i += 1) {
        const sec = rawSections[i];
        const start = round(Math.min(targetDuration, (Number(sec.start) || 0) * scale), 3);
        const end = i === rawSections.length - 1
            ? round(targetDuration, 3)
            : round(Math.min(targetDuration, (Number(sec.end) || targetDuration) * scale), 3);
        if (end - start < 0.15) continue;
        const hasDrums = Boolean(sec.hasDrums ?? sec.drums ?? (sec.role !== 'intro' && sec.role !== 'break'));
        out.push({
            name: sec.name || `${sec.role || 'section'}${i + 1}`,
            role: sec.role || (hasDrums ? 'groove' : 'intro'),
            start,
            end,
            energy: round(Number(sec.energy ?? (hasDrums ? 0.7 : 0.25)), 3),
            drums: hasDrums,
            bass: hasDrums || sec.role === 'intro',
            pad: true,
            lead: hasDrums && (sec.role === 'drop' || Number(sec.energy ?? 0) >= 0.45),
        });
    }
    if (out.length) out[out.length - 1].end = round(targetDuration, 3);
    return out;
}

function buildBeatList(bpm, duration, anchor = 0) {
    const period = 60 / bpm;
    let first = anchor % period;
    if (first < 0) first += period;
    const beats = [];
    for (let t = first; t <= duration - 0.01; t += period) beats.push(round(t, 3));
    return beats;
}

export function buildSoundtrackBlueprint(listenData, {
    slug,
    seed,
    style,
    bpm,
    key,
    scale,
    duration,
    fps = 30,
    referenceId = null,
} = {}) {
    const resolvedSeed = seed !== undefined ? Number(seed) : hashSeed(`${slug || 'remake'}:${referenceId || ''}:v1`);
    if (!Number.isInteger(resolvedSeed) || resolvedSeed < 0) invalid('--seed 必须是非负整数。');

    const chosenStyle = style || listenData.style || 'slap-house';
    if (!STYLES.has(chosenStyle)) {
        invalid(`不支持的风格 ${chosenStyle}。可选: ${[...STYLES].join(', ')}`);
    }

    const chosenBpm = bpm !== undefined ? Number(bpm) : Number(listenData.bpm || 120);
    if (!Number.isFinite(chosenBpm) || chosenBpm < 55 || chosenBpm > 190) invalid('--bpm 必须在 55 到 190 之间。');

    const sourceDuration = Number(listenData.duration || 10);
    const chosenDuration = duration !== undefined ? Number(duration) : sourceDuration;
    if (!Number.isFinite(chosenDuration) || chosenDuration <= 0 || chosenDuration > 3600) {
        invalid('--duration 必须是 0 到 3600 之间的正数。');
    }

    const chosenKey = key || listenData.key || 'F';
    const chosenScale = scale || listenData.scale || 'minor';
    const sections = adaptSectionsToDuration(listenData.sections, sourceDuration, chosenDuration);
    const dropSection = sections.find(s => s.role === 'drop' && s.start > 0.2);
    const beatAnchor = dropSection ? dropSection.start : (listenData.beats?.[0] ?? 0);
    const beats = buildBeatList(chosenBpm, chosenDuration, beatAnchor);

    // Align downbeats to drop beat when available.
    let phase = 0;
    if (dropSection && beats.length >= 4) {
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < beats.length; i += 1) {
            const d = Math.abs(beats[i] - dropSection.start);
            if (d < bestDist) { bestDist = d; bestIdx = i; }
        }
        phase = bestIdx % 4;
    }
    const downbeats = beats.filter((_, idx) => idx % 4 === phase);

    const rng = mulberry32(resolvedSeed);
    const rawDegrees = (Array.isArray(listenData.chordDegrees) ? listenData.chordDegrees : [])
        .filter(deg => deg && !deg.includes('°'));
    const tonic = chosenScale === 'major' ? 'I' : 'i';
    const distinctNonTonic = new Set(rawDegrees.filter(deg => deg !== tonic));
    let chordDegrees;
    if (rawDegrees.length < 2 || distinctNonTonic.size === 0) {
        chordDegrees = chosenScale === 'major'
            ? (rng() < 0.5 ? ['I', 'V', 'vi', 'IV'] : ['I', 'IV', 'vi', 'V'])
            : (rng() < 0.5 ? ['i', 'i', 'VI', 'VII'] : ['i', 'VI', 'iv', 'VII']);
    } else {
        chordDegrees = rawDegrees[0] === tonic ? rawDegrees : [tonic, ...rawDegrees.slice(1)];
    }

    const hitPoints = sections
        .filter(sec => sec.start > 0.15)
        .map(sec => ({
            time: sec.start,
            kind: sec.role === 'drop' ? 'drop' : 'phrase',
            label: sec.name,
            energy: sec.energy,
        }));

    return {
        schema: SOUNDTRACK_SCHEMA,
        seed: resolvedSeed,
        referenceId: referenceId || listenData.referenceId || null,
        duration: round(chosenDuration, 3),
        fps,
        bpm: round(chosenBpm, 2),
        timeSignature: Number(listenData.timeSignature) || 4,
        key: chosenKey,
        scale: chosenScale,
        style: chosenStyle,
        chordDegrees,
        timbre: {
            brightness: round(Number(listenData.timbre?.brightness ?? 0.7), 3),
            bassRatio: round(Number(listenData.timbre?.bassRatio ?? 0.65), 3),
            stereoWidth: round(Number(listenData.timbre?.stereoWidth ?? 0.35), 3),
        },
        dropTime: dropSection ? dropSection.start : null,
        beats,
        downbeats,
        sections,
        hitPoints,
        mixing: {
            targetLufs: -14,
            voiceEqCutDb: -3,
            musicBaseGain: 0.78,
        },
    };
}

/**
 * Keep film.json synchronized with soundtrack.json (音画同源) without altering film.json's
 * integer-frame duration contract.
 */
export async function syncFilmJsonWithSoundtrack(pkgDir, blueprint, { wavRelative = 'assets/soundtrack.wav' } = {}) {
    const filmPath = path.join(pkgDir, 'film.json');
    let film;
    try { film = JSON.parse(await fs.readFile(filmPath, 'utf8')); }
    catch { return false; }

    const maxTime = Number(film.duration) || blueprint.duration;
    const namedBeats = [];
    for (const sec of blueprint.sections || []) {
        const at = round(Math.min(maxTime, Math.max(0, sec.start)), 3);
        namedBeats.push({
            name: sec.name,
            role: sec.role,
            at,
            end: round(Math.min(maxTime, sec.end), 3),
            energy: sec.energy,
        });
    }
    if (!namedBeats.length) namedBeats.push({ name: 'start', role: 'intro', at: 0 });

    const updated = {
        ...film,
        bpm: blueprint.bpm,
        key: `${blueprint.key} ${blueprint.scale}`,
        style: blueprint.style,
        dropTime: blueprint.dropTime !== null && blueprint.dropTime <= maxTime ? blueprint.dropTime : null,
        beats: namedBeats,
        beatTimes: (blueprint.beats || []).filter(t => t <= maxTime),
        downbeats: (blueprint.downbeats || []).filter(t => t <= maxTime),
        soundtrack: {
            file: 'soundtrack.json',
            wav: wavRelative,
            seed: blueprint.seed,
        },
    };
    await fs.writeFile(filmPath, `${JSON.stringify(updated, null, 2)}\n`);
    return true;
}

export async function designSoundtrack(config, {
    slug,
    video,
    ref,
    from,
    seed,
    style,
    bpm,
    key,
    scale,
    duration,
    force = false,
} = {}) {
    if (!slug) invalid('soundtrack:design 需要一个制作 slug。');
    const { production, productionDir, pkg } = await resolveTargetPackage(config, slug, video);
    const { data: listenData, file: listenFile, referenceId } = await resolveListenBlueprint(config, production, { ref, from });

    // Match package frame duration if targeting a package and --duration wasn't overridden.
    let targetDuration = duration !== undefined ? Number(duration) : undefined;
    let targetFps = 30;
    if (pkg) {
        const frame = pkg.manifest.frame;
        if (frame?.frames && frame?.fps) {
            targetFps = frame.fps;
            if (targetDuration === undefined) targetDuration = round(frame.frames / frame.fps, 3);
        }
    }

    const blueprint = buildSoundtrackBlueprint(listenData, {
        slug,
        seed,
        style,
        bpm,
        key,
        scale,
        duration: targetDuration,
        fps: targetFps,
        referenceId,
    });

    const outPath = pkg
        ? path.join(pkg.dir, 'soundtrack.json')
        : path.join(productionDir, 'assets', 'audio', 'soundtrack.json');

    if (!force) {
        try {
            await fs.lstat(outPath);
            throw appError('ALREADY_EXISTS', `配乐蓝图已存在: ${rel(config, outPath)}（加 --force 覆盖）。`);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(blueprint, null, 2)}\n`);

    let syncedFilm = false;
    if (pkg && pkg.manifest.engine === FILM_ENGINE) {
        syncedFilm = await syncFilmJsonWithSoundtrack(pkg.dir, blueprint);
    }

    return {
        command: 'soundtrack:design',
        slug,
        video: pkg?.name || null,
        referenceId,
        sourceListen: rel(config, listenFile),
        file: rel(config, outPath),
        syncedFilm,
        seed: blueprint.seed,
        bpm: blueprint.bpm,
        key: `${blueprint.key} ${blueprint.scale}`,
        style: blueprint.style,
        duration: blueprint.duration,
        dropTime: blueprint.dropTime,
        chordDegrees: blueprint.chordDegrees,
        sectionCount: blueprint.sections.length,
        next: pkg
            ? `运行 remake soundtrack:render ${slug} --video ${pkg.name} 合成配乐 WAV 并回写实时包络。`
            : `运行 remake soundtrack:render ${slug} 合成配乐 WAV。`,
    };
}

export async function renderSoundtrack(config, {
    slug,
    video,
    from,
    voice,
    out,
    renderer = 'auto',
    soundfont,
    master = true,
    force = false,
} = {}, deps = {}) {
    if (!slug) invalid('soundtrack:render 需要一个制作 slug。');
    if (!RENDERERS.has(renderer)) invalid('--renderer 必须是 auto、dsp 或 fluidsynth。');

    const { productionDir, pkg } = await resolveTargetPackage(config, slug, video);
    const blueprintPath = from
        ? path.resolve(config.workspace, from)
        : pkg
            ? path.join(pkg.dir, 'soundtrack.json')
            : path.join(productionDir, 'assets', 'audio', 'soundtrack.json');

    if (!isWithin(config.workspace, blueprintPath)) throw appError('ASSET_OUTSIDE_ROOT', '--from 必须位于工作区内。');
    const blueprint = await readJsonFile(blueprintPath, 'soundtrack.json');
    if (blueprint?.schema !== SOUNDTRACK_SCHEMA) {
        invalid(`不支持的 soundtrack.json schema: ${blueprint?.schema || '缺失'}`);
    }

    let voicePath = null;
    if (voice) {
        voicePath = path.resolve(config.workspace, voice);
        if (!isWithin(config.workspace, voicePath)) throw appError('ASSET_OUTSIDE_ROOT', '--voice 必须位于工作区内。');
        try {
            const stat = await fs.lstat(voicePath);
            if (stat.isSymbolicLink() || !stat.isFile()) invalid('--voice 必须是普通音频文件。');
        } catch (error) {
            if (error.code === 'INVALID_INPUT') throw error;
            throw appError('NOT_FOUND', `找不到口播文件: ${voice}`);
        }
    }

    const outPath = out
        ? path.resolve(config.workspace, out)
        : pkg
            ? path.join(pkg.dir, 'assets', 'soundtrack.wav')
            : path.join(productionDir, 'assets', 'audio', 'soundtrack.wav');

    if (!isWithin(config.workspace, outPath)) throw appError('ASSET_OUTSIDE_ROOT', '--out 必须位于工作区内。');
    if (out && !force) {
        try {
            await fs.lstat(outPath);
            throw appError('ALREADY_EXISTS', `输出文件已存在: ${out}（加 --force 覆盖）。`);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }

    const score = compileScore(blueprint);
    const synthResult = synthesizeScore(score, { sampleRate: 48000 });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-soundtrack-'));

    let chosenRenderer = 'dsp';
    let midiOutPath = null;
    const warnings = [];
    try {
        let rawMusicWav = path.join(tmpDir, 'raw-dsp.wav');
        await fs.writeFile(rawMusicWav, encodeStereoWav(synthResult.left, synthResult.right, synthResult.sampleRate));

        if (renderer === 'fluidsynth') {
            const hasFluid = await probeFluidsynth(deps);
            if (!hasFluid) {
                throw appError('SOUNDTRACK_FAILED', '未检测到 fluidsynth 命令。请先安装（如 brew install fluid-synth）或改用 --renderer dsp。');
            }
            const sf = await findSoundfont(soundfont, config.env || process.env);
            const midiBytes = encodeMidi(scoreToMidiTracks(score));
            const midiFile = path.join(tmpDir, 'score.mid');
            await fs.writeFile(midiFile, midiBytes);
            const fluidWav = path.join(tmpDir, 'fluid.wav');
            await renderMidiWithFluidsynth({ midiPath: midiFile, wavPath: fluidWav, soundfont: sf, sampleRate: 48000 }, deps);
            rawMusicWav = fluidWav;
            chosenRenderer = 'fluidsynth';
            if (pkg) {
                midiOutPath = path.join(pkg.dir, 'assets', 'soundtrack.mid');
                await fs.mkdir(path.dirname(midiOutPath), { recursive: true });
                await fs.writeFile(midiOutPath, midiBytes);
            }
        }

        await fs.mkdir(path.dirname(outPath), { recursive: true });
        let mastered = false;
        let ducked = false;
        if (master || voicePath) {
            try {
                const mixed = await masterAndMixSoundtrack({
                    musicWav: rawMusicWav,
                    voicePath,
                    outWav: outPath,
                    duration: blueprint.duration,
                    mixing: blueprint.mixing || {},
                }, deps);
                mastered = true;
                ducked = mixed.ducked;
            } catch (error) {
                if (voicePath) throw error;
                warnings.push(`ffmpeg 母带处理跳过，已输出直出 WAV：${error.message}`);
                await fs.copyFile(rawMusicWav, outPath);
            }
        } else {
            await fs.copyFile(rawMusicWav, outPath);
        }

        // Write exact rendered visual envelopes & onsets back into soundtrack.json so visuals
        // can call audioAt(soundtrack, t) with 100% accuracy.
        const updatedBlueprint = {
            ...blueprint,
            rendered: {
                renderer: chosenRenderer,
                wav: pkg ? path.relative(pkg.dir, outPath).split(path.sep).join('/') : rel(config, outPath),
                sampleRate: 48000,
                mastered,
                ducked,
            },
            onsets: synthResult.onsets,
            envelopes: synthResult.envelopes,
        };
        await fs.writeFile(blueprintPath, `${JSON.stringify(updatedBlueprint, null, 2)}\n`);

        const stat = await fs.stat(outPath);
        return {
            command: 'soundtrack:render',
            slug,
            video: pkg?.name || null,
            blueprint: rel(config, blueprintPath),
            out: rel(config, outPath),
            ...(midiOutPath ? { midi: rel(config, midiOutPath) } : {}),
            renderer: chosenRenderer,
            mastered,
            ducked,
            duration: blueprint.duration,
            bpm: blueprint.bpm,
            style: blueprint.style,
            bytes: stat.size,
            onsetCounts: {
                kick: synthResult.onsets.kick.length,
                snare: synthResult.onsets.snare.length,
                hat: synthResult.onsets.hat.length,
                hit: synthResult.onsets.hit.length,
            },
            warnings,
        };
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
}
