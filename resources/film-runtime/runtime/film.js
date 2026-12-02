// Helpers for a film page. A frame is a pure function of film time: read the frozen
// film.json, seed every random choice, and install the contract the renderer drives.
//
// Paths resolve against this module, not the page: runtime/ sits at the package root,
// so the defaults find film.json and inputs/ whether the entry is index.html or src/index.html.
const ROOT = new URL('../', import.meta.url);

// The single-file build (tools/build.mjs) embeds the package's JSON here, because a
// page opened from disk (file://) may not fetch files. Served pages fetch as usual.
const EMBEDDED = globalThis.__FILM_EMBED__ || null;

function embedded(url) {
    if (!EMBEDDED) return undefined;
    const href = new URL(url, ROOT).href;
    if (!href.startsWith(ROOT.href)) return undefined;
    const relative = decodeURIComponent(href.slice(ROOT.href.length));
    return Object.hasOwn(EMBEDDED, relative) ? EMBEDDED[relative] : undefined;
}

export async function loadFilm(url = new URL('film.json', ROOT)) {
    const inline = embedded(url);
    if (inline !== undefined) return structuredClone(inline);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`无法读取 ${url}`);
    return response.json();
}

// Reproduction inputs (inputs/values.json). A package without inputs gets {}.
export async function loadInputs(url = new URL('inputs/values.json', ROOT)) {
    const inline = embedded(url);
    if (inline !== undefined) return structuredClone(inline);
    if (EMBEDDED) return {};
    const response = await fetch(url);
    if (response.status === 404) return {};
    if (!response.ok) throw new Error(`无法读取 ${url}`);
    return response.json();
}

// Optional soundtrack blueprint (soundtrack.json) shared between audio synthesis and visuals.
export async function loadSoundtrack(url = new URL('soundtrack.json', ROOT)) {
    const inline = embedded(url);
    if (inline !== undefined) return structuredClone(inline);
    if (EMBEDDED) return null;
    const response = await fetch(url);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`无法读取 ${url}`);
    return response.json();
}

function envelopeAt(values, fps, t) {
    if (!Array.isArray(values) || !values.length) return 0;
    const x = t * (fps || 100);
    const i = Math.floor(x);
    if (i <= 0) return values[0] || 0;
    if (i >= values.length - 1) return values[values.length - 1] || 0;
    const f = x - i;
    return (values[i] || 0) * (1 - f) + (values[i + 1] || 0) * f;
}

function pulseAt(list, t, halfLife) {
    if (!Array.isArray(list) || !list.length) return 0;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid][0] <= t) lo = mid + 1;
        else hi = mid;
    }
    let peak = 0;
    for (let i = lo - 1; i >= 0 && i >= lo - 6; i -= 1) {
        const dt = t - list[i][0];
        if (dt > halfLife * 8) break;
        const v = (list[i][1] ?? 1) * (0.5 ** (dt / halfLife));
        if (v > peak) peak = v;
    }
    return peak;
}

function indexAtGrid(grid, period, t) {
    if (!Array.isArray(grid) || grid.length < 2) return t / Math.max(0.05, period);
    if (t <= grid[0]) return (t - grid[0]) / Math.max(0.05, grid[1] - grid[0]);
    const last = grid.length - 1;
    if (t >= grid[last]) return last + (t - grid[last]) / Math.max(0.05, grid[last] - grid[last - 1]);
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (grid[mid] <= t) lo = mid;
        else hi = mid;
    }
    return lo + (t - grid[lo]) / Math.max(1e-6, grid[hi] - grid[lo]);
}

// Pure deterministic audio-reactive sampler (inspired by pdoom-video's AudioData.sample).
export function audioAt(soundtrack, t) {
    if (!soundtrack) {
        return {
            rms: 0, low: 0, high: 0, kick: 0, snare: 0, hat: 0, hit: 0,
            beat: 0, beatPhase: 0, bar: 0, barPhase: 0,
            section: null, sectionIndex: -1, sectionProgress: 0, energy: 0,
        };
    }
    const period = 60 / Math.max(30, Number(soundtrack.bpm) || 120);
    const beat = indexAtGrid(soundtrack.beats, period, t);
    const bar = indexAtGrid(soundtrack.downbeats, period * 4, t);
    const beatPhase = ((beat % 1) + 1) % 1;
    const barPhase = ((bar % 1) + 1) % 1;
    const env = soundtrack.envelopes || {};
    const fps = env.fps || 100;
    const onsets = soundtrack.onsets || {};
    const sections = soundtrack.sections || [];
    let sectionIndex = -1;
    let section = null;
    for (let i = 0; i < sections.length; i += 1) {
        if (t >= sections[i].start && (t < sections[i].end || i === sections.length - 1)) {
            sectionIndex = i;
            section = sections[i];
            break;
        }
    }
    const sectionProgress = section && section.end > section.start
        ? Math.max(0, Math.min(1, (t - section.start) / (section.end - section.start)))
        : 0;
    const rms = envelopeAt(env.rms, fps, t);
    return {
        rms,
        low: envelopeAt(env.low, fps, t),
        high: envelopeAt(env.high, fps, t),
        kick: pulseAt(onsets.kick, t, 0.11),
        snare: pulseAt(onsets.snare, t, 0.12),
        hat: pulseAt(onsets.hat, t, 0.055),
        hit: pulseAt(onsets.hit, t, 0.24),
        beat,
        beatPhase,
        bar,
        barPhase,
        section,
        sectionIndex,
        sectionProgress,
        energy: section ? Math.max(rms, section.energy ?? 0) : rms,
    };
}

// Deterministic generator. Same seed, same sequence, on every machine.
export function mulberry32(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

// The beat named `name`, or the first one at or before time t.
export function beatAt(film, nameOrTime) {
    const beats = film.beats || [];
    if (typeof nameOrTime === 'string') return beats.find(beat => beat.name === nameOrTime) || null;
    let found = null;
    for (const beat of beats) if (beat.at <= nameOrTime) found = beat;
    return found;
}

// Publish the contract. `ready` may be a promise for mesh building or shader compile.
export function installFilm({ film, frame, exportWav = null, ready = Promise.resolve() }) {
    const contract = {
        duration: film.duration,
        fps: film.fps,
        width: film.width,
        height: film.height,
        ready: Promise.resolve(ready).then(() => true),
        frame,
    };
    if (exportWav) contract.exportWav = exportWav;
    window.__film = contract;
    return contract;
}
