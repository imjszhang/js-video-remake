// Pure-JavaScript DSP and MIR analysis for reference video soundtracks.
// Consumes stereo 32-bit float PCM decoded by ffmpeg and extracts tempo,
// beat/downbeat grids, drum onsets, 100 fps band envelopes, chroma/key/chords,
// automatic structural sections, hit points, vocal presence windows and QA SVG.

const TWO_PI = Math.PI * 2;
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

// Krumhansl-Schmuckler tonal key profiles (normalized).
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const MAJOR_DEGREES = [
    { offset: 0, quality: 'maj', roman: 'I' },
    { offset: 2, quality: 'min', roman: 'ii' },
    { offset: 4, quality: 'min', roman: 'iii' },
    { offset: 5, quality: 'maj', roman: 'IV' },
    { offset: 7, quality: 'maj', roman: 'V' },
    { offset: 9, quality: 'min', roman: 'vi' },
    { offset: 11, quality: 'dim', roman: 'vii°' },
];
const MINOR_DEGREES = [
    { offset: 0, quality: 'min', roman: 'i' },
    { offset: 2, quality: 'dim', roman: 'ii°' },
    { offset: 3, quality: 'maj', roman: 'III' },
    { offset: 5, quality: 'min', roman: 'iv' },
    { offset: 7, quality: 'min', roman: 'v' },
    { offset: 7, quality: 'maj', roman: 'V' },
    { offset: 8, quality: 'maj', roman: 'VI' },
    { offset: 10, quality: 'maj', roman: 'VII' },
];

export function round(value, digits = 3) {
    const scale = 10 ** digits;
    return Math.round(value * scale) / scale;
}

function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
}

function percentile(values, pct) {
    if (!values.length) return 0;
    const sorted = Float64Array.from(values).sort();
    const pos = clamp((pct / 100) * (sorted.length - 1), 0, sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function median(values) {
    return percentile(values, 50);
}

// In-place radix-2 Cooley-Tukey FFT. Length must be a power of 2.
export function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i += 1) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) {
            const tr = re[i]; re[i] = re[j]; re[j] = tr;
            const ti = im[i]; im[i] = im[j]; im[j] = ti;
        }
    }
    for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const angle = -TWO_PI / size;
        const wStepRe = Math.cos(angle);
        const wStepIm = Math.sin(angle);
        for (let start = 0; start < n; start += size) {
            let wRe = 1;
            let wIm = 0;
            for (let k = 0; k < half; k += 1) {
                const u = start + k;
                const v = u + half;
                const tRe = wRe * re[v] - wIm * im[v];
                const tIm = wRe * im[v] + wIm * re[v];
                re[v] = re[u] - tRe;
                im[v] = im[u] - tIm;
                re[u] += tRe;
                im[u] += tIm;
                const nextRe = wRe * wStepRe - wIm * wStepIm;
                wIm = wRe * wStepIm + wIm * wStepRe;
                wRe = nextRe;
            }
        }
    }
}

function hannWindow(size) {
    const win = new Float32Array(size);
    for (let i = 0; i < size; i += 1) win[i] = 0.5 * (1 - Math.cos((TWO_PI * i) / (size - 1)));
    return win;
}

// Second-order Butterworth biquad (RBJ cookbook), zero-phase via forward-backward pass.
function biquadCoefficients(type, freq, sampleRate, q = Math.SQRT1_2) {
    const w0 = TWO_PI * clamp(freq, 10, sampleRate * 0.48) / sampleRate;
    const cos = Math.cos(w0);
    const sin = Math.sin(w0);
    const alpha = sin / (2 * q);
    let b0; let b1; let b2;
    if (type === 'lowpass') {
        b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
    } else if (type === 'highpass') {
        b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
    } else {
        b0 = alpha; b1 = 0; b2 = -alpha;
    }
    const a0 = 1 + alpha;
    const a1 = -2 * cos;
    const a2 = 1 - alpha;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function biquadPass(input, c, reverse = false) {
    const n = input.length;
    const out = new Float32Array(n);
    let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
    if (!reverse) {
        for (let i = 0; i < n; i += 1) {
            const x0 = input[i];
            const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
            out[i] = y0;
            x2 = x1; x1 = x0; y2 = y1; y1 = y0;
        }
    } else {
        for (let i = n - 1; i >= 0; i -= 1) {
            const x0 = input[i];
            const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
            out[i] = y0;
            x2 = x1; x1 = x0; y2 = y1; y1 = y0;
        }
    }
    return out;
}

function filterBand(samples, sampleRate, lo, hi) {
    let signal = samples;
    if (lo) {
        const hp = biquadCoefficients('highpass', lo, sampleRate);
        signal = biquadPass(biquadPass(signal, hp, false), hp, true);
    }
    if (hi) {
        const lp = biquadCoefficients('lowpass', hi, sampleRate);
        signal = biquadPass(biquadPass(signal, lp, false), lp, true);
    }
    return signal;
}

function frameRms(samples, sampleRate, fps = 100, windowSec = 0.046) {
    const nFrames = Math.max(1, Math.ceil((samples.length / sampleRate) * fps));
    const win = Math.max(16, Math.round(windowSec * sampleRate));
    const half = win >> 1;
    const prefix = new Float64Array(samples.length + 1);
    for (let i = 0; i < samples.length; i += 1) prefix[i + 1] = prefix[i] + samples[i] * samples[i];
    const out = new Float64Array(nFrames);
    for (let f = 0; f < nFrames; f += 1) {
        const center = Math.round((f / fps) * sampleRate);
        const a = Math.max(0, center - half);
        const b = Math.min(samples.length, center + half);
        const count = Math.max(1, b - a);
        out[f] = Math.sqrt(Math.max(0, (prefix[b] - prefix[a]) / count));
    }
    return out;
}

function smoothEnvelope(values, fps = 100, attackSec = 0.010, releaseSec = 0.090) {
    const aa = Math.exp(-1 / Math.max(1e-4, attackSec * fps));
    const ar = Math.exp(-1 / Math.max(1e-4, releaseSec * fps));
    const out = new Float64Array(values.length);
    let state = 0;
    for (let i = 0; i < values.length; i += 1) {
        const v = values[i];
        const coeff = v > state ? aa : ar;
        state = coeff * state + (1 - coeff) * v;
        out[i] = state;
    }
    return out;
}

function normalize01(values, pct = 99) {
    const ref = percentile(values, pct);
    const denom = ref > 1e-9 ? ref : 1;
    const out = new Array(values.length);
    for (let i = 0; i < values.length; i += 1) out[i] = round(clamp(values[i] / denom, 0, 1), 4);
    return out;
}

function medianFilter1d(values, radius) {
    const n = values.length;
    const out = new Float64Array(n);
    const buf = [];
    for (let i = 0; i < n; i += 1) {
        buf.length = 0;
        const a = Math.max(0, i - radius);
        const b = Math.min(n - 1, i + radius);
        for (let j = a; j <= b; j += 1) buf.push(values[j]);
        buf.sort((x, y) => x - y);
        out[i] = buf[buf.length >> 1];
    }
    return out;
}

function movingAverage(values, radius) {
    const n = values.length;
    const out = new Float64Array(n);
    let sum = 0;
    let count = 0;
    for (let i = 0; i <= Math.min(n - 1, radius); i += 1) { sum += values[i]; count += 1; }
    for (let i = 0; i < n; i += 1) {
        out[i] = sum / Math.max(1, count);
        const remove = i - radius;
        if (remove >= 0) { sum -= values[remove]; count -= 1; }
        const add = i + radius + 1;
        if (add < n) { sum += values[add]; count += 1; }
    }
    return out;
}

function bandOnsets(samples, sampleRate, lo, hi, { winSec = 0.012, hopSec = 0.004, minGapSec = 0.12, relDb = 9 } = {}) {
    const filtered = filterBand(samples, sampleRate, lo, hi);
    const hop = Math.max(1, Math.round(hopSec * sampleRate));
    const win = Math.max(8, Math.round(winSec * sampleRate));
    const n = Math.max(1, Math.floor(filtered.length / hop));
    const prefix = new Float64Array(filtered.length + 1);
    for (let i = 0; i < filtered.length; i += 1) prefix[i + 1] = prefix[i] + filtered[i] * filtered[i];
    const db = new Float64Array(n);
    const half = win >> 1;
    for (let i = 0; i < n; i += 1) {
        const c = i * hop;
        const a = Math.max(0, c - half);
        const b = Math.min(filtered.length, c + half);
        const energy = (prefix[b] - prefix[a]) / Math.max(1, b - a);
        db[i] = 10 * Math.log10(energy + 1e-10);
    }
    const fps = sampleRate / hop;
    const lag = Math.max(1, Math.round(0.02 * fps));
    const rise = new Float64Array(n);
    for (let i = 0; i < n; i += 1) rise[i] = db[i] - db[Math.max(0, i - lag)];
    const diff = new Float64Array(n);
    for (let i = 1; i < n; i += 1) diff[i] = db[i] - db[i - 1];
    const smoothDiff = movingAverage(diff, 1);
    const floor = medianFilter1d(db, Math.max(1, Math.round(0.45 * fps)));
    const globalFloor = percentile(db, 95) - 26;
    const minDist = Math.max(1, Math.round(minGapSec * fps));

    // Peak pick on rise.
    const candidates = [];
    for (let i = 1; i < n - 1; i += 1) {
        if (rise[i] >= relDb && rise[i] >= rise[i - 1] && rise[i] >= rise[i + 1]) {
            const lookEnd = Math.min(n - 1, i + Math.round(0.03 * fps));
            let peakDb = db[i];
            for (let k = i; k <= lookEnd; k += 1) if (db[k] > peakDb) peakDb = db[k];
            if (peakDb < floor[i] + 3 || peakDb < globalFloor) continue;
            const start = Math.max(0, i - lag);
            let steepest = i;
            let bestSlope = -Infinity;
            for (let k = start; k <= i; k += 1) {
                if (smoothDiff[k] > bestSlope) { bestSlope = smoothDiff[k]; steepest = k; }
            }
            candidates.push({ index: steepest, time: steepest / fps, db: peakDb, rise: rise[i] });
        }
    }
    // Greedy suppression keeping stronger nearby onset.
    candidates.sort((a, b) => b.rise - a.rise);
    const kept = [];
    for (const item of candidates) {
        if (kept.every(existing => Math.abs(existing.index - item.index) >= minDist)) kept.push(item);
    }
    kept.sort((a, b) => a.time - b.time);
    return kept;
}

function normalizeStrengths(items) {
    if (!items.length) return [];
    const vals = items.map(item => item.db);
    const lo = percentile(vals, 5);
    const hi = percentile(vals, 95);
    const span = Math.max(1e-6, hi - lo);
    return items.map(item => [
        round(item.time, 3),
        round(clamp(((item.db - lo) / span) * 0.8 + 0.2, 0.05, 1), 3),
    ]);
}

function computeSpectrogramFeatures(mono, sampleRate, { fftSize = 2048, hopSize = 256 } = {}) {
    const win = hannWindow(fftSize);
    const nFrames = Math.max(1, Math.floor((mono.length - fftSize) / hopSize) + 1);
    const half = fftSize >> 1;
    const re = new Float64Array(fftSize);
    const im = new Float64Array(fftSize);
    const prevLog = new Float64Array(half + 1);
    const flux = new Float64Array(nFrames);
    const centroid = new Float64Array(nFrames);
    const chroma = Array.from({ length: nFrames }, () => new Float64Array(12));
    const binFreq = sampleRate / fftSize;

    // Precompute bin -> pitch class weights (65 Hz to 2400 Hz).
    const binPitch = new Int8Array(half + 1).fill(-1);
    const binWeight = new Float64Array(half + 1);
    for (let k = 1; k <= half; k += 1) {
        const freq = k * binFreq;
        if (freq < 65 || freq > 2400) continue;
        const midi = 69 + 12 * Math.log2(freq / 440);
        const nearest = Math.round(midi);
        const dist = Math.abs(midi - nearest);
        if (dist <= 0.45) {
            binPitch[k] = ((nearest % 12) + 12) % 12;
            binWeight[k] = Math.cos((dist / 0.45) * (Math.PI / 2)) ** 2;
        }
    }

    for (let f = 0; f < nFrames; f += 1) {
        const offset = f * hopSize;
        for (let i = 0; i < fftSize; i += 1) {
            re[i] = (mono[offset + i] || 0) * win[i];
            im[i] = 0;
        }
        fft(re, im);
        let frameFlux = 0;
        let weightedFreq = 0;
        let totalMag = 0;
        const frameChroma = chroma[f];
        for (let k = 1; k <= half; k += 1) {
            const mag = Math.hypot(re[k], im[k]);
            const logMag = Math.log1p(10 * mag);
            if (f > 0) {
                const delta = logMag - prevLog[k];
                if (delta > 0) frameFlux += delta;
            }
            prevLog[k] = logMag;
            weightedFreq += (k * binFreq) * mag;
            totalMag += mag;
            const pc = binPitch[k];
            if (pc >= 0) frameChroma[pc] += mag * mag * binWeight[k];
        }
        flux[f] = frameFlux;
        centroid[f] = totalMag > 1e-9 ? weightedFreq / totalMag : 0;
    }

    return { flux, centroid, chroma, hopFps: sampleRate / hopSize };
}

function fitBeatGrid(flux, hopFps, kickTimes, duration) {
    if (duration < 1.2 || flux.length < 16) {
        const bpm = 120;
        const period = 0.5;
        const beats = [];
        for (let t = 0; t < duration; t += period) beats.push(round(t, 3));
        const downbeats = beats.filter((_, idx) => idx % 4 === 0);
        return { bpm, period, offset: 0, beats, downbeats, confidence: 0 };
    }

    // Normalize onset strength with local mean subtraction (half-wave rectified).
    const meanLocal = movingAverage(flux, Math.max(2, Math.round(0.18 * hopFps)));
    const odf = new Float64Array(flux.length);
    for (let i = 0; i < flux.length; i += 1) odf[i] = Math.max(0, flux[i] - meanLocal[i]);
    const scale = percentile(odf, 99) || 1;
    for (let i = 0; i < odf.length; i += 1) odf[i] /= scale;

    // Combine onset flux with explicit kick impulses so beat grid locks tightly onto kick pulse.
    const combined = Float64Array.from(odf);
    for (const kt of kickTimes) {
        const idx = Math.round(kt * hopFps);
        for (let d = -2; d <= 2; d += 1) {
            const j = idx + d;
            if (j >= 0 && j < combined.length) combined[j] += 0.9 * Math.exp(-(d * d) / 1.6);
        }
    }

    // Autocorrelation over 68..176 BPM with Gaussian tempo prior centered at 120 BPM.
    const minBpm = 68;
    const maxBpm = 176;
    const minLag = Math.max(1, Math.floor((60 / maxBpm) * hopFps));
    const maxLag = Math.min(Math.floor(combined.length / 2), Math.ceil((60 / minBpm) * hopFps));
    const acf = new Float64Array(maxLag + 1);
    for (let lag = minLag; lag <= maxLag; lag += 1) {
        let sum = 0;
        const limit = combined.length - lag;
        for (let i = 0; i < limit; i += 1) sum += combined[i] * combined[i + lag];
        const bpm = (60 * hopFps) / lag;
        const prior = Math.exp(-0.5 * ((Math.log2(bpm / 120)) / 0.52) ** 2);
        acf[lag] = (sum / Math.max(1, limit)) * (0.65 + 0.35 * prior);
    }

    // Collect top tempo hypotheses (including half/double-time checks).
    const lagScores = [];
    for (let lag = minLag + 1; lag < maxLag; lag += 1) {
        if (acf[lag] >= acf[lag - 1] && acf[lag] >= acf[lag + 1]) {
            lagScores.push({ bpm: (60 * hopFps) / lag, score: acf[lag] });
        }
    }
    lagScores.sort((a, b) => b.score - a.score);
    const seedBpms = [];
    for (const item of lagScores.slice(0, 5)) {
        for (const mult of [0.5, 1, 2]) {
            const candidate = item.bpm * mult;
            if (candidate >= 76 && candidate <= 172 && seedBpms.every(b => Math.abs(b - candidate) > 2)) {
                seedBpms.push(candidate);
            }
        }
    }
    if (!seedBpms.length) seedBpms.push(120);

    const gridScore = (period, offset) => {
        let sum = 0;
        let count = 0;
        for (let t = offset; t < duration; t += period) {
            const idx = Math.round(t * hopFps);
            if (idx > 1 && idx < combined.length - 1) {
                sum += Math.max(combined[idx - 1], combined[idx], combined[idx + 1]);
                count += 1;
            }
        }
        return count ? sum / count : 0;
    };

    // Coarse-to-fine grid search around candidate BPMs (inspired by pdoom-video's fit_grid).
    let best = { score: -1, bpm: 120, offset: 0 };
    for (const seed of seedBpms) {
        const prior = Math.exp(-0.5 * ((Math.log2(seed / 122)) / 0.45) ** 2);
        for (let bpm = Math.max(72, seed - 2.5); bpm <= Math.min(176, seed + 2.5); bpm += 0.25) {
            const period = 60 / bpm;
            for (let off = 0; off < period; off += 0.012) {
                const s = gridScore(period, off) * (0.78 + 0.22 * prior);
                if (s > best.score) best = { score: s, bpm, offset: off };
            }
        }
    }
    let { bpm, offset } = best;
    let fineBest = { score: -1, bpm, offset };
    for (let b2 = bpm - 0.3; b2 <= bpm + 0.3; b2 += 0.02) {
        const period = 60 / b2;
        for (let o2 = offset - 0.02; o2 <= offset + 0.02; o2 += 0.002) {
            const wrapped = ((o2 % period) + period) % period;
            const s = gridScore(period, wrapped);
            if (s > fineBest.score) fineBest = { score: s, bpm: b2, offset: wrapped };
        }
    }
    bpm = fineBest.bpm;
    const period = 60 / bpm;
    offset = fineBest.offset;

    // Refine phase against kick attacks within +-55ms.
    if (kickTimes.length >= 3) {
        const residuals = [];
        for (const kt of kickTimes) {
            const nearest = Math.round((kt - offset) / period);
            const res = kt - (offset + nearest * period);
            if (Math.abs(res) < 0.055) residuals.push(res);
        }
        if (residuals.length >= 2) {
            offset = ((offset + median(residuals)) % period + period) % period;
        }
    }

    const beats = [];
    for (let t = offset; t < duration - 0.01; t += period) beats.push(round(t, 3));

    // Determine downbeat phase (0..3) using kick weight on 1/3, snare weight on 2/4, and onset strength.
    const phaseScores = [0, 0, 0, 0];
    for (let i = 0; i < beats.length; i += 1) {
        const idx = Math.round(beats[i] * hopFps);
        const strength = idx >= 0 && idx < combined.length ? combined[idx] : 0;
        phaseScores[i % 4] += strength;
    }
    // Bonus for phase aligning with strong energy jump (drop/section onset).
    let bestPhase = 0;
    let bestPhaseScore = -1;
    for (let p = 0; p < 4; p += 1) {
        if (phaseScores[p] > bestPhaseScore) {
            bestPhaseScore = phaseScores[p];
            bestPhase = p;
        }
    }
    const downbeats = [];
    for (let i = bestPhase; i < beats.length; i += 4) downbeats.push(beats[i]);
    const avgOdf = odf.reduce((acc, v) => acc + v, 0) / Math.max(1, odf.length);
    const confidence = round(clamp(fineBest.score / Math.max(0.25, avgOdf * 3.5), 0, 1), 3);

    return {
        bpm: round(bpm, 2),
        period: round(period, 5),
        offset: round(offset, 3),
        beats,
        downbeats,
        confidence,
    };
}

function correlate(a, b) {
    let meanA = 0; let meanB = 0;
    for (let i = 0; i < a.length; i += 1) { meanA += a[i]; meanB += b[i]; }
    meanA /= a.length; meanB /= b.length;
    let num = 0; let denA = 0; let denB = 0;
    for (let i = 0; i < a.length; i += 1) {
        const da = a[i] - meanA;
        const db = b[i] - meanB;
        num += da * db;
        denA += da * da;
        denB += db * db;
    }
    return denA > 0 && denB > 0 ? num / Math.sqrt(denA * denB) : 0;
}

function detectKeyAndChords(chroma, hopFps, downbeats, duration) {
    const global = new Float64Array(12);
    for (const frame of chroma) {
        for (let pc = 0; pc < 12; pc += 1) global[pc] += frame[pc];
    }
    const total = global.reduce((acc, v) => acc + v, 0);
    if (total <= 1e-12) {
        return {
            key: 'A',
            scale: 'minor',
            keyIndex: 9,
            confidence: 0,
            chords: [],
            chordDegrees: ['i', 'VI', 'III', 'VII'],
        };
    }

    let best = { score: -Infinity, root: 9, scale: 'minor' };
    for (let root = 0; root < 12; root += 1) {
        const rotated = new Float64Array(12);
        for (let i = 0; i < 12; i += 1) rotated[i] = global[(root + i) % 12];
        const majScore = correlate(rotated, MAJOR_PROFILE);
        if (majScore > best.score) best = { score: majScore, root, scale: 'major' };
        const minScore = correlate(rotated, MINOR_PROFILE);
        if (minScore > best.score) best = { score: minScore, root, scale: 'minor' };
    }

    const palette = best.scale === 'major' ? MAJOR_DEGREES : MINOR_DEGREES;
    const barEdges = downbeats.length >= 2
        ? [...downbeats, duration]
        : [0, duration];

    const chords = [];
    for (let b = 0; b < barEdges.length - 1; b += 1) {
        const start = barEdges[b];
        const end = barEdges[b + 1];
        if (end - start < 0.2) continue;
        const f0 = Math.max(0, Math.floor(start * hopFps));
        const f1 = Math.min(chroma.length, Math.ceil(end * hopFps));
        const sum = new Float64Array(12);
        for (let f = f0; f < f1; f += 1) {
            for (let pc = 0; pc < 12; pc += 1) sum[pc] += chroma[f][pc];
        }
        let bestChord = palette[0];
        let bestScore = -Infinity;
        for (const deg of palette) {
            const rootPc = (best.root + deg.offset) % 12;
            const third = (rootPc + (deg.quality === 'maj' ? 4 : 3)) % 12;
            const fifth = (rootPc + (deg.quality === 'dim' ? 6 : 7)) % 12;
            const score = sum[rootPc] * 1.35 + sum[third] * 1.0 + sum[fifth] * 0.9;
            if (score > bestScore) { bestScore = score; bestChord = deg; }
        }
        const rootName = NOTE_NAMES[(best.root + bestChord.offset) % 12];
        const suffix = bestChord.quality === 'min' ? 'm' : bestChord.quality === 'dim' ? 'dim' : '';
        chords.push({
            bar: b,
            start: round(start, 3),
            end: round(end, 3),
            chord: `${rootName}${suffix}`,
            degree: bestChord.roman,
        });
    }

    const degrees = chords.map(item => item.degree);
    const loop = degrees.length >= 4
        ? degrees.slice(0, 4)
        : degrees.length ? degrees : (best.scale === 'major' ? ['I', 'V', 'vi', 'IV'] : ['i', 'VI', 'III', 'VII']);

    return {
        key: NOTE_NAMES[best.root],
        scale: best.scale,
        keyIndex: best.root,
        confidence: round(clamp((best.score + 1) / 2, 0, 1), 3),
        chords,
        chordDegrees: loop,
    };
}

function segmentTrack({ duration, fps, rms, low, high, beats, downbeats, kickOnsets, snareOnsets, beatPeriod }) {
    // Analyze per-bar (or ~2s block) energy & drum activity to detect intro / buildup / drop / groove / break / outro.
    const anchors = downbeats.length >= 2 ? [...downbeats] : [];
    if (!anchors.length || anchors[0] > 0.35) anchors.unshift(0);
    if (duration - anchors.at(-1) > 0.4) anchors.push(round(duration, 3));
    else anchors[anchors.length - 1] = round(duration, 3);

    const avg = (arr, t0, t1) => {
        const i0 = Math.max(0, Math.floor(t0 * fps));
        const i1 = Math.min(arr.length, Math.max(i0 + 1, Math.ceil(t1 * fps)));
        let sum = 0;
        for (let i = i0; i < i1; i += 1) sum += arr[i];
        return sum / Math.max(1, i1 - i0);
    };
    const countIn = (list, t0, t1) => list.filter(([t]) => t >= t0 && t < t1).length;

    const bars = [];
    for (let i = 0; i < anchors.length - 1; i += 1) {
        const start = anchors[i];
        const end = anchors[i + 1];
        const span = Math.max(0.05, end - start);
        const energy = avg(rms, start, end);
        const bassEnergy = avg(low, start, end);
        const brightEnergy = avg(high, start, end);
        const kicks = countIn(kickOnsets, start, end);
        const snares = countIn(snareOnsets, start, end);
        const drumRate = (kicks + snares) / span;
        bars.push({
            index: i, start, end, energy, bassEnergy, brightEnergy,
            kicks, snares, drumRate, hasDrums: kicks >= 1 && drumRate >= 0.65,
        });
    }

    const peakEnergy = Math.max(0.05, ...bars.map(b => b.energy));
    const peakBass = Math.max(0.05, ...bars.map(b => b.bassEnergy));

    // Also look for sharp sub-bar drop transition (e.g. vocal intro -> heavy bass drop mid-bar).
    const winFrames = Math.max(10, Math.round(0.35 * fps));
    let dropTime = null;
    let bestJump = 0;
    const searchLimit = Math.min(rms.length - winFrames, Math.floor(duration * 0.65 * fps));
    for (let f = winFrames; f < searchLimit; f += 2) {
        let before = 0; let after = 0;
        for (let k = 0; k < winFrames; k += 1) {
            before += low[f - winFrames + k] * 0.7 + rms[f - winFrames + k] * 0.3;
            after += low[f + k] * 0.7 + rms[f + k] * 0.3;
        }
        before /= winFrames;
        after /= winFrames;
        const jump = after - before;
        if (after > 0.45 && before < 0.42 && jump > 0.24 && jump > bestJump) {
            bestJump = jump;
            dropTime = f / fps;
        }
    }

    // Snap dropTime to nearest beat or strong kick onset if within 160ms.
    if (dropTime !== null) {
        let snapped = dropTime;
        let minDist = 0.16;
        for (const [kt] of kickOnsets) {
            const d = Math.abs(kt - dropTime);
            if (d < minDist) { minDist = d; snapped = kt; }
        }
        if (minDist === 0.16) {
            for (const bt of beats) {
                const d = Math.abs(bt - dropTime);
                if (d < minDist) { minDist = d; snapped = bt; }
            }
        }
        dropTime = round(snapped, 3);
    }

    // Build section boundaries from dropTime + bar energy regime shifts.
    const boundaries = [0];
    if (dropTime !== null && dropTime > 0.6 && dropTime < duration - 1.0) {
        boundaries.push(dropTime);
        // Step forward by 4-beat phrases (or 2-bar phrases for longer tracks) from the drop.
        const phraseLen = (beatPeriod || 0.5) * (duration <= 24 ? 4 : 8);
        for (let t = dropTime + phraseLen; t < duration - Math.max(0.8, phraseLen * 0.45); t += phraseLen) {
            // Snap to nearest beat.
            let bestBeat = t;
            let bestDiff = 0.25;
            for (const bt of beats) {
                const diff = Math.abs(bt - t);
                if (diff < bestDiff) { bestDiff = diff; bestBeat = bt; }
            }
            boundaries.push(round(bestBeat, 3));
        }
    } else {
        let lastRole = null;
        for (const bar of bars) {
            const relEnergy = bar.energy / peakEnergy;
            const relBass = bar.bassEnergy / peakBass;
            const role = bar.index === 0 && relEnergy < 0.65
                ? 'intro'
                : (relEnergy > 0.72 && relBass > 0.6 && bar.hasDrums) ? 'drop'
                    : bar.hasDrums ? 'groove' : 'break';
            if (lastRole !== null && role !== lastRole && bar.start - boundaries.at(-1) >= 1.2) {
                boundaries.push(round(bar.start, 3));
            }
            lastRole = role;
        }
    }
    boundaries.push(round(duration, 3));

    const sections = [];
    for (let i = 0; i < boundaries.length - 1; i += 1) {
        const start = boundaries[i];
        const end = boundaries[i + 1];
        if (end - start < 0.25) continue;
        const energy = round(avg(rms, start, end), 3);
        const bass = round(avg(low, start, end), 3);
        const brightness = round(avg(high, start, end), 3);
        const strongKicks = kickOnsets.filter(([t, s]) => t >= start && t < end && s >= 0.35).length;
        const strongSnares = snareOnsets.filter(([t, s]) => t >= start && t < end && s >= 0.35).length;
        const hasDrums = strongKicks >= 1 && bass >= 0.12 && (strongKicks + strongSnares) / Math.max(0.25, end - start) >= 0.65;
        let role;
        if (i === 0 && dropTime !== null && Math.abs(end - dropTime) < 0.05) {
            role = 'intro';
        } else if (i === 0 && !hasDrums && energy < 0.65) {
            role = 'intro';
        } else if (dropTime !== null && Math.abs(start - dropTime) < 0.05) {
            role = 'drop';
        } else if (i === boundaries.length - 2 && energy < 0.45 && !hasDrums) {
            role = 'outro';
        } else if (energy >= 0.65 && bass >= 0.45 && hasDrums) {
            role = i > 1 ? 'groove' : 'drop';
        } else if (!hasDrums) {
            role = 'break';
        } else {
            role = 'groove';
        }
        sections.push({
            name: `${role}${i + 1}`,
            role,
            start: round(start, 3),
            end: round(end, 3),
            energy,
            bass,
            brightness,
            hasDrums,
            kickCount: strongKicks,
            snareCount: strongSnares,
        });
    }

    // Collect major hit points (drop + phrase starts with strong energy).
    const hitPoints = [];
    for (const section of sections) {
        if (section.start > 0.2) {
            hitPoints.push({
                time: section.start,
                kind: section.role === 'drop' ? 'drop' : 'phrase',
                energy: section.energy,
                label: section.name,
            });
        }
    }

    return { sections, hitPoints, dropTime };
}

function detectVocalWindows(vocalEnv, lowEnv, fps) {
    // Regions where mid/vocal band is prominent while sub-bass is lower or vocal energy exceeds threshold.
    const windows = [];
    let open = null;
    for (let i = 0; i < vocalEnv.length; i += 1) {
        const active = vocalEnv[i] > 0.24 && (vocalEnv[i] > lowEnv[i] * 0.75 || vocalEnv[i] > 0.55);
        const t = i / fps;
        if (active && open === null) open = t;
        else if (!active && open !== null) {
            if (t - open >= 0.25) windows.push({ start: round(open, 3), end: round(t, 3) });
            open = null;
        }
    }
    if (open !== null) {
        const end = (vocalEnv.length - 1) / fps;
        if (end - open >= 0.25) windows.push({ start: round(open, 3), end: round(end, 3) });
    }
    // Merge windows separated by < 0.25s.
    const merged = [];
    for (const win of windows) {
        const prev = merged.at(-1);
        if (prev && win.start - prev.end < 0.25) prev.end = win.end;
        else merged.push({ ...win });
    }
    return merged;
}

export function inferStyle({ bpm, energy, brightness, drumDensity, bassRatio, hasDrop }) {
    if (hasDrop && bpm >= 106 && bpm <= 136 && bassRatio >= 0.55) return 'slap-house';
    if (bpm >= 116 && bpm <= 145 && drumDensity >= 2.2) return 'electro-runway';
    if (bpm >= 70 && bpm <= 98 && brightness < 0.42) return 'lofi-chill';
    if (drumDensity < 0.9 || energy < 0.35) return 'cinematic-minimal';
    return 'tech-pulse';
}

/**
 * Analyze stereo interleaved Float32 PCM samples into a structured audio blueprint.
 */
export function analyzePcmStereo(interleaved, { sampleRate = 22050, channels = 2, duration = null } = {}) {
    const ch = channels === 1 ? 1 : 2;
    const frameCount = Math.floor(interleaved.length / ch);
    const actualDuration = duration ?? (frameCount / sampleRate);
    const mono = new Float32Array(frameCount);
    const side = new Float32Array(frameCount);
    let sumSq = 0;
    let peak = 0;
    let sideSq = 0;

    if (ch === 2) {
        for (let i = 0; i < frameCount; i += 1) {
            const l = interleaved[i * 2];
            const r = interleaved[i * 2 + 1];
            const m = 0.5 * (l + r);
            const s = 0.5 * (l - r);
            mono[i] = m;
            side[i] = s;
            sumSq += m * m;
            sideSq += s * s;
            const ap = Math.max(Math.abs(l), Math.abs(r));
            if (ap > peak) peak = ap;
        }
    } else {
        for (let i = 0; i < frameCount; i += 1) {
            const m = interleaved[i];
            mono[i] = m;
            sumSq += m * m;
            const ap = Math.abs(m);
            if (ap > peak) peak = ap;
        }
    }

    const fps = 100;
    const lowSig = filterBand(mono, sampleRate, null, 150);
    const midSig = filterBand(mono, sampleRate, 150, 2000);
    const vocalSig = filterBand(mono, sampleRate, 300, 3400);
    const highSig = filterBand(mono, sampleRate, 4000, null);

    const rmsRaw = smoothEnvelope(frameRms(mono, sampleRate, fps), fps);
    const lowRaw = smoothEnvelope(frameRms(lowSig, sampleRate, fps), fps);
    const midRaw = smoothEnvelope(frameRms(midSig, sampleRate, fps), fps);
    const vocalRaw = smoothEnvelope(frameRms(vocalSig, sampleRate, fps), fps);
    const highRaw = smoothEnvelope(frameRms(highSig, sampleRate, fps), fps);

    const rms = normalize01(rmsRaw);
    const low = normalize01(lowRaw);
    const mid = normalize01(midRaw);
    const vocal = normalize01(vocalRaw);
    const high = normalize01(highRaw);

    // Drum band onsets.
    const kicks = bandOnsets(mono, sampleRate, null, 130, { winSec: 0.014, hopSec: 0.004, minGapSec: 0.16, relDb: 9.5 });
    const snaresRaw = bandOnsets(mono, sampleRate, 1200, 4800, { winSec: 0.012, hopSec: 0.004, minGapSec: 0.16, relDb: 9 });
    // Reject snare hits that are solely kick beater bleed unless strong mid-high energy.
    const snares = snaresRaw.filter(item => kicks.every(k => Math.abs(k.time - item.time) > 0.035 || item.rise > 14));
    const hatsRaw = bandOnsets(mono, sampleRate, 6500, null, { winSec: 0.008, hopSec: 0.004, minGapSec: 0.075, relDb: 8.5 });
    const hats = hatsRaw.filter(item =>
        snares.every(s => Math.abs(s.time - item.time) > 0.035)
        && kicks.every(k => Math.abs(k.time - item.time) > 0.025));

    const kickOnsets = normalizeStrengths(kicks);
    const snareOnsets = normalizeStrengths(snares);
    const hatOnsets = normalizeStrengths(hats);

    const spec = computeSpectrogramFeatures(mono, sampleRate);
    const grid = fitBeatGrid(spec.flux, spec.hopFps, kicks.map(k => k.time), actualDuration);
    const structure = segmentTrack({
        duration: actualDuration,
        fps,
        rms,
        low,
        high,
        beats: grid.beats,
        downbeats: grid.downbeats,
        kickOnsets,
        snareOnsets,
        beatPeriod: grid.period,
    });
    // Align bar downbeats to the detected drop beat when a clear drop is present.
    if (structure.dropTime !== null && grid.beats.length >= 4) {
        let dropBeatIdx = -1;
        let bestDist = 0.2;
        for (let i = 0; i < grid.beats.length; i += 1) {
            const dist = Math.abs(grid.beats[i] - structure.dropTime);
            if (dist < bestDist) { bestDist = dist; dropBeatIdx = i; }
        }
        if (dropBeatIdx >= 0) {
            const phase = dropBeatIdx % 4;
            grid.downbeats = grid.beats.filter((_, i) => i % 4 === phase);
        }
    }
    const harmonic = detectKeyAndChords(spec.chroma, spec.hopFps, grid.downbeats, actualDuration);
    const vocalWindows = detectVocalWindows(vocal, low, fps);

    const meanRms = Math.sqrt(sumSq / Math.max(1, frameCount));
    const rmsDb = round(20 * Math.log10(meanRms + 1e-10), 2);
    const peakDb = round(20 * Math.log10(peak + 1e-10), 2);
    const stereoWidth = round(clamp(Math.sqrt(sideSq / Math.max(1e-12, sumSq)), 0, 1), 3);
    const meanCentroid = spec.centroid.reduce((acc, v) => acc + v, 0) / Math.max(1, spec.centroid.length);
    const brightness = round(clamp((meanCentroid - 300) / 3500, 0, 1), 3);
    const meanLow = lowRaw.reduce((a, b) => a + b, 0) / Math.max(1, lowRaw.length);
    const meanTotal = rmsRaw.reduce((a, b) => a + b, 0) / Math.max(1, rmsRaw.length);
    const bassRatio = round(clamp(meanLow / Math.max(1e-9, meanTotal), 0, 1), 3);
    const drumDensity = round((kickOnsets.length + snareOnsets.length) / Math.max(0.5, actualDuration), 2);
    const avgEnergy = round(rms.reduce((a, b) => a + b, 0) / Math.max(1, rms.length), 3);
    const style = inferStyle({
        bpm: grid.bpm,
        energy: avgEnergy,
        brightness,
        drumDensity,
        bassRatio,
        hasDrop: structure.dropTime !== null,
    });

    return {
        duration: round(actualDuration, 3),
        fps,
        bpm: grid.bpm,
        beatPeriod: grid.period,
        timeSignature: 4,
        beatConfidence: grid.confidence,
        key: harmonic.key,
        scale: harmonic.scale,
        keyConfidence: harmonic.confidence,
        chordDegrees: harmonic.chordDegrees,
        chords: harmonic.chords,
        style,
        loudness: { rmsDb, peakDb },
        timbre: {
            brightness,
            centroidHz: round(meanCentroid, 1),
            bassRatio,
            stereoWidth,
            drumDensity,
            avgEnergy,
        },
        beats: grid.beats,
        downbeats: grid.downbeats,
        dropTime: structure.dropTime,
        sections: structure.sections,
        hitPoints: structure.hitPoints,
        vocalWindows,
        onsets: {
            kick: kickOnsets,
            snare: snareOnsets,
            hat: hatOnsets,
        },
        features: { rms, low, mid, high, vocal },
    };
}

function escapeXml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Render a standalone zero-dependency QA SVG chart visualizing energy envelopes,
 * frequency bands, beat/downbeat grid, kick/snare/hat onsets and section boundaries.
 */
export function renderQaSvg(analysis, { title = 'Audio Analysis QA' } = {}) {
    const W = 1280;
    const H = 560;
    const padL = 64;
    const padR = 24;
    const plotW = W - padL - padR;
    const duration = Math.max(0.1, analysis.duration || 1);
    const xOf = (t) => padL + (clamp(t, 0, duration) / duration) * plotW;

    const bands = [
        { top: 56, height: 150, label: 'Full Mix & Bands (RMS / Low / High)' },
        { top: 236, height: 140, label: 'Mid / Vocal & Drum Onsets (Kick / Snare / Hat)' },
        { top: 406, height: 112, label: 'Sections, Downbeats & Chords' },
    ];

    const polyline = (values, top, height, color, width = 1.4, opacity = 0.9) => {
        if (!values?.length) return '';
        const step = Math.max(1, Math.floor(values.length / 640));
        const pts = [];
        for (let i = 0; i < values.length; i += step) {
            const x = xOf(i / (analysis.fps || 100));
            const y = top + height - clamp(values[i], 0, 1) * (height - 8) - 4;
            pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
        }
        return `<polyline fill="none" stroke="${color}" stroke-width="${width}" stroke-opacity="${opacity}" points="${pts.join(' ')}"/>`;
    };

    const parts = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
        '<rect width="100%" height="100%" fill="#0f1420"/>',
        `<text x="${padL}" y="28" fill="#f3f6ff" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16" font-weight="700">${escapeXml(title)}</text>`,
        `<text x="${W - padR}" y="28" text-anchor="end" fill="#9fb0cf" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="13">${escapeXml(`${analysis.bpm} BPM · ${analysis.key} ${analysis.scale} · ${analysis.style} · ${duration.toFixed(2)}s`)}</text>`,
    ];

    for (const band of bands) {
        parts.push(`<rect x="${padL}" y="${band.top}" width="${plotW}" height="${band.height}" rx="6" fill="#171f30" stroke="#26324a"/>`);
        parts.push(`<text x="${padL + 10}" y="${band.top + 16}" fill="#9fb0cf" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11">${escapeXml(band.label)}</text>`);
    }

    // Beat and downbeat gridlines.
    for (const t of analysis.beats || []) {
        const x = xOf(t).toFixed(1);
        parts.push(`<line x1="${x}" y1="56" x2="${x}" y2="518" stroke="#3b4c70" stroke-opacity="0.35" stroke-width="1"/>`);
    }
    for (const t of analysis.downbeats || []) {
        const x = xOf(t).toFixed(1);
        parts.push(`<line x1="${x}" y1="56" x2="${x}" y2="518" stroke="#56d4ff" stroke-opacity="0.6" stroke-width="1.5"/>`);
    }

    // Band 1 curves.
    parts.push(polyline(analysis.features?.low, 56, 150, '#ff5c77', 1.6, 0.9));
    parts.push(polyline(analysis.features?.high, 56, 150, '#4dd2ff', 1.3, 0.8));
    parts.push(polyline(analysis.features?.rms, 56, 150, '#ffffff', 1.8, 0.95));

    // Band 2 vocal curve + drum onset markers.
    parts.push(polyline(analysis.features?.vocal, 236, 140, '#c084fc', 1.5, 0.85));
    const drawHits = (list, y, color) => {
        for (const [t, s] of list || []) {
            const x = xOf(t).toFixed(1);
            const r = (2.5 + 3.5 * s).toFixed(1);
            parts.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${color}" fill-opacity="0.88"/>`);
        }
    };
    drawHits(analysis.onsets?.kick, 354, '#ff5c77');
    drawHits(analysis.onsets?.snare, 314, '#fbbf24');
    drawHits(analysis.onsets?.hat, 274, '#38bdf8');

    // Band 3 sections & chords.
    const palette = { intro: '#334155', buildup: '#7c3aed', drop: '#e11d48', groove: '#0284c7', break: '#475569', outro: '#1e293b' };
    for (const sec of analysis.sections || []) {
        const x0 = xOf(sec.start);
        const x1 = xOf(sec.end);
        const w = Math.max(2, x1 - x0);
        const color = palette[sec.role] || '#334155';
        parts.push(`<rect x="${x0.toFixed(1)}" y="432" width="${w.toFixed(1)}" height="38" rx="4" fill="${color}" fill-opacity="0.8" stroke="#cbd5e1" stroke-opacity="0.35"/>`);
        if (w > 40) {
            parts.push(`<text x="${(x0 + 6).toFixed(1)}" y="455" fill="#fff" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11">${escapeXml(`${sec.name} (${sec.energy})`)}</text>`);
        }
        parts.push(`<line x1="${x0.toFixed(1)}" y1="56" x2="${x0.toFixed(1)}" y2="518" stroke="#f43f5e" stroke-dasharray="4 4" stroke-opacity="0.85" stroke-width="1.6"/>`);
    }
    for (const chord of analysis.chords || []) {
        const x0 = xOf(chord.start);
        const x1 = xOf(chord.end);
        if (x1 - x0 > 28) {
            parts.push(`<text x="${(x0 + 4).toFixed(1)}" y="496" fill="#e2e8f0" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11">${escapeXml(`${chord.chord} (${chord.degree})`)}</text>`);
        }
    }

    // Time axis labels.
    const stepSec = duration <= 16 ? 1 : duration <= 45 ? 2 : 5;
    for (let t = 0; t <= duration + 1e-6; t += stepSec) {
        const x = xOf(t).toFixed(1);
        parts.push(`<text x="${x}" y="544" text-anchor="middle" fill="#94a3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="11">${t.toFixed(0)}s</text>`);
    }

    parts.push('</svg>');
    return `${parts.join('\n')}\n`;
}

/**
 * Render concise Agent/human readable music analysis notes.
 */
export function renderAudioSummary(analysis, { referenceId, backend, range } = {}) {
    const lines = [
        `# 参考配乐分析 · ${referenceId || ''}`.trim(),
        '',
        `- 分析引擎：\`${backend || 'node'}\``,
        `- 分析范围：${range?.start ?? 0}–${range?.end ?? analysis.duration} 秒（总长 ${analysis.duration} 秒）`,
        `- 速度与节拍：**${analysis.bpm} BPM**（${analysis.timeSignature}/4 拍，每拍 ${analysis.beatPeriod} 秒，置信度 ${analysis.beatConfidence}，共 ${analysis.beats.length} 拍 / ${analysis.downbeats.length} 个小节重拍）`,
        `- 调性与和声：**${analysis.key} ${analysis.scale}**（置信度 ${analysis.keyConfidence}），主循环级数：\`${analysis.chordDegrees.join(' - ')}\``,
        `- 推断风格：**${analysis.style}**`,
        `- 音色与动态：亮度 ${analysis.timbre.brightness}（质心 ${analysis.timbre.centroidHz} Hz），低频占比 ${analysis.timbre.bassRatio}，鼓点密度 ${analysis.timbre.drumDensity}/秒，立体声宽度 ${analysis.timbre.stereoWidth}，均值响度 ${analysis.loudness.rmsDb} dBFS（峰值 ${analysis.loudness.peakDb} dBFS）`,
    ];
    if (analysis.dropTime !== null && analysis.dropTime !== undefined) {
        lines.push(`- 核心 Drop 卡点：**${analysis.dropTime} 秒**`);
    }
    lines.push('', '## 段落结构', '', '| 段落 | 角色 | 时间 | 能量 | 低频 | 鼓组 |', '| --- | --- | --- | --- | --- | --- |');
    for (const sec of analysis.sections || []) {
        lines.push(`| ${sec.name} | ${sec.role} | ${sec.start}–${sec.end}s | ${sec.energy} | ${sec.bass} | ${sec.hasDrums ? `有 (K:${sec.kickCount} S:${sec.snareCount})` : '无/轻'} |`);
    }
    if (analysis.hitPoints?.length) {
        lines.push('', '## 关键卡点', '');
        for (const hit of analysis.hitPoints) {
            lines.push(`- **${hit.time}s** · \`${hit.kind}\`（${hit.label}，能量 ${hit.energy}）`);
        }
    }
    if (analysis.vocalWindows?.length) {
        lines.push('', '## 人声/中频活跃区间（可用于自动闪避参考）', '');
        lines.push(analysis.vocalWindows.map(w => `${w.start}–${w.end}s`).join('、'));
    }
    lines.push('', '## 下一步', '', '- 可用 `remake soundtrack:design <slug>` 基于本分析生成同节奏/同气质的原创 `soundtrack.json`，再用 `remake soundtrack:render <slug>` 离线合成配乐。', '');
    return lines.join('\n');
}
