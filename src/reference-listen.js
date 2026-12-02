// Read-only reference audio analyzer (`reference:listen`).
// Mirrors `reference:look`'s safety guarantees: never copies or modifies the source video,
// never mutates SOURCE.json or catalog.json, validates path containment and symlinks,
// and atomically publishes listen/{audio.json, summary.md, qa.svg}.

import fs from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appError } from './errors.js';
import { findReference } from './catalog.js';
import { readReferenceCatalog, readReferenceSource } from './references.js';
import { isWithin } from './schema.js';
import { analyzePcmStereo, inferStyle, renderAudioSummary, renderQaSvg, round } from './audio/dsp.js';

const execFileAsync = promisify(execFile);
const PYTHON_ANALYZER = fileURLToPath(new URL('../scripts/audio-listen.py', import.meta.url));
const DECODE_SAMPLE_RATE = 22050;
const DECODE_CHANNELS = 2;
const BACKENDS = new Set(['auto', 'node', 'python']);

function invalid(message) {
    throw appError('INVALID_INPUT', message);
}

function parseClock(value, name) {
    if (typeof value !== 'string' || !value.trim()) invalid(`${name} 必须是秒数或时间码。`);
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) return round(Number(text), 3);
    const match = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
    if (!match) invalid(`${name} 必须是秒数或 MM:SS、HH:MM:SS。`);
    const hours = match[1] ? Number(match[1]) : 0;
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (minutes > 59 || seconds >= 60) invalid(`${name} 的分和秒必须小于 60。`);
    return round(hours * 3600 + minutes * 60 + seconds, 3);
}

function assertInside(time, duration, name) {
    if (time < 0 || time > duration) invalid(`${name} 超出原片时长。`);
    return time;
}

async function readableVideo(file) {
    try {
        await fs.access(file, constants.R_OK);
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size === 0) throw new Error();
        return stat;
    } catch (error) {
        if (error.code === 'SOURCE_ASSET_MISSING') throw error;
        throw appError('SOURCE_ASSET_MISSING', '原片不存在、为空或不可读取。');
    }
}

async function probeAudio(file, deps) {
    try {
        if (deps.probe) return await deps.probe(file);
        const { stdout } = await execFileAsync('ffprobe', [
            '-v', 'error',
            '-show_entries', 'format=duration:stream=codec_type,sample_rate,channels',
            '-of', 'json',
            file,
        ], { maxBuffer: 1024 * 1024 });
        const data = JSON.parse(stdout);
        const audio = (data.streams || []).find(stream => stream.codec_type === 'audio');
        return {
            duration: round(Number(data.format?.duration), 3),
            hasAudio: Boolean(audio),
            sampleRate: audio?.sample_rate ? Number(audio.sample_rate) : null,
            channels: audio?.channels ? Number(audio.channels) : null,
        };
    } catch (error) {
        if (error.code === 'LISTEN_FAILED') throw error;
        throw appError('LISTEN_FAILED', `无法探测原片音轨: ${error.message}`);
    }
}

async function fileHash(file, deps) {
    if (deps.hashFile) return deps.hashFile(file);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

async function referenceDirectory(config, reference) {
    const root = path.resolve(config.workspace, 'references');
    if (typeof reference.dir !== 'string' || !reference.dir.trim()) {
        throw appError('SOURCE_PROTOCOL', '参考记录缺少目录。');
    }
    const dir = path.resolve(config.workspace, reference.dir);
    if (!isWithin(root, dir)) throw appError('ASSET_OUTSIDE_ROOT', '参考记录目录越出 references。');
    let stat;
    try { stat = await fs.lstat(dir); }
    catch { throw appError('SOURCE_UNAVAILABLE', `无法读取参考记录 ${reference.id} 的目录。`); }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw appError('ASSET_OUTSIDE_ROOT', '参考记录目录不能是软链接。');
    const real = await fs.realpath(dir);
    const workspace = await fs.realpath(config.workspace);
    if (!isWithin(workspace, real) || !isWithin(path.resolve(workspace, 'references'), real)) {
        throw appError('ASSET_OUTSIDE_ROOT', '参考记录目录越出 references。');
    }
    return real;
}

async function decodePcm(file, { start, end }, deps) {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', file);
    if (end !== null && end > start) args.push('-t', String(round(end - start, 3)));
    args.push('-vn', '-ac', String(DECODE_CHANNELS), '-ar', String(DECODE_SAMPLE_RATE), '-f', 'f32le', 'pipe:1');

    if (deps.decodePcm) {
        return deps.decodePcm(file, { start, end, sampleRate: DECODE_SAMPLE_RATE, channels: DECODE_CHANNELS, args });
    }
    try {
        const { stdout } = await execFileAsync('ffmpeg', args, {
            encoding: 'buffer',
            maxBuffer: 256 * 1024 * 1024,
        });
        const alignedBytes = stdout.byteLength - (stdout.byteLength % 4);
        const copy = new ArrayBuffer(alignedBytes);
        new Uint8Array(copy).set(stdout.subarray(0, alignedBytes));
        return {
            samples: new Float32Array(copy),
            sampleRate: DECODE_SAMPLE_RATE,
            channels: DECODE_CHANNELS,
        };
    } catch (error) {
        throw appError('LISTEN_FAILED', `ffmpeg 解码音频失败: ${String(error.stderr || error.message).trim().slice(-800)}`);
    }
}

async function detectPythonMir(deps) {
    if (deps.detectPythonMir) return deps.detectPythonMir();
    try {
        await execFileAsync('python3', ['-c', 'import librosa, scipy, numpy, soundfile'], { timeout: 5000 });
        return { ready: true, command: 'python3', args: [PYTHON_ANALYZER] };
    } catch {
        return { ready: false };
    }
}

async function runPythonAnalyzer(file, { start, end }, runner, deps) {
    const cliArgs = [...runner.args, '--input', file, '--start', String(start), '--end', String(end)];
    if (deps.runPythonAnalyzer) {
        return deps.runPythonAnalyzer(runner.command, cliArgs);
    }
    try {
        const { stdout } = await execFileAsync(runner.command, cliArgs, { maxBuffer: 64 * 1024 * 1024, timeout: 600000 });
        return JSON.parse(String(stdout));
    } catch (error) {
        throw appError('LISTEN_FAILED', `Python 音频分析失败: ${String(error.stderr || error.message).trim().slice(-800)}`);
    }
}

function hydratePythonSections(pyData) {
    // Ensure Python backend output carries the same section/hitPoint/vocalWindow/style fields.
    const duration = Number(pyData.duration || 0);
    const fps = pyData.fps || 100;
    const rms = pyData.features?.rms || [];
    const low = pyData.features?.low || [];
    const high = pyData.features?.high || [];
    const vocal = pyData.features?.vocal || [];
    const downbeats = pyData.downbeats || [];
    const beats = pyData.beats || [];
    const avg = (arr, t0, t1) => {
        const a = Math.max(0, Math.floor(t0 * fps));
        const b = Math.min(arr.length, Math.max(a + 1, Math.ceil(t1 * fps)));
        let sum = 0;
        for (let i = a; i < b; i += 1) sum += arr[i];
        return sum / Math.max(1, b - a);
    };
    const anchors = downbeats.length >= 2 ? [...downbeats] : [0];
    if (anchors[0] > 0.35) anchors.unshift(0);
    if (duration - anchors.at(-1) > 0.4) anchors.push(round(duration, 3));
    else anchors[anchors.length - 1] = round(duration, 3);

    const sections = pyData.sections?.length ? pyData.sections : [];
    if (!sections.length) {
        for (let i = 0; i < anchors.length - 1; i += 1) {
            const start = anchors[i];
            const end = anchors[i + 1];
            const energy = round(avg(rms, start, end), 3);
            const bass = round(avg(low, start, end), 3);
            const brightness = round(avg(high, start, end), 3);
            const kicks = (pyData.onsets?.kick || []).filter(([t]) => t >= start && t < end).length;
            const snares = (pyData.onsets?.snare || []).filter(([t]) => t >= start && t < end).length;
            const hasDrums = kicks >= 1;
            const role = i === 0 && energy < 0.55 ? 'intro' : energy >= 0.65 && hasDrums ? 'drop' : hasDrums ? 'groove' : 'break';
            sections.push({ name: `${role}${i + 1}`, role, start, end, energy, bass, brightness, hasDrums, kickCount: kicks, snareCount: snares });
        }
    }
    const drop = sections.find(s => s.role === 'drop' && s.start > 0.3)?.start ?? null;
    const hitPoints = pyData.hitPoints || sections.filter(s => s.start > 0.2).map(s => ({
        time: s.start, kind: s.role === 'drop' ? 'drop' : 'phrase', energy: s.energy, label: s.name,
    }));
    const vocalWindows = pyData.vocalWindows || [];
    if (!vocalWindows.length && vocal.length) {
        let open = null;
        for (let i = 0; i < vocal.length; i += 1) {
            const active = vocal[i] > 0.28;
            const t = i / fps;
            if (active && open === null) open = t;
            else if (!active && open !== null) {
                if (t - open >= 0.25) vocalWindows.push({ start: round(open, 3), end: round(t, 3) });
                open = null;
            }
        }
        if (open !== null && (vocal.length - 1) / fps - open >= 0.25) {
            vocalWindows.push({ start: round(open, 3), end: round((vocal.length - 1) / fps, 3) });
        }
    }
    const style = pyData.style || inferStyle({
        bpm: pyData.bpm || 120,
        energy: pyData.timbre?.avgEnergy ?? 0.5,
        brightness: pyData.timbre?.brightness ?? 0.5,
        drumDensity: pyData.timbre?.drumDensity ?? 1.5,
        bassRatio: pyData.timbre?.bassRatio ?? 0.5,
        hasDrop: drop !== null,
    });
    return { ...pyData, beats, downbeats, dropTime: drop, sections, hitPoints, vocalWindows, style };
}

async function publishListen(refDir, staging) {
    const finalDir = path.join(refDir, 'listen');
    let stat;
    try { stat = await fs.lstat(finalDir); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat?.isSymbolicLink()) throw appError('SOURCE_ASSET_INVALID', 'listen 目录不能是软链接。');
    if (stat && !stat.isDirectory()) throw appError('SOURCE_ASSET_INVALID', 'listen 路径已被非目录占用。');
    const backup = path.join(refDir, `.listen-backup-${randomUUID()}`);
    let moved = false;
    try {
        if (stat) {
            await fs.rename(finalDir, backup);
            moved = true;
        }
        await fs.rename(staging, finalDir);
        if (moved) await fs.rm(backup, { recursive: true, force: true });
    } catch (error) {
        if (moved) {
            await fs.rm(finalDir, { recursive: true, force: true }).catch(() => {});
            await fs.rename(backup, finalDir).catch(() => {});
        }
        throw error;
    }
}

export async function listenReference(config, { id, start, end, backend = 'auto' } = {}, deps = {}) {
    if (typeof id !== 'string' || !id.trim()) invalid('reference:listen 需要一个参考 ID。');
    if (!BACKENDS.has(backend)) invalid('--backend 必须是 auto、node 或 python。');

    const catalog = await readReferenceCatalog(config);
    const reference = findReference(catalog, id);
    if (!reference) throw appError('NOT_FOUND', `没有这条参考: ${id}`);
    const source = await readReferenceSource(config, reference);
    const refDir = await referenceDirectory(config, reference);
    const stat = await readableVideo(source.videoPath);
    const probed = await probeAudio(source.videoPath, deps);
    if (!Number.isFinite(probed.duration) || probed.duration <= 0) {
        throw appError('LISTEN_FAILED', '无法读取原片时长。');
    }
    if (probed.hasAudio === false) {
        throw appError('LISTEN_FAILED', '参考原片没有音轨，无法分析配乐。');
    }

    const rangeStart = start === undefined ? 0 : assertInside(parseClock(start, '--start'), probed.duration, '--start');
    const rangeEnd = end === undefined ? probed.duration : assertInside(parseClock(end, '--end'), probed.duration, '--end');
    if (rangeEnd <= rangeStart) invalid('--end 必须晚于 --start。');

    const recorded = typeof source.sha256 === 'string' && /^[a-f0-9]{64}$/.test(source.sha256) ? source.sha256 : '';
    const sha256 = recorded && Number(source.bytes) === stat.size
        ? recorded
        : await fileHash(source.videoPath, deps);

    const warnings = [];
    let chosenBackend = 'node';
    let analysis;

    if (backend === 'python') {
        const py = await detectPythonMir(deps);
        const runner = py.ready ? py : { command: 'uv', args: ['run', PYTHON_ANALYZER] };
        const raw = await runPythonAnalyzer(source.videoPath, { start: rangeStart, end: rangeEnd }, runner, deps);
        analysis = hydratePythonSections(raw);
        chosenBackend = analysis.stemsUsed ? 'python-demucs' : 'python-librosa';
    } else if (backend === 'auto') {
        const py = await detectPythonMir(deps);
        if (py.ready && deps.preferPython !== false) {
            try {
                const raw = await runPythonAnalyzer(source.videoPath, { start: rangeStart, end: rangeEnd }, py, deps);
                analysis = hydratePythonSections(raw);
                chosenBackend = analysis.stemsUsed ? 'python-demucs' : 'python-librosa';
            } catch (error) {
                warnings.push(`Python 音频分析失败，已回退到内置 Node DSP：${error.message}`);
            }
        }
    }

    if (!analysis) {
        const pcm = await decodePcm(source.videoPath, { start: rangeStart, end: rangeEnd }, deps);
        if (!pcm?.samples?.length) throw appError('LISTEN_FAILED', '未能解码出有效音频采样。');
        analysis = analyzePcmStereo(pcm.samples, {
            sampleRate: pcm.sampleRate || DECODE_SAMPLE_RATE,
            channels: pcm.channels || DECODE_CHANNELS,
            duration: round(rangeEnd - rangeStart, 3),
        });
        chosenBackend = 'node';
    }

    const document = {
        schema: 'video-remake.reference-listen@1',
        referenceId: reference.id,
        videoPath: source.videoPath,
        sha256,
        bytes: stat.size,
        backend: chosenBackend,
        range: { start: rangeStart, end: rangeEnd },
        sourceAudio: {
            sampleRate: probed.sampleRate ?? null,
            channels: probed.channels ?? null,
        },
        ...analysis,
        warnings,
    };

    const summary = renderAudioSummary(document, {
        referenceId: reference.id,
        backend: chosenBackend,
        range: document.range,
    });
    const qaSvg = renderQaSvg(document, {
        title: `${reference.id} · Audio QA (${chosenBackend})`,
    });

    const staging = path.join(refDir, `.listen-staging-${randomUUID()}`);
    let published = false;
    try {
        await fs.mkdir(staging, { recursive: true });
        await fs.writeFile(path.join(staging, 'audio.json'), `${JSON.stringify(document, null, 2)}\n`);
        await fs.writeFile(path.join(staging, 'summary.md'), summary);
        await fs.writeFile(path.join(staging, 'qa.svg'), qaSvg);
        await publishListen(refDir, staging);
        published = true;
    } finally {
        if (!published) await fs.rm(staging, { recursive: true, force: true });
    }

    const relativeDir = path.relative(config.workspace, path.join(refDir, 'listen')).split(path.sep).join('/');
    return {
        command: 'reference:listen',
        referenceId: reference.id,
        backend: chosenBackend,
        dir: relativeDir,
        audioJson: `${relativeDir}/audio.json`,
        summary: `${relativeDir}/summary.md`,
        qaSvg: `${relativeDir}/qa.svg`,
        range: document.range,
        duration: document.duration,
        bpm: document.bpm,
        key: `${document.key} ${document.scale}`,
        style: document.style,
        beatCount: document.beats.length,
        downbeatCount: document.downbeats.length,
        sectionCount: document.sections.length,
        dropTime: document.dropTime,
        chordDegrees: document.chordDegrees,
        warnings,
        next: '查看 listen/summary.md 和 listen/qa.svg 核对节拍与段落，然后用 soundtrack:design <slug> 生成同气质的原创 soundtrack.json。',
    };
}
