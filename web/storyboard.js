/** 分镜看板与后台素材队列前端：展示已复刻秒数、分幕进度、锚点、三联对比卡片与乱序批量出图/出片控制。 */
import { api } from './api.js';
import { $, node, button, notify, mediaUrl } from './ui.js';

const STATUS_LABELS = {
    pending: '待出图',
    queued: '排队中',
    generating_keyframe: '出图中',
    keyframe_ready: '待出片',
    generating_video: '出片中',
    video_ready: '待审阅',
    approved: '已通过',
    failed: '失败',
    uncertain: '远端待核对',
    code_only: '代码绘制',
};

const ANCHOR_LABELS = {
    front: '正面',
    profile: '3/4 侧脸',
    half: '半身',
    full: '全身',
};

let currentSlug = null;
let currentBoard = null;
let pollTimer = 0;
let pollToken = 0;
let selectedIds = new Set();
let openPromptIds = new Set();
let anchorsOpen = false;
let filterState = { act: 'all', cls: 'all', status: 'all', query: '' };
let batchConfig = { concurrency: 3, videoMode: 'turbo', force: false };
let statusMessage = '';
let lightbox = null;
let onSummaryChanged = null;

function safeUrl(rel) {
    return rel ? mediaUrl(`./${rel}`) : null;
}

function formatSec(value) {
    const num = Number(value) || 0;
    return `${num.toFixed(1)}s`;
}

function formatRange(start, end, duration) {
    return `${Number(start || 0).toFixed(2)}–${Number(end || 0).toFixed(2)}s · ${Number(duration || 0).toFixed(2)}s`;
}

function hasActiveQueue(queue) {
    if (!queue) return false;
    return Boolean(
        (queue.imageRunning?.length || 0)
        + (queue.imageQueued?.length || 0)
        + (queue.videoRunning?.length || 0)
        + (queue.videoQueued?.length || 0),
    );
}

function ensureLightbox() {
    if (lightbox) return lightbox;
    const box = node('div', 'sb-lightbox');
    box.hidden = true;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    const img = node('img');
    const bar = node('div', 'sb-lightbox-bar');
    const caption = node('span');
    const closeBtn = button('sb-btn', '关闭', () => { box.hidden = true; });
    bar.append(caption, closeBtn);
    box.append(img, bar);
    box.addEventListener('click', (event) => {
        if (event.target === box) box.hidden = true;
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !box.hidden) box.hidden = true;
    });
    document.body.append(box);
    lightbox = { box, img, caption };
    return lightbox;
}

function openLightbox(src, title) {
    if (!src) return;
    const lb = ensureLightbox();
    lb.img.src = src;
    lb.img.alt = title || '';
    lb.caption.textContent = title || '';
    lb.box.hidden = false;
}

function filteredShots(board) {
    const shots = board?.shots || [];
    const q = filterState.query.trim().toLowerCase();
    return shots.filter((shot) => {
        if (filterState.act !== 'all' && shot.act !== filterState.act) return false;
        if (filterState.cls !== 'all') {
            const bucket = shot.cls.startsWith('ST') ? 'ST' : shot.cls;
            if (bucket !== filterState.cls) return false;
        }
        if (filterState.status !== 'all' && shot.status !== filterState.status) return false;
        if (q) {
            const haystack = `${shot.id} ${shot.desc} ${shot.text} ${shot.look || ''}`.toLowerCase();
            if (!haystack.includes(q)) return false;
        }
        return true;
    });
}

function setStatus(text) {
    statusMessage = text || '';
    const el = $('#sb-status-note');
    if (el) el.textContent = statusMessage;
}

async function runAction(task, successText) {
    try {
        const result = await task();
        if (successText) setStatus(typeof successText === 'function' ? successText(result) : successText);
        await refreshBoard();
    } catch (error) {
        const msg = error?.message || '操作失败，请稍后重试。';
        setStatus(msg);
        notify(msg);
    }
}

function renderSummary(board) {
    const s = board.summary;
    const card = node('section', 'sb-card');

    const top = node('div', 'sb-summary-top');
    const headline = node('div', 'sb-headline');
    headline.append(node('span', 'sb-headline-eyebrow', `分镜复刻进度 · ${board.engine ? `${board.engine} 引擎` : '代码视频'}${board.currentStage ? ` · 阶段 ${board.currentStage}` : ''}`));
    const val = node('div', 'sb-headline-value');
    val.append(document.createTextNode(`已复刻 ${formatSec(s.remadeDurationSec)} / ${formatSec(s.totalDurationSec)}`));
    val.append(node('small', '', `${s.progressPercent}%`));
    headline.append(val);

    const actions = node('div', 'sb-badges');
    const refreshBtn = button('sb-btn', '↻ 刷新分镜', () => { void refreshBoard(); });
    actions.append(refreshBtn);
    top.append(headline, actions);
    card.append(top);

    const bar = node('div', 'sb-progress-bar');
    const fill = node('div', 'sb-progress-fill');
    fill.style.width = `${Math.max(0, Math.min(100, s.progressPercent))}%`;
    bar.append(fill);
    card.append(bar);

    const metrics = node('div', 'sb-metrics');
    const q = board.queue || {};
    const imgActive = (q.imageRunning?.length || 0) + (q.imageQueued?.length || 0);
    const vidActive = (q.videoRunning?.length || 0) + (q.videoQueued?.length || 0);
    const items = [
        ['关键帧（双参考）', `${s.keyframeShotsDone} / ${s.keyframeShotsTotal} 镜`, `已覆盖 ${formatSec(s.keyframeCoveredSec)}`],
        ['ComfyUI 出片', `${s.videoShotsDone} / ${s.videoShotsTotal} 镜`, `已出片 ${formatSec(s.videoDoneSec)} / ${formatSec(s.videoDurationSec)}`],
        ['人工审阅通过', `${s.approvedShots} / ${s.totalShots} 镜`, `通过时长 ${formatSec(s.approvedDurationSec)} · GFX ${s.gfxShotsTotal} 镜`],
        ['后台双通道队列', `出图 ${imgActive} · 出片 ${vidActive}`, `出图并发 ${q.imageConcurrency || 3} · GPU 单卡串行`],
    ];
    for (const [label, main, sub] of items) {
        const box = node('div', 'sb-metric');
        box.append(node('span', 'sb-metric-label', label), node('strong', 'sb-metric-value', main), node('span', 'sb-metric-sub', sub));
        metrics.append(box);
    }
    card.append(metrics);

    if (Array.isArray(s.acts) && s.acts.length) {
        const actsRow = node('div', 'sb-acts');
        for (const act of s.acts) {
            const active = filterState.act === act.name;
            const btn = button('sb-act-btn', '', () => {
                filterState.act = filterState.act === act.name ? 'all' : act.name;
                renderBoard();
            });
            btn.setAttribute('aria-pressed', String(active));
            const head = node('div', 'sb-act-head');
            head.append(node('span', '', `第 ${act.name} 幕`), node('span', '', `${act.progressPercent}%`));
            const meta = node('div', 'sb-act-meta', `${formatSec(act.remadeDurationSec)} / ${formatSec(act.totalDurationSec)} · 出片 ${act.videoShotsDone}/${act.videoShotsTotal} · 首帧 ${act.keyframeShotsDone}/${act.keyframeShotsTotal}`);
            const mini = node('div', 'sb-act-mini');
            const mFill = node('span');
            mFill.style.width = `${act.progressPercent}%`;
            mini.append(mFill);
            btn.append(head, meta, mini);
            actsRow.append(btn);
        }
        card.append(actsRow);
    }
    return card;
}

function renderAnchors(board) {
    const anchors = board.anchors || [];
    const looks = board.looks || [];
    if (!anchors.length && !looks.length) return null;
    const details = node('details', 'sb-details');
    details.open = anchorsOpen;
    details.addEventListener('toggle', () => { anchorsOpen = details.open; });

    const frozenCount = anchors.filter((a) => a.frozen).length;
    const summary = node('summary');
    summary.append(
        node('span', '', '主角定妆锚点与 LOOK 资产'),
        node('span', 'sb-details-meta', `锚点 ${frozenCount}/${anchors.length} 已冻结 · LOOK ${looks.length} 项`),
    );
    details.append(summary);

    const grid = node('div', 'sb-anchors-grid');
    for (const anchor of anchors) {
        const card = node('div', 'sb-anchor-card');
        const url = safeUrl(anchor.url);
        if (url) {
            const img = node('img', 'sb-anchor-thumb');
            img.src = url;
            img.alt = ANCHOR_LABELS[anchor.key] || anchor.key;
            img.loading = 'lazy';
            img.addEventListener('click', () => openLightbox(url, `锚点 · ${ANCHOR_LABELS[anchor.key] || anchor.key}`));
            card.append(img);
        } else {
            card.append(node('div', 'sb-slot-empty', '未生成'));
        }
        const foot = node('div', 'sb-anchor-foot');
        foot.append(node('span', '', ANCHOR_LABELS[anchor.key] || anchor.key));
        const freezeBtn = button('sb-btn', anchor.frozen ? '已冻结' : '冻结', () => {
            void runAction(
                () => api.storyboardFreezeAnchor(currentSlug, anchor.key, !anchor.frozen),
                anchor.frozen ? `已解冻锚点 ${anchor.key}` : `已冻结锚点 ${anchor.key}`,
            );
        });
        foot.append(freezeBtn);
        card.append(foot);
        grid.append(card);
    }
    for (const look of looks) {
        const card = node('div', 'sb-anchor-card');
        const url = safeUrl(look.url);
        if (url) {
            const img = node('img', 'sb-anchor-thumb');
            img.src = url;
            img.alt = look.label || look.key;
            img.loading = 'lazy';
            img.addEventListener('click', () => openLightbox(url, `LOOK · ${look.label || look.key}`));
            card.append(img);
        } else {
            card.append(node('div', 'sb-slot-empty', '待出图'));
        }
        const foot = node('div', 'sb-anchor-foot');
        foot.append(node('span', '', look.label || look.key), node('span', 'sb-badge', look.status));
        card.append(foot);
        grid.append(card);
    }
    details.append(grid);
    return details;
}

function renderQueuePanel(board) {
    const q = board.queue || {};
    const active = [
        ...(q.imageRunning || []).map((j) => ({ ...j, label: `出图中 ${j.shotId}` })),
        ...(q.videoRunning || []).map((j) => ({ ...j, label: `GPU 出片中 ${j.shotId} (${j.mode || 'turbo'})` })),
        ...(q.imageQueued || []).map((j) => ({ ...j, label: `排队出图 ${j.shotId}` })),
        ...(q.videoQueued || []).map((j) => ({ ...j, label: `排队出片 ${j.shotId} (${j.mode || 'turbo'})` })),
    ];
    const recent = (q.recent || []).slice(0, 8);
    if (!active.length && !recent.length && !(board.blockers || []).length) return null;

    const panel = node('section', 'sb-queue-panel');
    const head = node('div', 'sb-queue-head');
    head.append(node('strong', '', `后台双通道队列（运行中 ${(q.imageRunning?.length || 0) + (q.videoRunning?.length || 0)} · 排队 ${(q.imageQueued?.length || 0) + (q.videoQueued?.length || 0)}）`));
    if (active.length) {
        const stopAll = button('sb-btn sb-btn-danger', '停止全部排队', () => {
            void runAction(() => api.storyboardCancelQueue(currentSlug), (res) => `已取消 ${res.cancelled || 0} 个队列任务`);
        });
        head.append(stopAll);
    }
    panel.append(head);

    if (active.length) {
        const list = node('div', 'sb-queue-list');
        for (const job of active) {
            const pill = node('span', `sb-job-pill ${job.status === 'running' ? 'is-running' : ''}`);
            pill.append(node('span', '', job.label));
            const cancelBtn = button('', '×', () => {
                void runAction(() => api.storyboardCancelJob(currentSlug, job.id), `已取消 ${job.shotId}`);
            });
            cancelBtn.title = '取消该任务';
            pill.append(cancelBtn);
            list.append(pill);
        }
        panel.append(list);
    }

    if (recent.length) {
        const list = node('div', 'sb-queue-list');
        for (const job of recent) {
            const ok = job.status === 'completed';
            const pill = node('span', `sb-job-pill ${job.status === 'failed' ? 'is-failed' : ''}`);
            const text = `${job.kind === 'keyframe' ? '出图' : '出片'} ${job.shotId} · ${ok ? '完成' : job.status}${job.gpuSeconds ? ` (${job.gpuSeconds}s)` : ''}${job.error ? `：${job.error}` : ''}`;
            pill.textContent = text;
            list.append(pill);
        }
        panel.append(list);
    }
    return panel;
}

function renderToolbar(board, visible) {
    const card = node('section', 'sb-card sb-toolbar');

    const filterRow = node('div', 'sb-filter-row');
    const actSelect = node('select');
    actSelect.append(new Option('全部幕', 'all'));
    for (const act of board.summary?.acts || []) actSelect.append(new Option(`第 ${act.name} 幕`, act.name));
    actSelect.value = filterState.act;
    actSelect.addEventListener('change', () => { filterState.act = actSelect.value; renderBoard(); });
    const actLabel = node('label', '', '幕');
    actLabel.append(actSelect);

    const clsSelect = node('select');
    for (const [v, label] of [['all', '全部分级'], ['MF', 'MF 多角度'], ['R2V', 'R2V 口型'], ['CN', 'CN 姿态'], ['ST', 'ST 静帧'], ['GFX', 'GFX 代码']]) {
        clsSelect.append(new Option(label, v));
    }
    clsSelect.value = filterState.cls;
    clsSelect.addEventListener('change', () => { filterState.cls = clsSelect.value; renderBoard(); });
    const clsLabel = node('label', '', '分级');
    clsLabel.append(clsSelect);

    const stSelect = node('select');
    stSelect.append(new Option('全部状态', 'all'));
    for (const [k, label] of Object.entries(STATUS_LABELS)) stSelect.append(new Option(label, k));
    stSelect.value = filterState.status;
    stSelect.addEventListener('change', () => { filterState.status = stSelect.value; renderBoard(); });
    const stLabel = node('label', '', '状态');
    stLabel.append(stSelect);

    const search = node('input');
    search.type = 'search';
    search.placeholder = '搜索镜号 / 画面 / 屏幕字';
    search.value = filterState.query;
    search.addEventListener('input', () => { filterState.query = search.value; renderBoard(); });

    const countSpan = node('span', 'sb-status-note', `显示 ${visible.length} / ${board.shots.length} 镜 · 已选 ${selectedIds.size} 镜`);
    filterRow.append(actLabel, clsLabel, stLabel, search, countSpan);

    const batchRow = node('div', 'sb-batch-row');
    const selectVisibleBtn = button('sb-btn', '全选当前筛选', () => {
        for (const shot of visible) {
            if (shot.category !== 'gfx') selectedIds.add(shot.id);
        }
        renderBoard();
    });
    const clearBtn = button('sb-btn', '清空选择', () => {
        selectedIds.clear();
        renderBoard();
    });

    const concSelect = node('select');
    for (const n of [1, 2, 3, 4, 5, 6]) concSelect.append(new Option(`${n} 路并发`, String(n)));
    concSelect.value = String(batchConfig.concurrency);
    concSelect.addEventListener('change', () => { batchConfig.concurrency = Number(concSelect.value) || 3; });
    const concLabel = node('label', '', '出图并发');
    concLabel.append(concSelect);

    const modeSelect = node('select');
    modeSelect.append(new Option('4 步加速 (turbo)', 'turbo'), new Option('20 步全步数 (full)', 'full'));
    modeSelect.value = batchConfig.videoMode;
    modeSelect.addEventListener('change', () => { batchConfig.videoMode = modeSelect.value; });
    const modeLabel = node('label', '', '出片档位');
    modeLabel.append(modeSelect);

    const forceCheck = node('input');
    forceCheck.type = 'checkbox';
    forceCheck.checked = batchConfig.force;
    forceCheck.addEventListener('change', () => { batchConfig.force = forceCheck.checked; });
    const forceLabel = node('label');
    forceLabel.append(forceCheck, document.createTextNode('强制重跑已完成'));

    const batchKfBtn = button('sb-btn sb-btn-primary', '并发生成关键帧', () => {
        const ids = [...selectedIds];
        if (!ids.length) return;
        void runAction(
            () => api.storyboardEnqueue(currentSlug, { kind: 'keyframe', shotIds: ids, concurrency: batchConfig.concurrency, force: batchConfig.force }),
            (res) => `已入队 ${res.queued?.length || 0} 镜并发出图（跳过 ${res.skipped?.length || 0} 镜）`,
        );
    });
    batchKfBtn.disabled = selectedIds.size === 0;

    const batchVidBtn = button('sb-btn sb-btn-primary', '加入 GPU 出片队列', () => {
        const ids = [...selectedIds];
        if (!ids.length) return;
        void runAction(
            () => api.storyboardEnqueue(currentSlug, { kind: 'video', shotIds: ids, mode: batchConfig.videoMode, force: batchConfig.force }),
            (res) => `已入队 ${res.queued?.length || 0} 镜排队出片（跳过 ${res.skipped?.length || 0} 镜）`,
        );
    });
    batchVidBtn.disabled = selectedIds.size === 0;

    const batchApproveBtn = button('sb-btn', '批量通过', () => {
        const ids = [...selectedIds];
        if (!ids.length) return;
        void runAction(
            () => api.storyboardReview(currentSlug, { shotIds: ids, decision: 'approve' }),
            (res) => `已标记 ${res.updated || ids.length} 镜通过`,
        );
    });
    batchApproveBtn.disabled = selectedIds.size === 0;

    const statusNote = node('span', 'sb-status-note', statusMessage);
    statusNote.id = 'sb-status-note';

    batchRow.append(selectVisibleBtn, clearBtn, concLabel, modeLabel, forceLabel, batchKfBtn, batchVidBtn, batchApproveBtn, statusNote);
    card.append(filterRow, batchRow);
    return card;
}

function renderMediaSlot(label, { imageUrl, videoUrl, emptyText, zoomTitle }) {
    const slot = node('div', 'sb-slot');
    slot.append(node('div', 'sb-slot-label', label));
    if (videoUrl) {
        const video = node('video', 'sb-slot-media');
        video.src = videoUrl;
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        slot.append(video);
    } else if (imageUrl) {
        const img = node('img', 'sb-slot-media sb-slot-img');
        img.src = imageUrl;
        img.alt = zoomTitle || label;
        img.loading = 'lazy';
        img.addEventListener('click', () => openLightbox(imageUrl, zoomTitle || label));
        slot.append(img);
    } else {
        slot.append(node('div', 'sb-slot-empty', emptyText || '暂无'));
    }
    return slot;
}

function renderShotCard(shot) {
    const card = node('article', `sb-shot${selectedIds.has(shot.id) ? ' is-selected' : ''}`);
    const head = node('div', 'sb-shot-head');
    const titleWrap = node('label', 'sb-shot-title');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedIds.has(shot.id);
    checkbox.disabled = shot.category === 'gfx';
    checkbox.addEventListener('change', () => {
        if (checkbox.checked) selectedIds.add(shot.id);
        else selectedIds.delete(shot.id);
        renderBoard();
    });
    titleWrap.append(checkbox, node('span', '', shot.id), node('span', 'sb-shot-time', formatRange(shot.start, shot.end, shot.duration)));

    const badges = node('div', 'sb-badges');
    badges.append(node('span', 'sb-badge', `第${shot.act}幕`), node('span', 'sb-badge', shot.cls));
    const stBadge = node('span', 'sb-badge', STATUS_LABELS[shot.status] || shot.status);
    stBadge.dataset.status = shot.status;
    badges.append(stBadge);
    head.append(titleWrap, badges);
    card.append(head);

    const triptych = node('div', 'sb-triptych');
    triptych.append(
        renderMediaSlot('原片抽帧', {
            imageUrl: safeUrl(shot.referenceFrameUrl),
            emptyText: '无抽帧',
            zoomTitle: `${shot.id} · 原片抽帧 (${formatSec(shot.start)})`,
        }),
        renderMediaSlot('生成首帧', {
            imageUrl: safeUrl(shot.keyframe?.url),
            emptyText: shot.category === 'gfx' ? '代码绘制' : '待出图',
            zoomTitle: `${shot.id} · 生成首帧`,
        }),
        renderMediaSlot(shot.video?.mode ? `出片 (${shot.video.mode})` : '生成片段', {
            videoUrl: safeUrl(shot.video?.url),
            emptyText: shot.category === 'gfx' ? '代码绘制' : shot.category === 'static' ? '静帧推镜' : '待出片',
            zoomTitle: `${shot.id} · 出片`,
        }),
    );
    card.append(triptych);

    if (shot.desc) card.append(node('p', 'sb-shot-desc', shot.desc));
    if (shot.text) card.append(node('p', 'sb-shot-text', `屏幕字：${shot.text}`));
    if (shot.reviewNote) card.append(node('p', 'sb-shot-text', `备注：${shot.reviewNote}`));
    if (shot.lastError) card.append(node('p', 'sb-shot-error', `错误：${shot.lastError}`));

    const actions = node('div', 'sb-shot-actions');
    if (shot.category !== 'gfx') {
        actions.append(button('sb-btn', shot.keyframe ? '重出首帧' : '出首帧', () => {
            void runAction(
                () => api.storyboardEnqueue(currentSlug, { kind: 'keyframe', shotIds: [shot.id], concurrency: batchConfig.concurrency, force: Boolean(shot.keyframe) }),
                (res) => res.queued?.length ? `已入队生成 ${shot.id} 首帧` : `已跳过：${res.skipped?.[0]?.reason || '已在队列'}`,
            );
        }));
    }
    if (shot.category === 'video') {
        const vidBtn = button('sb-btn', shot.video?.url ? `重出片(${batchConfig.videoMode})` : `排队出片(${batchConfig.videoMode})`, () => {
            void runAction(
                () => api.storyboardEnqueue(currentSlug, { kind: 'video', shotIds: [shot.id], mode: batchConfig.videoMode, force: Boolean(shot.video?.url || shot.status === 'uncertain') }),
                (res) => res.queued?.length ? `已入队 GPU 出片 ${shot.id}` : `已跳过：${res.skipped?.[0]?.reason || '缺少首帧'}`,
            );
        });
        vidBtn.disabled = !shot.keyframe;
        actions.append(vidBtn);
    }
    actions.append(
        button('sb-btn', shot.approved ? '取消通过' : '通过', () => {
            void runAction(
                () => api.storyboardReview(currentSlug, { shotIds: [shot.id], decision: shot.approved ? 'reset' : 'approve' }),
                shot.approved ? `已取消 ${shot.id} 通过标记` : `已标记 ${shot.id} 通过`,
            );
        }),
        button('sb-btn', '打回', () => {
            void runAction(
                () => api.storyboardReview(currentSlug, { shotIds: [shot.id], decision: 'reject', note: '待重做' }),
                `已打回 ${shot.id}`,
            );
        }),
        button('sb-btn', openPromptIds.has(shot.id) ? '收起编辑' : '编辑提示词', () => {
            if (openPromptIds.has(shot.id)) openPromptIds.delete(shot.id);
            else openPromptIds.add(shot.id);
            renderBoard();
        }),
    );
    card.append(actions);

    if (openPromptIds.has(shot.id)) {
        const box = node('div', 'sb-prompt-box');
        const kfLabel = node('label', '', '自定义首帧生图提示词（留空则按双参考自动生成）');
        const kfArea = node('textarea');
        kfArea.rows = 3;
        kfArea.value = shot.prompt || '';
        kfLabel.append(kfArea);

        const vidLabel = node('label', '', '自定义出片动作提示词（留空则自动生成）');
        const vidArea = node('textarea');
        vidArea.rows = 2;
        vidArea.value = shot.videoPrompt || '';
        vidLabel.append(vidArea);

        const noteLabel = node('label', '', '审阅备注');
        const noteInput = node('input');
        noteInput.type = 'text';
        noteInput.value = shot.reviewNote || '';
        noteLabel.append(noteInput);

        const saveBtn = button('sb-btn sb-btn-primary', '保存单镜设置', () => {
            void runAction(
                () => api.storyboardShot(currentSlug, shot.id, {
                    prompt: kfArea.value,
                    videoPrompt: vidArea.value,
                    note: noteInput.value,
                }),
                `已保存 ${shot.id} 设置`,
            );
        });
        box.append(kfLabel, vidLabel, noteLabel, saveBtn);
        card.append(box);
    }
    return card;
}

function renderBoard() {
    const host = $('#storyboard-workspace');
    if (!host) return;
    if (!currentBoard) {
        host.replaceChildren(node('div', 'sb-empty', '正在读取分镜看板…'));
        return;
    }
    if (!currentBoard.available) {
        host.replaceChildren(node('div', 'sb-empty', '这个项目还没有分镜表 shots.json。先通过 Agent 拆镜或生成 shots.json 后即可在此查看进度与并行出图/出片。'));
        return;
    }
    const root = node('div', 'sb-root');
    root.append(renderSummary(currentBoard));
    const anchorsPanel = renderAnchors(currentBoard);
    if (anchorsPanel) root.append(anchorsPanel);
    const queuePanel = renderQueuePanel(currentBoard);
    if (queuePanel) root.append(queuePanel);

    const visible = filteredShots(currentBoard);
    root.append(renderToolbar(currentBoard, visible));

    if (!visible.length) {
        root.append(node('div', 'sb-empty', '当前筛选条件下没有匹配的镜头。'));
    } else {
        const grid = node('div', 'sb-grid');
        for (const shot of visible) grid.append(renderShotCard(shot));
        root.append(grid);
    }
    host.replaceChildren(root);
}

function schedulePoll(token) {
    clearTimeout(pollTimer);
    if (token !== pollToken || !currentSlug) return;
    if (!hasActiveQueue(currentBoard?.queue)) return;
    pollTimer = setTimeout(async () => {
        if (token !== pollToken || !currentSlug) return;
        // Skip DOM replacement while typing in a prompt editor textarea.
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'TEXTAREA' || (activeTag === 'INPUT' && document.activeElement?.type === 'text')) {
            schedulePoll(token);
            return;
        }
        await refreshBoard({ silent: true });
    }, 2000);
}

async function refreshBoard({ silent = false } = {}) {
    if (!currentSlug) return;
    const slug = currentSlug;
    const token = pollToken;
    try {
        const data = await api.storyboard(slug);
        if (token !== pollToken || currentSlug !== slug) return;
        currentBoard = data;
        if (onSummaryChanged && data?.summary) onSummaryChanged(data.summary);
        renderBoard();
        schedulePoll(token);
    } catch (error) {
        if (!silent) {
            const host = $('#storyboard-workspace');
            if (host) host.replaceChildren(node('div', 'sb-empty', `无法读取分镜看板：${error?.message || '请稍后重试'}`));
        }
    }
}

export function mountStoryboard(project, { onSummary } = {}) {
    onSummaryChanged = onSummary || null;
    const nextSlug = project?.slug || null;
    if (!nextSlug || !project?.hasStoryboard) {
        unmountStoryboard();
        return;
    }
    if (currentSlug !== nextSlug) {
        currentSlug = nextSlug;
        currentBoard = null;
        selectedIds = new Set();
        openPromptIds = new Set();
        filterState = { act: 'all', cls: 'all', status: 'all', query: '' };
        statusMessage = '';
    }
    pollToken += 1;
    clearTimeout(pollTimer);
    renderBoard();
    void refreshBoard();
}

export function unmountStoryboard() {
    pollToken += 1;
    clearTimeout(pollTimer);
    currentSlug = null;
    currentBoard = null;
    onSummaryChanged = null;
}
