// FFmpeg mastering and automatic voiceover sidechain-ducking mixer for soundtracks.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appError } from '../errors.js';

const execFileAsync = promisify(execFile);

export function buildVoiceDuckingFilter({ targetLufs = -14, voiceEqCutDb = -3, musicBaseGain = 0.78 } = {}) {
    const cut = Math.min(0, Math.max(-9, Number(voiceEqCutDb) || -3));
    const gain = Math.min(1, Math.max(0.15, Number(musicBaseGain) || 0.78));
    const lufs = Math.min(-8, Math.max(-24, Number(targetLufs) || -14));
    return [
        '[0:a]aformat=sample_rates=48000:channel_layouts=stereo,highpass=f=80,asplit=2[voice_mix][voice_sc]',
        `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,highpass=f=28,equalizer=f=2200:t=q:w=1.2:g=${cut},volume=${gain}[music_eq]`,
        '[music_eq][voice_sc]sidechaincompress=threshold=0.025:ratio=5:attack=15:release=220:makeup=1[music_duck]',
        `[voice_mix][music_duck]amix=inputs=2:duration=longest:normalize=0,loudnorm=I=${lufs}:TP=-1.5:LRA=11[out]`,
    ].join(';');
}

export function buildMasterFilter({ targetLufs = -14 } = {}) {
    const lufs = Math.min(-8, Math.max(-24, Number(targetLufs) || -14));
    return `aformat=sample_rates=48000:channel_layouts=stereo,highpass=f=28,acompressor=threshold=-14dB:ratio=2.4:attack=8:release=90:makeup=1.5,loudnorm=I=${lufs}:TP=-1.5:LRA=11`;
}

export async function masterAndMixSoundtrack({
    musicWav,
    voicePath = null,
    outWav,
    duration = null,
    mixing = {},
}, deps = {}) {
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (voicePath) {
        args.push('-i', voicePath, '-i', musicWav);
        args.push('-filter_complex', buildVoiceDuckingFilter(mixing), '-map', '[out]');
    } else {
        args.push('-i', musicWav);
        args.push('-af', buildMasterFilter(mixing));
    }
    if (Number.isFinite(duration) && duration > 0) args.push('-t', String(duration));
    args.push('-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', outWav);

    if (deps.runFfmpeg) {
        await deps.runFfmpeg(args);
        return { args, ducked: Boolean(voicePath) };
    }
    try {
        await execFileAsync('ffmpeg', args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
        return { args, ducked: Boolean(voicePath) };
    } catch (error) {
        throw appError('SOUNDTRACK_FAILED', `ffmpeg 配乐混音/母带处理失败: ${String(error.stderr || error.message).trim().slice(-600)}`);
    }
}
