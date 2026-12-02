// Zero-dependency Standard MIDI File (SMF Format 1) encoder and optional FluidSynth bridge.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appError } from '../errors.js';

const execFileAsync = promisify(execFile);

function defaultSoundfonts(env = process.env) {
    const brewPrefix = typeof env?.HOMEBREW_PREFIX === 'string' && env.HOMEBREW_PREFIX.trim()
        ? env.HOMEBREW_PREFIX.trim()
        : null;
    return [
        ...(brewPrefix ? [path.join(brewPrefix, 'share/soundfonts/default.sf2')] : []),
        '/opt/homebrew/share/soundfonts/default.sf2',
        path.join(os.homedir(), 'homebrew/share/soundfonts/default.sf2'),
        '/usr/local/share/soundfonts/default.sf2',
        '/usr/share/sounds/sf2/FluidR3_GM.sf2',
        '/usr/share/sounds/sf2/GeneralUser_GS.sf2',
        '/System/Library/Components/CoreAudio.component/Contents/Resources/gs_instruments.dls',
    ];
}

function vlq(value) {
    let v = Math.max(0, Math.floor(value));
    const bytes = [v & 0x7f];
    while ((v >>= 7) > 0) bytes.push((v & 0x7f) | 0x80);
    return bytes.reverse();
}

function u16(value) {
    return [(value >> 8) & 0xff, value & 0xff];
}

function u32(value) {
    return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function encodeTrack(events) {
    const sorted = [...events].sort((a, b) => a.tick - b.tick || (a.order ?? 0) - (b.order ?? 0));
    const data = [];
    let lastTick = 0;
    for (const event of sorted) {
        const tick = Math.max(lastTick, Math.round(event.tick));
        data.push(...vlq(tick - lastTick), ...event.bytes);
        lastTick = tick;
    }
    // End of Track meta event.
    data.push(0x00, 0xff, 0x2f, 0x00);
    return [0x4d, 0x54, 0x72, 0x6b, ...u32(data.length), ...data];
}

/**
 * Encode a structured multi-track score into a valid Standard MIDI File (Format 1).
 * score: { bpm, timeSignature?, tracks: [{ channel, program?, notes: [{ startSec, durationSec, midi, velocity }] }] }
 */
export function encodeMidi(score) {
    const ticksPerBeat = 480;
    const bpm = Math.max(30, Math.min(300, Number(score.bpm) || 120));
    const mpqn = Math.round(60_000_000 / bpm);
    const secToTick = (sec) => Math.max(0, Math.round((sec * bpm / 60) * ticksPerBeat));

    const metaTrack = encodeTrack([
        { tick: 0, order: 0, bytes: [0xff, 0x51, 0x03, (mpqn >> 16) & 0xff, (mpqn >> 8) & 0xff, mpqn & 0xff] },
        { tick: 0, order: 1, bytes: [0xff, 0x58, 0x04, Number(score.timeSignature) || 4, 2, 24, 8] },
    ]);

    const tracks = [metaTrack];
    for (const track of score.tracks || []) {
        const ch = Math.max(0, Math.min(15, Number(track.channel) || 0));
        const events = [];
        if (typeof track.program === 'number' && ch !== 9) {
            events.push({ tick: 0, order: 0, bytes: [0xc0 | ch, track.program & 0x7f] });
        }
        for (const note of track.notes || []) {
            const pitch = Math.max(0, Math.min(127, Math.round(note.midi)));
            const vel = Math.max(1, Math.min(127, Math.round((note.velocity ?? 0.8) * 127)));
            const startTick = secToTick(note.startSec);
            const endTick = Math.max(startTick + 1, secToTick(note.startSec + Math.max(0.03, note.durationSec)));
            events.push({ tick: startTick, order: 2, bytes: [0x90 | ch, pitch, vel] });
            events.push({ tick: endTick, order: 1, bytes: [0x80 | ch, pitch, 0] });
        }
        tracks.push(encodeTrack(events));
    }

    const header = [
        0x4d, 0x54, 0x68, 0x64,
        ...u32(6),
        ...u16(1),
        ...u16(tracks.length),
        ...u16(ticksPerBeat),
    ];
    const total = header.length + tracks.reduce((sum, item) => sum + item.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    out.set(header, offset);
    offset += header.length;
    for (const track of tracks) {
        out.set(track, offset);
        offset += track.length;
    }
    return out;
}

export async function findSoundfont(explicit, env = process.env) {
    const candidates = [explicit, env?.VIDEO_REMAKE_SOUNDFONT, ...defaultSoundfonts(env)].filter(Boolean);
    for (const candidate of candidates) {
        try {
            const stat = await fs.stat(candidate);
            if (stat.isFile() && stat.size > 0) return candidate;
        } catch {
            // Try next candidate.
        }
    }
    return null;
}

export async function probeFluidsynth(deps = {}) {
    if (deps.probeFluidsynth) return deps.probeFluidsynth();
    try {
        await execFileAsync('fluidsynth', ['--version'], { timeout: 5000 });
        return true;
    } catch {
        return false;
    }
}

export async function renderMidiWithFluidsynth({ midiPath, wavPath, soundfont, sampleRate = 48000 }, deps = {}) {
    if (!soundfont) {
        throw appError('SOUNDTRACK_FAILED', '未找到可用的 SoundFont（.sf2 / .dls）。请用 --soundfont 指定或改用内置 --renderer dsp。');
    }
    const args = ['-ni', '-g', '0.85', '-F', wavPath, '-r', String(sampleRate), soundfont, midiPath];
    if (deps.runFluidsynth) {
        await deps.runFluidsynth(args, { midiPath, wavPath, soundfont, sampleRate });
        return;
    }
    try {
        await execFileAsync('fluidsynth', args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    } catch (error) {
        throw appError('SOUNDTRACK_FAILED', `fluidsynth 渲染失败: ${String(error.stderr || error.message).trim().slice(-600)}`);
    }
}
