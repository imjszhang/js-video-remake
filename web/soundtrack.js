/** 配乐工坊：在项目页内查看参考配乐分析、设计原创 soundtrack.json、纯代码合成并实时试听卡点。 */
import { api } from './api.js';
import { $, node, notify } from './ui.js';

let currentSlug = null;
let currentVideo = '';
let currentData = null;
let busy = false;
let mountSeq = 0;
let onBadgeUpdate = null;
let activeAudioEl = null;

function clearAudio() {
    if (activeAudioEl) {
        activeAudioEl.pause();
        activeAudioEl = null;
    }
}

function randomSeed() {
    return Math.floor(Math.random() * 0x7fffffff) + 1;
}

function formatBytes(bytes) {
    if (!bytes) return '';
    return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KiB`;
}

function metricCard(label, value, sub) {
    const card = node('div', 'st-metric');
    card.append(node('span', '', label), node('strong', '', value), node('small', '', sub || ''));
    return card;
}

function renderWorkspace(container, data, { statusText = '', statusError = false } = {}) {
    clearAudio();
    container.replaceChildren();
    if (!data) {
        container.append(node('p', 'st-empty', '暂时无法读取配乐工作区。'));
        return;
    }

    const wrap = node('div', 'st-shell');

    // ── Header + Target Package Selector ──────────────────────────
    const top = node('div', 'st-header');
    const titleBox = node('div');
    titleBox.append(
        node('p', 'eyebrow', 'PURE-CODE SOUNDTRACK'),
        node('h3', '', '配乐工坊 · 参考分析与纯代码合成'),
        node('p', 'st-subtitle', '先只读分析参考视频的节拍、调性与 Drop 卡点，再生成同节奏气质的原创纯代码配乐，并自动同步到 film.json。'),
    );
    const targetBox = node('div', 'st-target-box');
    const targetLabel = node('label', 'st-field');
    targetLabel.append(document.createTextNode('目标代码包'));
    const targetSelect = node('select');
    targetSelect.setAttribute('aria-label', '选择配乐目标包');
    for (const pkg of data.packages || []) {
        const flags = [pkg.engine === 'film' ? 'film' : 'HF'];
        if (pkg.isTemplate) flags.push('模板');
        if (pkg.frozen) flags.push('已登记草稿');
        if (pkg.hasWav) flags.push('♪');
        const opt = new Option(`${pkg.name}（${flags.join(' · ')}）`, pkg.name);
        targetSelect.append(opt);
    }
    targetSelect.append(new Option('项目音频目录（assets/audio）', '__assets__'));
    targetSelect.value = data.selectedVideo || '__assets__';
    targetSelect.disabled = busy;
    targetSelect.addEventListener('change', () => {
        currentVideo = targetSelect.value;
        void loadAndRender(container, currentSlug, currentVideo);
    });
    targetLabel.append(targetSelect);
    targetBox.append(targetLabel);
    top.append(titleBox, targetBox);
    wrap.append(top);

    if (statusText) {
        const banner = node('div', `st-status${statusError ? ' is-error' : ''}`, statusText);
        banner.setAttribute('role', 'status');
        wrap.append(banner);
    }

    const selectedPkg = (data.packages || []).find(item => item.name === data.selectedVideo);
    if (selectedPkg?.frozen) {
        wrap.append(node('p', 'st-warning', `提示：${selectedPkg.name} 已经导入草稿。如需保留原版本，建议新建/复制版本后再修改其配乐，或切换到「项目音频目录」试听实验。`));
    }

    // ── Section 1: Reference Audio Analysis ───────────────────────
    const refSec = node('section', 'st-card');
    const refHead = node('div', 'st-card-head');
    refHead.append(node('div', '', ''));
    refHead.firstChild.append(node('h4', '', '1. 参考原片配乐分析'), node('p', '', '只读原片提取 BPM、节拍与重拍、调性、和弦、Drop 与段落能量。'));

    const refControls = node('div', 'st-inline-controls');
    const refSelect = node('select');
    refSelect.setAttribute('aria-label', '选择参考视频');
    for (const ref of data.references || []) {
        refSelect.append(new Option(ref.title || ref.id, ref.id));
    }
    const backendSelect = node('select');
    backendSelect.setAttribute('aria-label', '分析引擎');
    backendSelect.append(
        new Option('自动引擎', 'auto'),
        new Option('Node DSP', 'node'),
        new Option('Python Demucs', 'python'),
    );
    const analyzeBtn = node('button', 'btn btn-ghost', data.references?.[0]?.listen ? '重新分析原片配乐' : '分析原片配乐');
    analyzeBtn.type = 'button';
    const selectedRefObj = () => (data.references || []).find(r => r.id === refSelect.value) || data.references?.[0] || null;
    analyzeBtn.disabled = busy || !selectedRefObj()?.available;
    if ((data.references || []).length > 1) refControls.append(refSelect);
    refControls.append(backendSelect, analyzeBtn);
    refHead.append(refControls);
    refSec.append(refHead);

    const refBody = node('div', 'st-ref-body');
    const paintRefListen = () => {
        refBody.replaceChildren();
        const ref = selectedRefObj();
        analyzeBtn.disabled = busy || !ref?.available;
        analyzeBtn.textContent = ref?.listen ? '重新分析原片配乐' : '分析原片配乐';
        if (!ref) {
            refBody.append(node('p', 'st-muted', '当前项目未绑定参考视频，可直接用下方参数设计原创纯代码配乐。'));
            return;
        }
        const listen = ref.listen;
        if (!listen) {
            refBody.append(node('p', 'st-muted', `参考「${ref.title || ref.id}」尚未分析配乐。点击右上角「分析原片配乐」开始提取节奏与调性。`));
            return;
        }
        const metrics = node('div', 'st-metrics');
        metrics.append(
            metricCard('速度 BPM', `${listen.bpm} BPM`, `${listen.beatCount} 拍 / ${listen.downbeatCount} 小节`),
            metricCard('调性与和声', listen.keyLabel, `级数 ${(listen.chordDegrees || []).join(' - ') || '—'}`),
            metricCard('推断风格', listen.style, `引擎 ${listen.backend}`),
            metricCard('Drop 卡点', listen.dropTime != null ? `${listen.dropTime}s` : '平稳推进', `${listen.sectionCount} 段 · ${listen.duration}s`),
        );
        refBody.append(metrics);
        if (listen.qaUrl) {
            const qaBox = node('div', 'st-qa-box');
            const qaHead = node('div', 'st-qa-head');
            qaHead.append(node('span', '', '音频结构与鼓点 QA 图（白：RMS / 红：低频与底鼓 / 黄：军鼓 / 蓝：高频与踩镲 / 紫：人声）'));
            const openSvg = node('a', 'st-link', '新标签查看 SVG ↗');
            openSvg.href = `./${listen.qaUrl}`;
            openSvg.target = '_blank';
            openSvg.rel = 'noopener';
            qaHead.append(openSvg);
            const img = node('img');
            img.src = `./${listen.qaUrl}`;
            img.alt = '参考配乐 QA 波形图';
            qaBox.append(qaHead, img);
            refBody.append(qaBox);
        }
        if (listen.sections?.length) {
            const det = node('details', 'st-details');
            det.append(node('summary', '', `查看 ${listen.sections.length} 个段落与分析笔记`));
            const table = node('table', 'st-table');
            const thead = node('thead');
            const hr = node('tr');
            for (const c of ['段落', '角色', '时间', '能量', '低频', '鼓组']) hr.append(node('th', '', c));
            thead.append(hr);
            const tbody = node('tbody');
            for (const sec of listen.sections) {
                const tr = node('tr');
                tr.append(
                    node('td', '', sec.name),
                    node('td', '', sec.role),
                    node('td', '', `${sec.start}–${sec.end}s`),
                    node('td', '', String(sec.energy)),
                    node('td', '', String(sec.bass ?? '—')),
                    node('td', '', sec.hasDrums ? `有 (K:${sec.kickCount ?? 0} S:${sec.snareCount ?? 0})` : '无/轻'),
                );
                tbody.append(tr);
            }
            table.append(thead, tbody);
            det.append(table);
            refBody.append(det);
        }
    };
    refSelect.addEventListener('change', paintRefListen);
    analyzeBtn.addEventListener('click', async () => {
        const ref = selectedRefObj();
        if (!ref || busy) return;
        busy = true;
        renderWorkspace(container, data, { statusText: '正在分析参考原片音轨，请稍候…' });
        try {
            const resp = await api.soundtrackListen(data.slug, {
                referenceId: ref.id,
                backend: backendSelect.value || 'auto',
                video: data.selectedVideo,
            });
            currentData = resp.soundtrack;
            busy = false;
            emitBadge(currentData);
            renderWorkspace(container, currentData, {
                statusText: `分析完成：${resp.result.bpm} BPM · ${resp.result.key} · ${resp.result.style}`,
            });
            notify(`参考配乐分析完成（${resp.result.bpm} BPM · ${resp.result.key}）。`);
        } catch (error) {
            busy = false;
            renderWorkspace(container, data, { statusText: error.message, statusError: true });
        }
    });
    paintRefListen();
    refSec.append(refBody);
    wrap.append(refSec);

    // ── Section 2: Soundtrack Design & Pure-Code Synthesis ────────
    const designSec = node('section', 'st-card');
    const designHead = node('div', 'st-card-head');
    designHead.append(node('div', '', ''));
    designHead.firstChild.append(
        node('h4', '', '2. 纯代码原创配乐设计与合成'),
        node('p', '', '基于参考蓝图重新生成原创和声与动机，100% 确定性合成 48 kHz 立体声 WAV 并自动回写视觉包络。'),
    );
    if (data.filmSynced) {
        designHead.append(node('span', 'st-pill is-ok', '✓ 已同步 film.json（音画同源）'));
    }
    designSec.append(designHead);

    const bp = data.blueprint;
    const defaultListen = selectedRefObj()?.listen;
    const form = node('form', 'st-form');

    const grid = node('div', 'st-form-grid');

    const styleField = node('label', 'st-field');
    styleField.append(document.createTextNode('编曲风格'));
    const styleSelect = node('select');
    for (const s of data.styles || []) styleSelect.append(new Option(s.label, s.id));
    styleSelect.value = bp?.style || defaultListen?.style || 'slap-house';
    styleField.append(styleSelect);

    const bpmField = node('label', 'st-field');
    bpmField.append(document.createTextNode('速度 BPM'));
    const bpmInput = node('input');
    bpmInput.type = 'number';
    bpmInput.step = '0.01';
    bpmInput.min = '55';
    bpmInput.max = '190';
    bpmInput.value = String(bp?.bpm ?? defaultListen?.bpm ?? 120);
    bpmField.append(bpmInput);

    const keyField = node('label', 'st-field');
    keyField.append(document.createTextNode('主调 Key'));
    const keySelect = node('select');
    for (const k of data.keys || ['F', 'A', 'C']) keySelect.append(new Option(k, k));
    keySelect.value = bp?.key || defaultListen?.key || 'F';
    keyField.append(keySelect);

    const scaleField = node('label', 'st-field');
    scaleField.append(document.createTextNode('调式 Scale'));
    const scaleSelect = node('select');
    scaleSelect.append(new Option('小调 (minor)', 'minor'), new Option('大调 (major)', 'major'));
    scaleSelect.value = bp?.scale || defaultListen?.scale || 'minor';
    scaleField.append(scaleSelect);

    const seedField = node('label', 'st-field');
    seedField.append(document.createTextNode('随机种子 Seed'));
    const seedRow = node('div', 'st-seed-row');
    const seedInput = node('input');
    seedInput.type = 'number';
    seedInput.min = '0';
    seedInput.step = '1';
    seedInput.value = String(bp?.seed ?? randomSeed());
    const diceBtn = node('button', 'btn btn-ghost st-dice', '🎲 换一首');
    diceBtn.type = 'button';
    diceBtn.title = '随机切换新种子，生成全新旋律动机';
    diceBtn.addEventListener('click', () => { seedInput.value = String(randomSeed()); });
    seedRow.append(seedInput, diceBtn);
    seedField.append(seedRow);

    const rendererField = node('label', 'st-field');
    rendererField.append(document.createTextNode('合成引擎'));
    const rendererSelect = node('select');
    rendererSelect.append(
        new Option('内置纯代码 DSP（零依赖）', 'dsp'),
        new Option('MIDI + FluidSynth（需本机安装）', 'fluidsynth'),
    );
    rendererSelect.value = bp?.rendered?.renderer === 'fluidsynth' ? 'fluidsynth' : 'dsp';
    rendererField.append(rendererSelect);

    grid.append(styleField, bpmField, keyField, scaleField, seedField, rendererField);
    form.append(grid);

    const formActions = node('div', 'st-form-actions');
    const submitBtn = node('button', 'btn btn-primary', bp ? '按参数重新生成并合成配乐' : '生成蓝图并合成配乐');
    submitBtn.type = 'submit';
    submitBtn.disabled = busy || !defaultListen;
    if (!defaultListen) submitBtn.title = '请先完成上方「分析原片配乐」';

    const rerenderBtn = node('button', 'btn btn-ghost', '仅重新合成当前蓝图');
    rerenderBtn.type = 'button';
    rerenderBtn.disabled = busy || !bp;

    formActions.append(submitBtn, rerenderBtn);
    if (!defaultListen) {
        formActions.append(node('span', 'st-hint', '提示：先点击上方「分析原片配乐」提取节奏与段落。'));
    }
    form.append(formActions);

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (busy) return;
        busy = true;
        renderWorkspace(container, data, { statusText: '正在生成原创乐谱并离线合成 48 kHz 配乐…' });
        try {
            const resp = await api.soundtrackDesign(data.slug, {
                video: data.selectedVideo,
                referenceId: selectedRefObj()?.id,
                style: styleSelect.value,
                bpm: Number(bpmInput.value),
                key: keySelect.value,
                scale: scaleSelect.value,
                seed: Number(seedInput.value),
                renderer: rendererSelect.value,
                render: true,
            });
            currentData = resp.soundtrack;
            busy = false;
            emitBadge(currentData);
            renderWorkspace(container, currentData, {
                statusText: `已合成配乐（${resp.designed.bpm} BPM · ${resp.designed.key} · ${resp.designed.style} · seed=${resp.designed.seed}）${resp.designed.syncedFilm ? '，并同步 film.json' : ''}`,
            });
            notify('纯代码配乐已合成，可以直接试听。');
        } catch (error) {
            busy = false;
            renderWorkspace(container, data, { statusText: error.message, statusError: true });
        }
    });

    rerenderBtn.addEventListener('click', async () => {
        if (busy || !bp) return;
        busy = true;
        renderWorkspace(container, data, { statusText: '正在按当前 soundtrack.json 重新合成 WAV…' });
        try {
            const resp = await api.soundtrackRender(data.slug, {
                video: data.selectedVideo,
                renderer: rendererSelect.value,
            });
            currentData = resp.soundtrack;
            busy = false;
            emitBadge(currentData);
            renderWorkspace(container, currentData, {
                statusText: `已重新合成配乐（${resp.rendered.renderer} · ${formatBytes(resp.rendered.bytes)}）`,
            });
            notify('配乐 WAV 已更新。');
        } catch (error) {
            busy = false;
            renderWorkspace(container, data, { statusText: error.message, statusError: true });
        }
    });

    designSec.append(form);
    wrap.append(designSec);

    // ── Section 3: Audition Player & Live Section Beat Tracker ────
    const playSec = node('section', 'st-card');
    const playHead = node('div', 'st-card-head');
    playHead.append(node('div', '', ''));
    playHead.firstChild.append(
        node('h4', '', '3. 试听与段落卡点核对'),
        node('p', '', '点击任意段落卡片可跳转试听；播放时实时高亮当前段落与节拍脉冲。'),
    );
    if (data.wavUrl) {
        const dl = node('a', 'btn btn-ghost', `↓ 下载 WAV${data.wavBytes ? ` (${formatBytes(data.wavBytes)})` : ''}`);
        dl.href = `./${data.wavUrl}&download=1`;
        dl.download = '';
        playHead.append(dl);
    }
    playSec.append(playHead);

    if (!data.wavUrl || !bp) {
        playSec.append(node('p', 'st-muted', '当前目标包还没有合成好的配乐。在上方点击「生成蓝图并合成配乐」后即可在此试听。'));
    } else {
        const playerRow = node('div', 'st-player-row');
        const audio = node('audio', 'st-audio');
        audio.controls = true;
        audio.preload = 'metadata';
        audio.src = `./${data.wavUrl}`;
        activeAudioEl = audio;

        const liveBadge = node('div', 'st-live-readout');
        const beatDot = node('span', 'st-beat-dot');
        const liveText = node('span', '', `${bp.bpm} BPM · ${bp.key} ${bp.scale} · 和声 ${(bp.chordDegrees || []).join(' - ')}`);
        liveBadge.append(beatDot, liveText);
        playerRow.append(audio, liveBadge);
        playSec.append(playerRow);

        const onsetMeta = node('div', 'st-onset-meta');
        onsetMeta.append(
            node('span', '', `底鼓 Kick ${bp.onsetCounts?.kick ?? 0}`),
            node('span', '', `军鼓 Snare ${bp.onsetCounts?.snare ?? 0}`),
            node('span', '', `踩镲 Hat ${bp.onsetCounts?.hat ?? 0}`),
            node('span', '', `转场重击 Hit ${bp.onsetCounts?.hit ?? 0}`),
            node('span', '', `Seed ${bp.seed}`),
        );
        playSec.append(onsetMeta);

        if (bp.sections?.length) {
            const strip = node('div', 'st-section-strip');
            const totalDur = Math.max(0.1, Number(bp.duration) || 1);
            const cards = [];
            for (const sec of bp.sections) {
                const span = Math.max(0.2, (sec.end ?? totalDur) - (sec.start ?? 0));
                const btn = node('button', `st-sec-chip role-${sec.role || 'groove'}`);
                btn.type = 'button';
                btn.style.flexGrow = String(Math.max(1, Math.round(span * 10)));
                btn.append(
                    node('strong', '', sec.name),
                    node('span', '', `${sec.start}–${sec.end}s`),
                    node('small', '', `${sec.role}${sec.drums ? ' · 鼓组' : ' · 铺垫'}`),
                );
                btn.addEventListener('click', () => {
                    audio.currentTime = Number(sec.start) || 0;
                    audio.play().catch(() => {});
                });
                cards.push({ sec, el: btn });
                strip.append(btn);
            }
            playSec.append(strip);

            const period = 60 / Math.max(30, Number(bp.bpm) || 120);
            const firstBeat = bp.beats?.[0] ?? 0;
            const updateTracker = () => {
                const t = audio.currentTime || 0;
                for (const item of cards) {
                    const active = t >= item.sec.start && t < item.sec.end;
                    item.el.classList.toggle('is-active', active);
                }
                const beatIdx = Math.max(0, Math.floor((t - firstBeat) / period));
                const phase = (((t - firstBeat) / period) % 1 + 1) % 1;
                beatDot.classList.toggle('is-pulse', !audio.paused && phase < 0.22);
                const activeSec = cards.find(c => t >= c.sec.start && t < c.sec.end)?.sec;
                liveText.textContent = activeSec
                    ? `${activeSec.name} (${activeSec.role}) · 第 ${beatIdx + 1} 拍 · ${t.toFixed(2)}s`
                    : `${bp.bpm} BPM · ${bp.key} ${bp.scale} · ${t.toFixed(2)}s`;
            };
            audio.addEventListener('timeupdate', updateTracker);
            audio.addEventListener('seeked', updateTracker);
            audio.addEventListener('pause', () => beatDot.classList.remove('is-pulse'));
        }
    }

    wrap.append(playSec);
    container.append(wrap);
}

function emitBadge(data) {
    if (!onBadgeUpdate) return;
    if (data?.blueprint?.bpm) onBadgeUpdate(`${data.blueprint.bpm} BPM`);
    else if (data?.references?.[0]?.listen?.bpm) onBadgeUpdate(`${data.references[0].listen.bpm} BPM`);
    else onBadgeUpdate('');
}

async function loadAndRender(container, slug, video) {
    const seq = ++mountSeq;
    container.replaceChildren(node('p', 'st-loading', '正在读取配乐工坊…'));
    try {
        const data = await api.soundtrack(slug, video);
        if (seq !== mountSeq || currentSlug !== slug) return;
        currentData = data;
        currentVideo = data.selectedVideo || '';
        emitBadge(data);
        renderWorkspace(container, data);
    } catch (error) {
        if (seq !== mountSeq) return;
        container.replaceChildren(node('p', 'st-status is-error', error.message || '无法加载配乐工坊。'));
    }
}

export function mountSoundtrack(project, { onBadge } = {}) {
    const container = $('#soundtrack-workspace');
    if (!container || !project?.slug) return;
    onBadgeUpdate = onBadge || null;
    if (currentSlug !== project.slug) {
        currentSlug = project.slug;
        currentVideo = '';
        currentData = null;
    }
    void loadAndRender(container, project.slug, currentVideo || undefined);
}

export function unmountSoundtrack() {
    mountSeq += 1;
    clearAudio();
}
