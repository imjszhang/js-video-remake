// Deterministic pure-JS multi-voice soundtrack composer and 48 kHz stereo offline synthesizer.
// Zero external dependencies: turns a declarative soundtrack.json blueprint into rich,
// punchy club/editorial/cinematic stereo audio + exact onset/envelope tables for visuals.

const TWO_PI = Math.PI * 2;
const NOTE_TO_PC = {
    C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5,
    'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11,
};

const DEGREE_INTERVALS_MINOR = {
    i: [0, 3, 7], 'i7': [0, 3, 7, 10],
    'ii°': [2, 5, 8], ii: [2, 5, 9],
    III: [3, 7, 10], 'III7': [3, 7, 10, 14],
    iv: [5, 8, 12], 'iv7': [5, 8, 12, 15],
    v: [7, 10, 14], V: [7, 11, 14],
    VI: [8, 12, 15], 'VImaj7': [8, 12, 15, 19],
    VII: [10, 14, 17],
};

const DEGREE_INTERVALS_MAJOR = {
    I: [0, 4, 7], 'Imaj7': [0, 4, 7, 11],
    ii: [2, 5, 9], 'ii7': [2, 5, 9, 12],
    iii: [4, 7, 11],
    IV: [5, 9, 12], 'IVmaj7': [5, 9, 12, 16],
    V: [7, 11, 14], 'V7': [7, 11, 14, 17],
    vi: [9, 12, 16], 'vi7': [9, 12, 16, 19],
    'vii°': [11, 14, 17],
};

const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10];
const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];

export const STYLES = new Set(['slap-house', 'electro-runway', 'tech-pulse', 'lofi-chill', 'cinematic-minimal']);

export function mulberry32(seed) {
    let state = (Number(seed) >>> 0) || 1;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

function round(value, digits = 3) {
    const m = 10 ** digits;
    return Math.round(value * m) / m;
}

function midiToHz(midi) {
    return 440 * (2 ** ((midi - 69) / 12));
}

function resolveKeyRoot(key) {
    return Object.hasOwn(NOTE_TO_PC, key) ? NOTE_TO_PC[key] : 5; // Default F.
}

function chordMidiNotes(rootPc, scale, degree, baseOctave = 3) {
    const table = scale === 'major' ? DEGREE_INTERVALS_MAJOR : DEGREE_INTERVALS_MINOR;
    const intervals = table[degree] || (scale === 'major' ? [0, 4, 7] : [0, 3, 7]);
    const base = (baseOctave + 1) * 12 + rootPc;
    return intervals.map(semi => base + semi);
}

// One-pole + state-variable resonant lowpass/bandpass helper for expressive synth timbres.
function svfLowpass(input, cutoffCurve, resonance = 0.25, sampleRate = 48000) {
    const out = new Float32Array(input.length);
    let lp = 0;
    let bp = 0;
    const q = clamp(1 - resonance, 0.12, 0.95);
    for (let i = 0; i < input.length; i += 1) {
        const fc = clamp(cutoffCurve[i], 30, sampleRate * 0.42);
        const f = Math.min(0.85, 2 * Math.sin((Math.PI * fc) / sampleRate));
        const hp = input[i] - lp - q * bp;
        bp += f * hp;
        lp += f * bp;
        out[i] = lp;
    }
    return out;
}

function addStereo(outL, outR, startIdx, sigL, sigR, gainL = 1, gainR = 1) {
    const len = sigL.length;
    const maxLen = outL.length;
    for (let i = 0; i < len; i += 1) {
        const idx = startIdx + i;
        if (idx < 0) continue;
        if (idx >= maxLen) break;
        outL[idx] += sigL[i] * gainL;
        outR[idx] += (sigR ? sigR[i] : sigL[i]) * gainR;
    }
}

// --- Synthesized Percussion Voices ---

function renderKick(sampleRate, { punch = 1, duration = 0.42, subHz = 48, pitchTop = 185, drive = 1.45 } = {}) {
    const n = Math.floor(duration * sampleRate);
    const out = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i += 1) {
        const t = i / sampleRate;
        const freq = subHz + (pitchTop - subHz) * Math.exp(-t * 42) + 40 * Math.exp(-t * 140);
        phase += TWO_PI * freq / sampleRate;
        const env = Math.min(1, t / 0.002) * Math.exp(-t * 8.2);
        const click = Math.sin(TWO_PI * 1900 * t) * Math.exp(-t * 260) * 0.35;
        const body = Math.sin(phase) * env;
        out[i] = Math.tanh((body * drive + click) * punch);
    }
    return out;
}

function renderClapSnare(sampleRate, rng, { tight = false, duration = 0.24, toneHz = 195 } = {}) {
    const n = Math.floor(duration * sampleRate);
    const raw = new Float32Array(n);
    const taps = tight ? [0, 0.009, 0.019] : [0, 0.011, 0.022, 0.032];
    for (let i = 0; i < n; i += 1) {
        const t = i / sampleRate;
        let noiseEnv = 0;
        for (let k = 0; k < taps.length; k += 1) {
            const dt = t - taps[k];
            if (dt >= 0) {
                const decay = k === taps.length - 1 ? (tight ? 22 : 14) : 95;
                noiseEnv += Math.exp(-dt * decay) * (k === taps.length - 1 ? 0.9 : 0.55);
            }
        }
        const white = rng() * 2 - 1;
        const body = Math.sin(TWO_PI * (toneHz + 90 * Math.exp(-t * 60)) * t) * Math.exp(-t * 28) * 0.45;
        raw[i] = white * noiseEnv + body;
    }
    // Bandpass shape (~1.1kHz - 4.2kHz) via simple difference + LP smoothing.
    const out = new Float32Array(n);
    let lp = 0;
    let hpPrev = 0;
    let hpOut = 0;
    for (let i = 0; i < n; i += 1) {
        const x = raw[i];
        hpOut = 0.86 * (hpOut + x - hpPrev);
        hpPrev = x;
        lp += 0.34 * (hpOut - lp);
        out[i] = Math.tanh(lp * 1.65);
    }
    return out;
}

function renderHiHat(sampleRate, rng, { open = false } = {}) {
    const duration = open ? 0.22 : 0.055;
    const n = Math.floor(duration * sampleRate);
    const out = new Float32Array(n);
    // Classic 6-oscillator metallic FM ratios + white noise, high-passed.
    const freqs = [317, 463, 621, 789, 1043, 1481];
    let hpPrev = 0;
    let hpOut = 0;
    for (let i = 0; i < n; i += 1) {
        const t = i / sampleRate;
        let metal = 0;
        for (let k = 0; k < freqs.length; k += 1) {
            metal += Math.sign(Math.sin(TWO_PI * freqs[k] * t));
        }
        const raw = (metal / 6) * 0.55 + (rng() * 2 - 1) * 0.45;
        hpOut = 0.72 * (hpOut + raw - hpPrev);
        hpPrev = raw;
        const env = Math.min(1, t / 0.0015) * Math.exp(-t * (open ? 16 : 68));
        out[i] = hpOut * env * 0.75;
    }
    return out;
}

function renderRiser(sampleRate, rng, { duration = 1.1, baseHz = 110, endHz = 440 } = {}) {
    const n = Math.floor(duration * sampleRate);
    const raw = new Float32Array(n);
    const cut = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i += 1) {
        const u = i / Math.max(1, n - 1);
        const curve = u * u;
        const freq = baseHz * ((endHz / baseHz) ** curve);
        phase += TWO_PI * freq / sampleRate;
        const saw = ((phase / TWO_PI) % 1) * 2 - 1;
        const noise = rng() * 2 - 1;
        const fadeOut = u > 0.94 ? (1 - u) / 0.06 : 1;
        raw[i] = (noise * 0.72 + saw * 0.28) * (0.08 + 0.92 * curve) * fadeOut;
        cut[i] = 280 + 6200 * (u ** 2.1);
    }
    return svfLowpass(raw, cut, 0.52, sampleRate);
}

function renderImpact(sampleRate, rng, { subHz = 55, duration = 0.85 } = {}) {
    const n = Math.floor(duration * sampleRate);
    const raw = new Float32Array(n);
    const cut = new Float32Array(n);
    let phase = 0;
    for (let i = 0; i < n; i += 1) {
        const t = i / sampleRate;
        const freq = subHz * (1 + 2.2 * Math.exp(-t * 18));
        phase += TWO_PI * freq / sampleRate;
        const sub = Math.sin(phase) * Math.exp(-t * 3.8);
        const crash = (rng() * 2 - 1) * Math.exp(-t * 5.2) * 0.55;
        raw[i] = Math.tanh((sub * 1.15 + crash) * Math.min(1, t / 0.003));
        cut[i] = 4800 * Math.exp(-t * 2.4) + 320;
    }
    return svfLowpass(raw, cut, 0.2, sampleRate);
}

// --- Melodic & Harmonic Synth Voices ---

function renderSlapBassNote(sampleRate, { midi, duration, brightness = 0.7, style = 'slap-house' }) {
    const n = Math.floor((duration + 0.06) * sampleRate);
    const freq = midiToHz(midi);
    const raw = new Float32Array(n);
    const cut = new Float32Array(n);
    let p1 = 0;
    let p2 = 0.17;
    let pSub = 0;
    const detune = style === 'slap-house' ? 1.006 : 1.004;
    const peakCut = style === 'slap-house' ? 1900 + brightness * 2400 : 1200 + brightness * 1800;
    const sustainCut = style === 'slap-house' ? 210 + brightness * 180 : 180 + brightness * 140;

    for (let i = 0; i < n; i += 1) {
        const t = i / sampleRate;
        const gate = t < duration ? 1 : Math.exp(-(t - duration) * 45);
        const attack = Math.min(1, t / 0.003);
        const decay = style === 'slap-house' ? Math.exp(-t * 6.2) * 0.65 + 0.35 : Math.exp(-t * 3.5) * 0.5 + 0.5;
        const env = attack * decay * gate;

        p1 += freq / sampleRate;
        p2 += (freq * detune) / sampleRate;
        pSub += (freq * 0.5) / sampleRate;

        // FM punchy slap transient on the first 60ms.
        const fmIndex = (style === 'slap-house' ? 2.4 : 1.2) * Math.exp(-t * 24);
        const fm = Math.sin(TWO_PI * p1 + fmIndex * Math.sin(TWO_PI * p1 * 2));
        const saw1 = (p1 % 1) * 2 - 1;
        const saw2 = (p2 % 1) * 2 - 1;
        const sub = Math.sin(TWO_PI * pSub);
        raw[i] = Math.tanh((saw1 * 0.42 + saw2 * 0.38 + fm * 0.48 + sub * 0.55) * 1.45) * env;
        cut[i] = sustainCut + (peakCut - sustainCut) * Math.exp(-t * 14);
    }
    return svfLowpass(raw, cut, style === 'slap-house' ? 0.38 : 0.22, sampleRate);
}

function renderPadChord(sampleRate, { midis, duration, brightness = 0.55, style = 'slap-house' }) {
    const n = Math.floor((duration + 0.35) * sampleRate);
    const rawL = new Float32Array(n);
    const rawR = new Float32Array(n);
    const cut = new Float32Array(n);
    const freqs = midis.map(midiToHz);
    const attackSec = style === 'cinematic-minimal' ? 0.45 : style === 'lofi-chill' ? 0.08 : 0.06;
    const baseCut = style === 'lofi-chill' ? 950 : 1200 + brightness * 2000;

    for (let i = 0; i < n; i += 1) {
        const t = i / sampleRate;
        const attack = Math.min(1, t / attackSec);
        const release = t > duration ? Math.exp(-(t - duration) * 6.5) : 1;
        const env = attack * release;
        let l = 0;
        let r = 0;
        for (let k = 0; k < freqs.length; k += 1) {
            const f = freqs[k];
            if (style === 'lofi-chill') {
                // Warm Rhodes-like FM electric piano.
                const mod = Math.sin(TWO_PI * f * 2 * t) * 0.85 * Math.exp(-t * 4.5);
                const sig = Math.sin(TWO_PI * f * t + mod) * Math.exp(-t * 1.2);
                l += sig * (k % 2 === 0 ? 1.0 : 0.72);
                r += sig * (k % 2 === 0 ? 0.72 : 1.0);
            } else {
                // Detuned supersaw / triangle stereo stack.
                const sA = ((f * 0.996 * t) % 1) * 2 - 1;
                const sB = ((f * 1.004 * t) % 1) * 2 - 1;
                const tri = Math.sin(TWO_PI * f * t);
                l += (sA * 0.45 + tri * 0.55);
                r += (sB * 0.45 + tri * 0.55);
            }
        }
        const norm = 1 / Math.max(1, freqs.length);
        rawL[i] = l * norm * env;
        rawR[i] = r * norm * env;
        cut[i] = baseCut * (0.75 + 0.25 * Math.sin(TWO_PI * 0.35 * t));
    }
    return {
        left: svfLowpass(rawL, cut, 0.18, sampleRate),
        right: svfLowpass(rawR, cut, 0.18, sampleRate),
    };
}

function renderPluckLead(sampleRate, { midi, duration, brightness = 0.75, style = 'slap-house' }) {
    const n = Math.floor((duration + 0.18) * sampleRate);
    const freq = midiToHz(midi);
    const raw = new Float32Array(n);
    const cut = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
        const t = i / sampleRate;
        const gate = t < duration ? 1 : Math.exp(-(t - duration) * 24);
        const env = Math.min(1, t / 0.004) * Math.exp(-t * (style === 'tech-pulse' ? 7.5 : 5.2)) * gate;
        const ratio = style === 'tech-pulse' ? 3 : 2;
        const mod = Math.sin(TWO_PI * freq * ratio * t) * (1.8 * Math.exp(-t * 12));
        const fm = Math.sin(TWO_PI * freq * t + mod);
        const saw = ((freq * 1.003 * t) % 1) * 2 - 1;
        raw[i] = (fm * 0.65 + saw * 0.35) * env;
        cut[i] = 750 + (2600 + brightness * 3000) * Math.exp(-t * 9);
    }
    return svfLowpass(raw, cut, 0.28, sampleRate);
}

// --- Stereo FX Bus (Ping-Pong Delay + Schroeder Reverb) ---

function applyPingPongDelay(busL, busR, sampleRate, beatPeriod, mix = 0.24, feedback = 0.36) {
    const delaySamples = Math.max(64, Math.min(sampleRate * 2, Math.round(beatPeriod * 0.75 * sampleRate)));
    const bufL = new Float32Array(busL.length);
    const bufR = new Float32Array(busR.length);
    for (let i = 0; i < busL.length; i += 1) {
        const prevL = i >= delaySamples ? bufL[i - delaySamples] : 0;
        const prevR = i >= delaySamples ? bufR[i - delaySamples] : 0;
        bufL[i] = busL[i] + prevR * feedback;
        bufR[i] = busR[i] + prevL * feedback;
        busL[i] += prevR * mix;
        busR[i] += prevL * mix;
    }
}

function applyReverb(inL, inR, sampleRate, wet = 0.16) {
    const combDelaysL = [1557, 1617, 1491, 1422].map(d => Math.round(d * (sampleRate / 44100)));
    const combDelaysR = [1580, 1640, 1514, 1445].map(d => Math.round(d * (sampleRate / 44100)));
    const feedback = 0.74;
    const damp = 0.28;
    const n = inL.length;
    const wetL = new Float32Array(n);
    const wetR = new Float32Array(n);

    const runComb = (src, dst, delay) => {
        const buf = new Float32Array(delay);
        let idx = 0;
        let filter = 0;
        for (let i = 0; i < n; i += 1) {
            const out = buf[idx];
            filter = out * (1 - damp) + filter * damp;
            buf[idx] = src[i] + filter * feedback;
            dst[i] += out * 0.25;
            idx = (idx + 1) % delay;
        }
    };
    for (const d of combDelaysL) runComb(inL, wetL, d);
    for (const d of combDelaysR) runComb(inR, wetR, d);

    for (let i = 0; i < n; i += 1) {
        inL[i] = inL[i] * (1 - wet * 0.3) + wetL[i] * wet;
        inR[i] = inR[i] * (1 - wet * 0.3) + wetR[i] * wet;
    }
}

function buildMusicalDegrees(chordDegrees, scale, rng) {
    const clean = (chordDegrees || []).filter(Boolean);
    const unique = new Set(clean);
    // If the analyzed track sits on a single pedal chord (common in club bass tracks),
    // keep bar 0 anchored on tonic and introduce subtle tasteful harmonic movement in later bars.
    if (!clean.length || unique.size <= 1) {
        if (scale === 'major') {
            return rng() < 0.5 ? ['I', 'V', 'vi', 'IV'] : ['I', 'I', 'IV', 'V'];
        }
        return rng() < 0.5 ? ['i', 'i', 'VI', 'VII'] : ['i', 'VI', 'iv', 'VII'];
    }
    return clean;
}

/**
 * Compile a soundtrack.json blueprint into deterministic musical note/drum/sfx events
 * usable by BOTH the pure-JS DSP synthesizer and the Standard MIDI File encoder.
 */
export function compileScore(spec) {
    const seed = Number(spec.seed) || 2026;
    const rng = mulberry32(seed);
    const duration = Math.max(0.5, Number(spec.duration) || 10);
    const bpm = clamp(Number(spec.bpm) || 120, 55, 190);
    const beatPeriod = 60 / bpm;
    const step16 = beatPeriod / 4;
    const keyRoot = resolveKeyRoot(spec.key || 'F');
    const scale = spec.scale === 'major' ? 'major' : 'minor';
    const scaleNotes = scale === 'major' ? MAJOR_SCALE : MINOR_SCALE;
    const style = STYLES.has(spec.style) ? spec.style : 'slap-house';
    const brightness = clamp(Number(spec.timbre?.brightness ?? 0.7), 0.1, 1);

    const sections = (spec.sections || []).length
        ? spec.sections
        : [{ name: 'main1', role: 'drop', start: 0, end: duration, energy: 0.75, drums: true, bass: true, pad: true, arp: true, lead: true }];

    const loopDegrees = buildMusicalDegrees(spec.chordDegrees, scale, rng);

    const drums = []; // { kind: 'kick'|'snare'|'hat'|'openhat', time, velocity }
    const bassNotes = [];
    const padChords = [];
    const leadNotes = [];
    const sfx = []; // { kind: 'riser'|'impact', time, duration }

    // Style rhythm grids (16 steps per 4/4 bar).
    const patterns = {
        'slap-house': {
            kick: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
            snare: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
            hat: [0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1],
            openHat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0],
            bass: [1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1],
            bassShift: [0, 0, 0, 0, 0, 0, 12, 0, 0, 0, 0, 3, 0, 7, 0, 10],
        },
        'electro-runway': {
            kick: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0],
            snare: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1],
            hat: [1, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1, 1, 1, 0, 1, 1],
            openHat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0],
            bass: [1, 0, 1, 0, 1, 0, 1, 1, 1, 0, 1, 0, 1, 1, 0, 1],
            bassShift: [0, 0, 12, 0, 0, 0, 7, 10, 0, 0, 12, 0, 3, 5, 0, 7],
        },
        'tech-pulse': {
            kick: [1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0],
            snare: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
            hat: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            openHat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            bass: [1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 0],
            bassShift: [0, 0, 0, 0, 0, 0, 0, 0, 7, 0, 0, 5, 0, 0, 0, 0],
        },
        'lofi-chill': {
            kick: [1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0],
            snare: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
            hat: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            openHat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0],
            bass: [1, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 0],
            bassShift: [0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 7, 0],
        },
        'cinematic-minimal': {
            kick: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            snare: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            hat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            openHat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            bass: [1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
            bassShift: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
    };
    const pat = patterns[style] || patterns['slap-house'];

    // Generate a structured, catchy rhythmic motif anchored to minor/major pentatonic intervals
    // (avoids awkward dissonant leaps while staying 100% original and seed-deterministic).
    const pentatonic = scale === 'major' ? [0, 2, 4, 7, 9, 12] : [0, 3, 5, 7, 10, 12];
    const motifSteps = [];
    if (style === 'slap-house') {
        const hookPositions = [0, 3, 6, 10, 12, 14];
        const phraseA = pentatonic[Math.floor(rng() * 3)];
        const phraseB = pentatonic[2 + Math.floor(rng() * 3)];
        const phraseC = pentatonic[1 + Math.floor(rng() * 3)];
        const picks = [0, phraseA, phraseB, 7, phraseC, 10];
        for (let i = 0; i < hookPositions.length; i += 1) {
            if (i === 0 || rng() < 0.82) {
                motifSteps.push({ step: hookPositions[i], semi: picks[i], durSteps: i % 2 === 0 ? 2 : 1 });
            }
        }
    } else {
        for (let s = 0; s < 16; s += 1) {
            const hitProb = style === 'electro-runway' ? 0.48 : 0.28;
            if (s === 0 || rng() < hitProb) {
                const deg = pentatonic[Math.floor(rng() * pentatonic.length)];
                motifSteps.push({ step: s, semi: deg, durSteps: rng() < 0.5 ? 2 : 1 });
            }
        }
    }

    let dropSectionIdx = 0;
    for (let sIdx = 0; sIdx < sections.length; sIdx += 1) {
        const sec = sections[sIdx];
        const secStart = clamp(Number(sec.start) || 0, 0, duration);
        const secEnd = clamp(Number(sec.end) || duration, secStart, duration);
        const span = secEnd - secStart;
        if (span < 0.1) continue;

        const energy = clamp(Number(sec.energy ?? 0.65), 0.1, 1);
        const hasDrums = Boolean(sec.drums ?? sec.hasDrums ?? (sec.role !== 'intro' && sec.role !== 'break'));
        const hasBass = Boolean(sec.bass ?? (sec.role !== 'intro' || energy > 0.35));
        const hasPad = Boolean(sec.pad ?? true);
        const hasLead = Boolean(sec.lead ?? (sec.role === 'drop' || sec.role === 'groove'));

        const chordDegree = sec.chord || loopDegrees[(hasDrums ? dropSectionIdx : 0) % loopDegrees.length];
        if (hasDrums) dropSectionIdx += 1;

        const chordMidis = chordMidiNotes(keyRoot, scale, chordDegree, 3);
        const bassRootMidi = chordMidis[0] - 12; // Octave 2 bass root (~F2 / 87Hz).

        // Transition SFX into Drop or high-energy phrase shifts.
        if (sec.role === 'drop' && secStart >= 0.4) {
            const riserDur = Math.min(secStart - 0.05, beatPeriod * 2.5);
            if (riserDur >= 0.35) {
                sfx.push({ kind: 'riser', time: round(secStart - riserDur, 4), duration: round(riserDur, 4) });
            }
            sfx.push({ kind: 'impact', time: round(secStart, 4), duration: 0.85, subHz: midiToHz(bassRootMidi - 12) });
        } else if (sIdx > 0 && hasDrums && secStart > 0.5) {
            // Subtle half-beat pre-hit riser + punchy transition impact on every color/scene drop!
            sfx.push({ kind: 'riser', time: round(Math.max(0, secStart - beatPeriod * 0.75), 4), duration: round(beatPeriod * 0.75, 4) });
            sfx.push({ kind: 'impact', time: round(secStart, 4), duration: 0.48, subHz: midiToHz(bassRootMidi - 12) });
        }

        // Intro suspense pulse if intro has no drums.
        if (sec.role === 'intro' && !hasDrums) {
            if (hasPad) {
                padChords.push({
                    startSec: secStart,
                    durationSec: Math.max(0.25, span - step16 * 1.5), // Leave dramatic micro-stop before drop!
                    midis: chordMidis,
                    velocity: 0.35 + energy * 0.25,
                });
            }
            // Minimal rhythmic sub-pulse or muted pluck on quarter notes during buildup.
            for (let t = secStart; t < secEnd - beatPeriod * 0.6; t += beatPeriod) {
                bassNotes.push({
                    startSec: t,
                    durationSec: step16 * 1.6,
                    midi: bassRootMidi,
                    velocity: 0.32 + 0.35 * ((t - secStart) / Math.max(0.1, span)),
                });
            }
            continue;
        }

        // Pad / harmonic bed per section (or every 4 beats).
        const barSec = beatPeriod * 4;
        if (hasPad) {
            for (let t = secStart; t < secEnd - 0.1; t += barSec) {
                const dur = Math.min(barSec - 0.04, secEnd - t);
                padChords.push({
                    startSec: t,
                    durationSec: Math.max(0.15, dur),
                    midis: chordMidis,
                    velocity: 0.28 + energy * 0.32,
                });
            }
        }

        // Step-sequenced drums, bass, and lead motif across the section.
        const totalSteps = Math.floor(span / step16);
        const swingAmt = style === 'lofi-chill' ? 0.14 : style === 'slap-house' ? 0.05 : 0.02;
        for (let step = 0; step < totalSteps; step += 1) {
            const barStep = step % 16;
            const swing = barStep % 2 === 1 ? step16 * swingAmt : 0;
            const t = secStart + step * step16 + swing;
            if (t >= duration - 0.02) break;

            // Leave a tiny 1-step breath right before a major drop or phrase turnaround (last step of bar).
            const isLastStepBeforeNext = sIdx < sections.length - 1 && step === totalSteps - 1 && style === 'slap-house';

            if (hasDrums) {
                if (pat.kick[barStep] && !isLastStepBeforeNext) {
                    drums.push({ kind: 'kick', time: t, velocity: clamp(0.86 + energy * 0.14 - rng() * 0.04, 0.5, 1) });
                }
                if (pat.snare[barStep]) {
                    drums.push({ kind: 'snare', time: t, velocity: clamp(0.76 + energy * 0.2 - rng() * 0.06, 0.4, 1) });
                }
                if (pat.openHat[barStep]) {
                    drums.push({ kind: 'openhat', time: t, velocity: clamp(0.45 + energy * 0.25, 0.25, 0.85) });
                } else if (pat.hat[barStep]) {
                    drums.push({ kind: 'hat', time: t, velocity: clamp(0.32 + (barStep % 4 === 2 ? 0.22 : 0) + rng() * 0.12, 0.2, 0.8) });
                }
            }

            if (hasBass && pat.bass[barStep] && !isLastStepBeforeNext) {
                const shift = pat.bassShift[barStep] || 0;
                const midi = bassRootMidi + shift;
                bassNotes.push({
                    startSec: t,
                    durationSec: Math.min(step16 * (style === 'slap-house' ? 1.55 : 1.8), secEnd - t),
                    midi,
                    velocity: clamp(0.78 + energy * 0.2 - rng() * 0.05, 0.4, 1),
                });
            }

            if (hasLead) {
                const motif = motifSteps.find(m => m.step === barStep);
                if (motif && (sec.role === 'drop' || energy >= 0.5 || barStep % 4 === 0)) {
                    const base = 60 + keyRoot; // C4 + key root.
                    leadNotes.push({
                        startSec: t,
                        durationSec: Math.min(step16 * motif.durSteps, secEnd - t),
                        midi: base + motif.semi,
                        velocity: clamp(0.55 + energy * 0.28 + (rng() - 0.5) * 0.1, 0.3, 0.95),
                    });
                }
            }
        }
    }

    return {
        seed,
        duration,
        bpm,
        beatPeriod,
        timeSignature: Number(spec.timeSignature) || 4,
        key: spec.key || 'F',
        scale,
        style,
        brightness,
        loopDegrees,
        drums,
        bassNotes,
        padChords,
        leadNotes,
        sfx,
    };
}

/**
 * Convert compiled score to Standard MIDI track structure (for encodeMidi / FluidSynth).
 */
export function scoreToMidiTracks(score) {
    const programByStyle = {
        'slap-house': { bass: 38, pad: 89, lead: 81 },
        'electro-runway': { bass: 39, pad: 90, lead: 80 },
        'tech-pulse': { bass: 38, pad: 88, lead: 98 },
        'lofi-chill': { bass: 33, pad: 4, lead: 5 },
        'cinematic-minimal': { bass: 43, pad: 49, lead: 0 },
    };
    const progs = programByStyle[score.style] || programByStyle['slap-house'];
    const drumMidi = { kick: 36, snare: 38, hat: 42, openhat: 46 };
    const padNotes = [];
    for (const chord of score.padChords) {
        for (const midi of chord.midis) {
            padNotes.push({ startSec: chord.startSec, durationSec: chord.durationSec, midi, velocity: chord.velocity });
        }
    }
    return {
        bpm: score.bpm,
        timeSignature: score.timeSignature,
        tracks: [
            { channel: 0, program: progs.bass, notes: score.bassNotes },
            { channel: 1, program: progs.pad, notes: padNotes },
            { channel: 2, program: progs.lead, notes: score.leadNotes },
            {
                channel: 9,
                notes: score.drums.map(d => ({
                    startSec: d.time,
                    durationSec: d.kind === 'openhat' ? 0.2 : 0.08,
                    midi: drumMidi[d.kind] || 36,
                    velocity: d.velocity,
                })),
            },
        ],
    };
}

/**
 * Render compiled score into a 48 kHz stereo PCM buffer using the built-in DSP synth,
 * returning buffers + 100 fps visual envelopes + exact onset lists.
 */
export function synthesizeScore(score, { sampleRate = 48000 } = {}) {
    const rng = mulberry32(score.seed ^ 0x9e3779b9);
    const totalSamples = Math.max(sampleRate / 2, Math.ceil(score.duration * sampleRate));

    const drumL = new Float32Array(totalSamples);
    const drumR = new Float32Array(totalSamples);
    const bassL = new Float32Array(totalSamples);
    const bassR = new Float32Array(totalSamples);
    const padL = new Float32Array(totalSamples);
    const padR = new Float32Array(totalSamples);
    const leadL = new Float32Array(totalSamples);
    const leadR = new Float32Array(totalSamples);
    const sfxL = new Float32Array(totalSamples);
    const sfxR = new Float32Array(totalSamples);

    const kickTimes = [];
    const onsets = { kick: [], snare: [], hat: [], hit: [] };

    // 1. Drums
    const baseKick = renderKick(sampleRate, {
        subHz: score.style === 'slap-house' ? 46 : 52,
        pitchTop: score.style === 'lofi-chill' ? 135 : 190,
        drive: score.style === 'lofi-chill' ? 1.15 : 1.55,
    });
    for (const hit of score.drums) {
        const idx = Math.floor(hit.time * sampleRate);
        if (hit.kind === 'kick') {
            addStereo(drumL, drumR, idx, baseKick, baseKick, hit.velocity * 0.92, hit.velocity * 0.92);
            kickTimes.push(hit.time);
            onsets.kick.push([round(hit.time, 3), round(hit.velocity, 3)]);
        } else if (hit.kind === 'snare') {
            const sn = renderClapSnare(sampleRate, rng, { tight: score.style !== 'lofi-chill' });
            addStereo(drumL, drumR, idx, sn, sn, hit.velocity * 0.72, hit.velocity * 0.72);
            onsets.snare.push([round(hit.time, 3), round(hit.velocity, 3)]);
        } else {
            const hh = renderHiHat(sampleRate, rng, { open: hit.kind === 'openhat' });
            const pan = hit.kind === 'openhat' ? 0.2 : -0.18;
            addStereo(drumL, drumR, idx, hh, hh, hit.velocity * 0.38 * (1 - pan), hit.velocity * 0.38 * (1 + pan));
            onsets.hat.push([round(hit.time, 3), round(hit.velocity, 3)]);
        }
    }

    // 2. Bass (mono-tight low end + slight stereo grit)
    for (const note of score.bassNotes) {
        const sig = renderSlapBassNote(sampleRate, {
            midi: note.midi,
            duration: note.durationSec,
            brightness: score.brightness,
            style: score.style,
        });
        const g = note.velocity * 0.76;
        addStereo(bassL, bassR, Math.floor(note.startSec * sampleRate), sig, sig, g, g);
    }

    // 3. Stereo Pads / Chords
    for (const chord of score.padChords) {
        const rendered = renderPadChord(sampleRate, {
            midis: chord.midis,
            duration: chord.durationSec,
            brightness: score.brightness,
            style: score.style,
        });
        const g = chord.velocity * 0.42;
        addStereo(padL, padR, Math.floor(chord.startSec * sampleRate), rendered.left, rendered.right, g, g);
    }

    // 4. Pluck / Lead Motif + Tempo-Synced Ping-Pong Delay
    for (const note of score.leadNotes) {
        const sig = renderPluckLead(sampleRate, {
            midi: note.midi,
            duration: note.durationSec,
            brightness: score.brightness,
            style: score.style,
        });
        const pan = (rng() - 0.5) * 0.45;
        const g = note.velocity * (score.style === 'slap-house' ? 0.31 : 0.42);
        addStereo(leadL, leadR, Math.floor(note.startSec * sampleRate), sig, sig, g * (1 - pan), g * (1 + pan));
    }
    applyPingPongDelay(leadL, leadR, sampleRate, score.beatPeriod, 0.28, 0.34);

    // 5. Transition SFX (Risers & Impacts)
    for (const item of score.sfx) {
        const idx = Math.floor(item.time * sampleRate);
        if (item.kind === 'riser') {
            const sig = renderRiser(sampleRate, rng, { duration: item.duration });
            addStereo(sfxL, sfxR, idx, sig, sig, 0.42, 0.44);
        } else if (item.kind === 'impact') {
            const sig = renderImpact(sampleRate, rng, { subHz: item.subHz || 48, duration: item.duration || 0.75 });
            addStereo(sfxL, sfxR, idx, sig, sig, 0.65, 0.65);
            onsets.hit.push([round(item.time, 3), 1]);
        }
    }

    // 6. Kick-triggered Sidechain Pumping on Bass & Pad (club elasticity!).
    const duckDepth = score.style === 'slap-house' || score.style === 'electro-runway' ? 0.62 : 0.28;
    const duckReleaseSamples = Math.round(0.145 * sampleRate);
    const pumpGain = new Float32Array(totalSamples).fill(1);
    for (const kt of kickTimes) {
        const start = Math.floor(kt * sampleRate);
        for (let i = 0; i < duckReleaseSamples; i += 1) {
            const idx = start + i;
            if (idx >= totalSamples) break;
            const u = i / duckReleaseSamples;
            const g = 1 - duckDepth * ((1 - u) ** 1.7);
            if (g < pumpGain[idx]) pumpGain[idx] = g;
        }
    }

    // 7. Apply stereo reverb to Pad + Lead + SFX bus, then sum with Drums + Bass.
    const wetBusL = new Float32Array(totalSamples);
    const wetBusR = new Float32Array(totalSamples);
    for (let i = 0; i < totalSamples; i += 1) {
        wetBusL[i] = padL[i] * pumpGain[i] + leadL[i] + sfxL[i] * 0.7;
        wetBusR[i] = padR[i] * pumpGain[i] + leadR[i] + sfxR[i] * 0.7;
    }
    applyReverb(wetBusL, wetBusR, sampleRate, score.style === 'cinematic-minimal' ? 0.34 : 0.16);

    const outL = new Float32Array(totalSamples);
    const outR = new Float32Array(totalSamples);
    let peak = 0;
    const fadeOutSamples = Math.min(Math.floor(0.06 * sampleRate), totalSamples);
    for (let i = 0; i < totalSamples; i += 1) {
        const fade = i > totalSamples - fadeOutSamples ? (totalSamples - i) / fadeOutSamples : 1;
        const l = Math.tanh((drumL[i] + bassL[i] * pumpGain[i] + wetBusL[i] + sfxL[i] * 0.35) * 1.05) * fade;
        const r = Math.tanh((drumR[i] + bassR[i] * pumpGain[i] + wetBusR[i] + sfxR[i] * 0.35) * 1.05) * fade;
        outL[i] = l;
        outR[i] = r;
        const p = Math.max(Math.abs(l), Math.abs(r));
        if (p > peak) peak = p;
    }
    const normGain = peak > 1e-6 ? 0.9 / peak : 1;
    for (let i = 0; i < totalSamples; i += 1) {
        outL[i] *= normGain;
        outR[i] *= normGain;
    }

    // Compute 100 fps visual envelopes directly from synthesized buses (fast & exact!).
    const envFps = 100;
    const nEnv = Math.max(1, Math.ceil(score.duration * envFps));
    const step = Math.floor(sampleRate / envFps);
    const rmsArr = new Array(nEnv);
    const lowArr = new Array(nEnv);
    const highArr = new Array(nEnv);
    let maxRms = 1e-6;
    let maxLow = 1e-6;
    let maxHigh = 1e-6;
    for (let f = 0; f < nEnv; f += 1) {
        const a = f * step;
        const b = Math.min(totalSamples, a + step);
        let sAll = 0; let sLow = 0; let sHi = 0;
        for (let i = a; i < b; i += 1) {
            const m = 0.5 * (outL[i] + outR[i]);
            const lowM = 0.5 * (bassL[i] + bassR[i]) + 0.5 * (drumL[i] + drumR[i]);
            const hiM = 0.5 * (leadL[i] + leadR[i]) + 0.5 * (sfxL[i] + sfxR[i]);
            sAll += m * m;
            sLow += lowM * lowM;
            sHi += hiM * hiM;
        }
        const count = Math.max(1, b - a);
        rmsArr[f] = Math.sqrt(sAll / count);
        lowArr[f] = Math.sqrt(sLow / count);
        highArr[f] = Math.sqrt(sHi / count);
        if (rmsArr[f] > maxRms) maxRms = rmsArr[f];
        if (lowArr[f] > maxLow) maxLow = lowArr[f];
        if (highArr[f] > maxHigh) maxHigh = highArr[f];
    }
    for (let f = 0; f < nEnv; f += 1) {
        rmsArr[f] = round(clamp(rmsArr[f] / maxRms, 0, 1), 3);
        lowArr[f] = round(clamp(lowArr[f] / maxLow, 0, 1), 3);
        highArr[f] = round(clamp(highArr[f] / maxHigh, 0, 1), 3);
    }

    return {
        left: outL,
        right: outR,
        sampleRate,
        envelopes: { fps: envFps, rms: rmsArr, low: lowArr, high: highArr },
        onsets,
    };
}

/**
 * Encode stereo Float32Array pair into a standard 16-bit PCM WAV Buffer.
 */
export function encodeStereoWav(left, right, sampleRate = 48000) {
    const channels = 2;
    const bytesPerSample = 2;
    const frames = left.length;
    const dataBytes = frames * channels * bytesPerSample;
    const buf = Buffer.allocUnsafe(44 + dataBytes);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
    buf.writeUInt16LE(channels * bytesPerSample, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataBytes, 40);
    let offset = 44;
    for (let i = 0; i < frames; i += 1) {
        const l = clamp(left[i], -1, 1);
        const r = clamp(right[i], -1, 1);
        buf.writeInt16LE(l < 0 ? Math.round(l * 0x8000) : Math.round(l * 0x7fff), offset);
        buf.writeInt16LE(r < 0 ? Math.round(r * 0x8000) : Math.round(r * 0x7fff), offset + 2);
        offset += 4;
    }
    return buf;
}
