import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { appError } from '../errors.js';
import { httpFetch } from '../http.js';
import { mediaProxy } from './config.js';
import { createHubClient, parseHubUrl } from './mcp-hub.js';

const MAX_JSON_INPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60 * 1000;
const PRIVATE_SEGMENTS = new Set(['.secrets', '.git']);
const PRIVATE_FILES = new Set(['.mcp.json', 'agent-runtime.json', 'video-remake.json']);
const PRIVATE_DIRS = new Set(['.codex', '.cursor', '.claude']);

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function inside(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isSensitiveRelative(relative) {
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
    const parts = relative.split(path.sep).filter(Boolean);
    if (!parts.length) return false;
    if (PRIVATE_SEGMENTS.has(parts[0]) || PRIVATE_DIRS.has(parts[0])) return true;
    if (parts.length === 1 && PRIVATE_FILES.has(parts[0])) return true;
    return false;
}

async function resolveSafePath(workspace, targetPath, { allowOutside = false } = {}, settings = {}) {
    if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
        throw appError('INVALID_INPUT', '文件路径不能为空。');
    }
    const suppliedRoot = path.resolve(workspace);
    const root = await fs.realpath(suppliedRoot);
    const resolved = path.resolve(suppliedRoot, targetPath.trim());
    const normalized = inside(suppliedRoot, resolved)
        ? path.resolve(root, path.relative(suppliedRoot, resolved))
        : resolved;
    if (!allowOutside && !inside(root, normalized)) {
        throw appError('INVALID_INPUT', '文件路径不能超出当前项目工作区。');
    }
    const relative = path.relative(root, normalized);
    if (isSensitiveRelative(relative)) {
        throw appError('INVALID_INPUT', '禁止读写项目私密配置或凭据目录。');
    }
    if (settings.hubTokenFile) {
        let tokenResolved = path.resolve(settings.hubTokenFile);
        try { tokenResolved = await fs.realpath(tokenResolved); } catch {}
        if (normalized === tokenResolved) {
            throw appError('INVALID_INPUT', '禁止读写项目 Hub 设备令牌文件。');
        }
    }
    return normalized;
}

async function readJsonFile(workspace, filePath, settings) {
    const resolved = await resolveSafePath(workspace, filePath, {}, settings);
    let stat;
    try { stat = await fs.lstat(resolved); }
    catch { throw appError('NOT_FOUND', `找不到输入文件: ${filePath}`); }
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw appError('INVALID_INPUT', `输入文件必须是普通文件: ${filePath}`);
    }
    if (stat.size > MAX_JSON_INPUT_BYTES) {
        throw appError('INVALID_INPUT', 'JSON 输入文件不能超过 2 MiB。');
    }
    const raw = await fs.readFile(resolved, 'utf8');
    try { return JSON.parse(raw); }
    catch { throw appError('INVALID_INPUT', `JSON 文件格式无效: ${filePath}`); }
}

function parseInlineJson(raw, label) {
    if (Buffer.byteLength(raw, 'utf8') > MAX_JSON_INPUT_BYTES) {
        throw appError('INVALID_INPUT', `${label} 不能超过 2 MiB。`);
    }
    try { return JSON.parse(raw); }
    catch { throw appError('INVALID_INPUT', `${label} 不是合法 JSON。`); }
}

async function openProjectHub(config, deps = {}) {
    const video = config.media?.video;
    if (!video || video.provider !== 'comfy-mcp') {
        throw appError('CONFIG_INVALID', 'Hub 命令要求 media.video.provider 为 comfy-mcp。');
    }
    const { hubUrl, hubTokenFile } = video.settings || {};
    if (!hubUrl || !hubTokenFile) {
        throw appError('CONFIG_INVALID', '请成对配置 media.video.hubUrl 与 media.video.hubTokenFile（或 COMFY_MCP_HUB_URL / COMFY_MCP_HUB_TOKEN_FILE）。');
    }
    let parsed;
    try { parsed = parseHubUrl(hubUrl); }
    catch { throw appError('CONFIG_INVALID', 'media.video.hubUrl 必须是无凭据、查询参数及片段的 HTTP(S) /mcp/<服务ID>。'); }
    const proxy = mediaProxy(config, 'video');
    const fetchImpl = httpFetch(proxy, deps.fetchImpl);
    const createClient = deps.createHubClient || createHubClient;
    const client = createClient(video.settings, {
        fetchImpl,
        ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
        ...(deps.transferTimeoutMs ? { transferTimeoutMs: deps.transferTimeoutMs } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
    });
    return { client, url: parsed.url, settings: video.settings };
}

function singleTarget(positionals, flagValue, label) {
    if (positionals.length > 1) {
        throw appError('INVALID_INPUT', `最多只允许一个位置参数（${label}）。`);
    }
    const value = flagValue ?? positionals[0];
    if (typeof value !== 'string' || !value.trim()) {
        throw appError('INVALID_INPUT', `请指定${label}。`);
    }
    return value.trim();
}

function optionalSingleText(positionals, flagValue, label) {
    if (positionals.length > 1) {
        throw appError('INVALID_INPUT', `最多只允许一个位置参数（${label}）。`);
    }
    const value = flagValue ?? positionals[0];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value.trim()) {
        throw appError('INVALID_INPUT', `${label}不能为空字符串。`);
    }
    return value.trim();
}

function isH3Text(text) {
    return /minimax.*h3|fasth3|\bh3\b|h3[-_\s]?max/i.test(String(text || ''));
}

function isForbiddenH3Template(name, meta) {
    const label = `${name || ''} ${meta?.title || ''}`;
    if (/^api_minimax_h3/i.test(String(name || ''))) return true;
    if (/\bh3[-_\s]?max\b/i.test(label)) return true;
    if (meta?.api === true && isH3Text(label)) return true;
    if (/^api_/i.test(String(name || '')) && isH3Text(label)) return true;
    return false;
}

function assertTemplateAllowed(name, { allowApi = false, meta } = {}) {
    if (isForbiddenH3Template(name, meta)) {
        throw appError(
            'HUB_POLICY_BLOCKED',
            `MiniMax H3 仅允许非 API 模板（video_minimax_h3_* 或 video_fastvideo_fasth3_*），禁止使用 ${name}。`,
        );
    }
    if ((/^api_/i.test(String(name || '')) || meta?.api === true) && !allowApi) {
        throw appError(
            'HUB_POLICY_BLOCKED',
            `模板 ${name} 为 API/计费模板；如确需使用非 H3 API 模板，请显式传入 --allow-api。`,
        );
    }
}

function assertWorkflowConfirmSpend(params, flags, { templateName = '' } = {}) {
    const cliConfirm = flags.confirmSpend === true;
    const paramConfirm = params?.confirm_spend;
    if (paramConfirm !== undefined && typeof paramConfirm !== 'boolean') {
        throw appError('INVALID_INPUT', 'confirm_spend 必须是布尔值。');
    }
    if (cliConfirm || paramConfirm === true) {
        if (isH3Text(templateName)) {
            throw appError('HUB_POLICY_BLOCKED', 'MiniMax H3 模板禁止传入 confirm_spend。');
        }
        if (!cliConfirm && paramConfirm === true) {
            throw appError('HUB_POLICY_BLOCKED', '参数中的 confirm_spend 必须通过命令行 --confirm-spend 显式确认。');
        }
        return true;
    }
    return false;
}

function extractTaskMeta(result) {
    const task = isPlainObject(result?.task) ? result.task : isPlainObject(result) && (result.task_id || result.status) ? result : null;
    const taskId = task?.id || result?.task_id || result?.id || null;
    const status = task?.status || result?.status || null;
    return { task, taskId, status };
}

function normalizePositiveInt(value, fallback, name) {
    if (value === undefined) return fallback;
    const num = Number(value);
    if (!Number.isInteger(num) || num <= 0) {
        throw appError('INVALID_INPUT', `${name} 必须是正整数（毫秒）。`);
    }
    return num;
}

function safeOutputFilename(name, assetId) {
    const base = path.basename(String(name || '')).replace(/\0/g, '').trim();
    if (!base || base === '.' || base === '..') return `${assetId}.bin`;
    return base;
}

async function resolvePatches(workspace, flags, settings) {
    const hasFile = flags.patchFile !== undefined;
    const hasInline = flags.patchJson !== undefined;
    const hasAddress = flags.address !== undefined;
    const hasValue = flags.value !== undefined || flags.valueJson !== undefined;
    if (hasValue && !hasAddress) {
        throw appError('INVALID_INPUT', '使用 --value / --value-json 时必须同时指定 --address。');
    }
    if (flags.value !== undefined && flags.valueJson !== undefined) {
        throw appError('INVALID_INPUT', '--value 与 --value-json 不能同时使用。');
    }
    const sourceCount = Number(hasFile) + Number(hasInline) + Number(hasAddress);
    if (sourceCount > 1) {
        throw appError('INVALID_INPUT', '--patch-file、--patch-json 与 --address 只能选择一种槽位修改方式。');
    }
    if (sourceCount === 0) return null;

    let rawPatches;
    if (hasAddress) {
        if (!hasValue) {
            throw appError('INVALID_INPUT', '指定 --address 时必须提供 --value 或 --value-json。');
        }
        const value = flags.valueJson !== undefined
            ? parseInlineJson(flags.valueJson, '--value-json')
            : flags.value;
        rawPatches = [{ address: flags.address, value }];
    } else {
        const loaded = hasFile
            ? await readJsonFile(workspace, flags.patchFile, settings)
            : parseInlineJson(flags.patchJson, '--patch-json');
        if (Array.isArray(loaded)) rawPatches = loaded;
        else if (isPlainObject(loaded) && Array.isArray(loaded.slots)) rawPatches = loaded.slots;
        else if (isPlainObject(loaded)) rawPatches = [loaded];
        else throw appError('INVALID_INPUT', '槽位修改 JSON 必须是 {address, value} 对象、对象数组或 {slots: [...]}。');
    }

    if (!rawPatches.length) {
        throw appError('INVALID_INPUT', '槽位修改列表不能为空。');
    }
    return rawPatches.map((entry, index) => {
        if (!isPlainObject(entry) || typeof entry.address !== 'string' || !entry.address.trim() || !Object.hasOwn(entry, 'value') || entry.value === undefined) {
            throw appError('INVALID_INPUT', `第 ${index + 1} 项槽位覆盖无效：必须包含非空 address 与 value。`);
        }
        return { address: entry.address.trim(), value: entry.value };
    });
}

async function resolveParams(workspace, flags, settings) {
    if (flags.params !== undefined && flags.paramsJson !== undefined) {
        throw appError('INVALID_INPUT', '--params 与 --params-json 不能同时使用。');
    }
    if (flags.params === undefined && flags.paramsJson === undefined) return {};
    const parsed = flags.params !== undefined
        ? await readJsonFile(workspace, flags.params, settings)
        : parseInlineJson(flags.paramsJson, '--params-json');
    if (!isPlainObject(parsed)) {
        throw appError('INVALID_INPUT', '任务参数必须是 JSON 对象。');
    }
    return { ...parsed };
}

export async function executeHubCommand(config, parsed, deps = {}) {
    const action = parsed.command.slice('hub:'.length);
    const { positionals, flags } = parsed;

    if (action === 'info') {
        if (positionals.length) throw appError('INVALID_INPUT', 'hub:info 不接受位置参数。');
        const { client, url } = await openProjectHub(config, deps);
        try {
            const tools = typeof client.listTools === 'function' ? await client.listTools() : [];
            const serverInfo = await client.callTool('server_info', {});
            return {
                command: 'hub:info',
                service: client.service,
                url,
                tools: tools.map((tool) => (typeof tool === 'string' ? tool : tool?.name)).filter(Boolean),
                serverInfo,
            };
        } finally {
            await client.close();
        }
    }

    if (action === 'templates') {
        const query = optionalSingleText(positionals, flags.query, '查询词');
        const excludeApi = flags.includeApi !== true;
        const toolArgs = {
            ...(query ? { query } : {}),
            ...(flags.type ? { type: flags.type } : {}),
            exclude_api: excludeApi,
        };
        const { client } = await openProjectHub(config, deps);
        try {
            const result = await client.callTool('search_templates', toolArgs);
            return {
                command: 'hub:templates',
                query: query || null,
                type: flags.type || null,
                excludeApi,
                result,
            };
        } finally {
            await client.close();
        }
    }

    if (action === 'template') {
        const name = singleTarget(positionals, flags.name, '模板名');
        const shouldFetch = flags.fetch === true;
        const allowApi = flags.allowApi === true;
        if (shouldFetch) assertTemplateAllowed(name, { allowApi });
        const { client } = await openProjectHub(config, deps);
        try {
            if (shouldFetch) {
                const result = await client.callTool('fetch_template', { name });
                if (result?.api === true || isPlainObject(result?.template) && result.template.api === true) {
                    assertTemplateAllowed(name, { allowApi, meta: { api: true, title: result?.title || result?.template?.title } });
                }
                return { command: 'hub:template', name, fetched: true, result };
            }
            const result = await client.callTool('get_template', { name });
            return { command: 'hub:template', name, fetched: false, result };
        } finally {
            await client.close();
        }
    }

    if (action === 'nodes') {
        const query = optionalSingleText(positionals, flags.query, '节点查询词');
        const { client } = await openProjectHub(config, deps);
        try {
            const result = await client.callTool('nodes', query ? { query } : {});
            return { command: 'hub:nodes', query: query || null, result };
        } finally {
            await client.close();
        }
    }

    if (action === 'assets') {
        if (positionals.length) throw appError('INVALID_INPUT', 'hub:assets 不接受位置参数。');
        const { client } = await openProjectHub(config, deps);
        try {
            const result = await client.callTool('list_assets', {});
            return { command: 'hub:assets', result };
        } finally {
            await client.close();
        }
    }

    if (action === 'workflow') {
        const workflowId = singleTarget(positionals, flags.workflowId ?? flags.id, 'workflow_id');
        const patches = await resolvePatches(config.workspace, flags, config.media?.video?.settings);
        const inspectSlots = flags.slots === true;
        const inspectNotes = flags.notes === true;
        const validateFlag = flags.validate === true;
        if (patches && (inspectSlots || inspectNotes)) {
            throw appError('INVALID_INPUT', '修改槽位时不能同时传 --slots 或 --notes；可用 --validate 在修改后校验。');
        }
        const { client } = await openProjectHub(config, deps);
        try {
            if (patches) {
                let currentId = workflowId;
                const updates = [];
                for (const patch of patches) {
                    const res = await client.callTool('set_workflow_slot', {
                        workflow_id: currentId,
                        address: patch.address,
                        value: patch.value,
                    });
                    if (typeof res?.workflow_id === 'string' && res.workflow_id) currentId = res.workflow_id;
                    updates.push({ address: patch.address, workflowId: currentId, result: res });
                }
                const validation = validateFlag
                    ? await client.callTool('validate_workflow', { workflow_id: currentId })
                    : undefined;
                return {
                    command: 'hub:workflow',
                    action: 'set_slot',
                    previousWorkflowId: workflowId,
                    workflowId: currentId,
                    updates,
                    ...(validation !== undefined ? { validation } : {}),
                };
            }
            if (inspectSlots || inspectNotes) {
                const slots = inspectSlots ? await client.callTool('list_workflow_slots', { workflow_id: workflowId }) : undefined;
                const notes = inspectNotes ? await client.callTool('list_workflow_notes', { workflow_id: workflowId }) : undefined;
                const validation = validateFlag ? await client.callTool('validate_workflow', { workflow_id: workflowId }) : undefined;
                return {
                    command: 'hub:workflow',
                    action: 'inspect',
                    workflowId,
                    ...(slots !== undefined ? { slots } : {}),
                    ...(notes !== undefined ? { notes } : {}),
                    ...(validation !== undefined ? { validation } : {}),
                };
            }
            const validation = await client.callTool('validate_workflow', { workflow_id: workflowId });
            return {
                command: 'hub:workflow',
                action: 'validate',
                workflowId,
                validation,
            };
        } finally {
            await client.close();
        }
    }

    if (action === 'upload') {
        const localSource = flags.from ?? flags.file ?? positionals[0];
        if (positionals.length > 1) throw appError('INVALID_INPUT', 'hub:upload 最多只允许一个本地文件路径。');
        if (localSource && flags.assetId) {
            throw appError('INVALID_INPUT', '不能同时指定本地文件与 --asset-id。');
        }
        if (!localSource && !flags.assetId) {
            throw appError('INVALID_INPUT', 'hub:upload 需要本地文件（位置参数 / --from / --file）或 --asset-id 配合 --to-comfy。');
        }
        const toComfy = flags.toComfy === true;
        if (flags.assetId && !toComfy) {
            throw appError('INVALID_INPUT', '传入已有 --asset-id 时必须配合 --to-comfy 传给 ComfyUI。');
        }
        const { client, settings } = await openProjectHub(config, deps);
        try {
            let asset;
            let assetIds;
            if (localSource) {
                const resolved = await resolveSafePath(config.workspace, localSource, { allowOutside: true }, settings);
                asset = await client.uploadAsset(resolved, flags.name ? { filename: flags.name } : {});
                assetIds = [asset.id];
            } else {
                assetIds = String(flags.assetId).split(',').map((id) => id.trim()).filter(Boolean);
                if (!assetIds.length) throw appError('INVALID_INPUT', '--asset-id 不能为空。');
            }
            const comfy = toComfy ? await client.callTool('upload_file', { asset_ids: assetIds }) : undefined;
            return {
                command: 'hub:upload',
                ...(asset ? { asset } : { assetIds }),
                ...(comfy !== undefined ? { comfy } : {}),
            };
        } finally {
            await client.close();
        }
    }

    if (action === 'download') {
        const assetId = singleTarget(positionals, flags.assetId, 'asset-id');
        if (typeof flags.out !== 'string' || !flags.out.trim()) {
            throw appError('INVALID_INPUT', 'hub:download 需要 --out <文件路径>。');
        }
        const { client, settings } = await openProjectHub(config, deps);
        try {
            const outPath = await resolveSafePath(config.workspace, flags.out, {}, settings);
            const result = await client.downloadAsset(assetId, outPath, flags.sha256);
            return { command: 'hub:download', ...result };
        } finally {
            await client.close();
        }
    }

    if (action === 'run') {
        if (positionals.length) throw appError('INVALID_INPUT', 'hub:run 不接受位置参数，请使用 --workflow-id、--template 或 --prompt。');
        const modes = [
            flags.workflowId ? 'workflow' : null,
            flags.template ? 'template' : null,
            flags.prompt ? 'image' : null,
        ].filter(Boolean);
        if (modes.length !== 1) {
            throw appError('INVALID_INPUT', 'hub:run 必须在 --workflow-id、--template、--prompt 中明确选择一种。');
        }
        const mode = modes[0];
        const params = await resolveParams(config.workspace, flags, config.media?.video?.settings);
        if (flags.requestId !== undefined && (typeof flags.requestId !== 'string' || !flags.requestId.trim())) {
            throw appError('INVALID_INPUT', '--request-id 不能为空。');
        }
        if (flags.requestId !== undefined && params.request_id !== undefined && params.request_id !== flags.requestId) {
            throw appError('INVALID_INPUT', '--request-id 与参数中的 request_id 不一致。');
        }
        const requestId = (flags.requestId || params.request_id || `vr-hub-${randomUUID()}`).trim();
        delete params.request_id;

        const allowApi = flags.allowApi === true;
        if (mode === 'template') assertTemplateAllowed(flags.template, { allowApi });
        const confirmSpend = assertWorkflowConfirmSpend(params, flags, {
            templateName: flags.template || params.name || '',
        });
        delete params.confirm_spend;

        let toolName;
        let toolArgs;
        if (mode === 'workflow') {
            if (Object.keys(params).length) {
                throw appError('INVALID_INPUT', 'workflow 模式请先用 hub:workflow 修改槽位，不要向 run_workflow 传 --params。');
            }
            toolName = 'run_workflow';
            toolArgs = { workflow_id: flags.workflowId.trim(), request_id: requestId, ...(confirmSpend ? { confirm_spend: true } : {}) };
        } else if (mode === 'template') {
            const templateParams = isPlainObject(params.params) && Object.keys(params).length === 1 ? params.params : params;
            toolName = 'run_template';
            toolArgs = {
                name: flags.template.trim(),
                params: templateParams,
                request_id: requestId,
                ...(confirmSpend ? { confirm_spend: true } : {}),
            };
        } else {
            toolName = 'generate_image';
            toolArgs = {
                ...params,
                prompt: flags.prompt.trim(),
                request_id: requestId,
                ...(confirmSpend ? { confirm_spend: true } : {}),
            };
        }

        const { client } = await openProjectHub(config, deps);
        try {
            const result = await client.callTool(toolName, toolArgs);
            const { task, taskId, status } = extractTaskMeta(result);
            if (status === 'uncertain') {
                throw appError(
                    'HUB_UNCERTAIN',
                    `Hub 提交返回 uncertain（task_id=${taskId || '未知'}, request_id=${requestId}）；请先用 hub:job 查询，确认前不要更换 request_id 重提。`,
                    { retryable: true, data: { requestId, taskId, status, result } },
                );
            }
            if (!taskId && !Array.isArray(result?.assets) && status !== 'completed') {
                throw appError('HUB_RESPONSE_INVALID', 'Hub 未返回有效的 task_id。');
            }
            return {
                command: 'hub:run',
                mode,
                tool: toolName,
                requestId,
                taskId,
                status: status || null,
                task,
                result,
            };
        } finally {
            await client.close();
        }
    }

    if (action === 'job') {
        const taskId = singleTarget(positionals, flags.taskId ?? flags.id, 'task_id');
        const wait = flags.wait === true;
        const pollIntervalMs = normalizePositiveInt(flags.pollIntervalMs ?? deps.pollIntervalMs ?? config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 'poll-interval-ms');
        const waitTimeoutMs = normalizePositiveInt(flags.waitTimeoutMs ?? deps.waitTimeoutMs ?? config.waitTimeoutMs, DEFAULT_WAIT_TIMEOUT_MS, 'wait-timeout-ms');
        const sleep = deps.sleep || delay;
        const { client } = await openProjectHub(config, deps);
        try {
            const startedAt = Date.now();
            while (true) {
                const result = await client.callTool('job', { task_id: taskId, action: 'status' });
                const { task, status } = extractTaskMeta(result);
                if (!wait) {
                    return {
                        command: 'hub:job',
                        taskId,
                        status: status || 'unknown',
                        uncertain: status === 'uncertain',
                        task,
                        result,
                    };
                }
                if (status === 'completed' || status === 'succeeded') {
                    return {
                        command: 'hub:job',
                        taskId,
                        status,
                        uncertain: false,
                        task,
                        result,
                    };
                }
                if (status === 'failed' || status === 'error' || status === 'cancelled') {
                    throw appError('HUB_JOB_FAILED', task?.error || `Hub 任务 ${taskId} 失败（${status}）。`);
                }
                if (status === 'uncertain') {
                    throw appError(
                        'HUB_UNCERTAIN',
                        task?.error || `Hub 任务 ${taskId} 状态未知（uncertain）；请人工或再次核对队列后再决定是否重提。`,
                        { retryable: true },
                    );
                }
                if (Date.now() - startedAt >= waitTimeoutMs) {
                    throw appError('HUB_JOB_TIMEOUT', `Hub 任务 ${taskId} 轮询超时，当前状态 ${status || 'unknown'}。`, { retryable: true });
                }
                await sleep(pollIntervalMs);
            }
        } finally {
            await client.close();
        }
    }

    if (action === 'outputs') {
        const taskId = singleTarget(positionals, flags.taskId ?? flags.id, 'task_id');
        if (flags.out !== undefined && flags.outDir !== undefined) {
            throw appError('INVALID_INPUT', '--out 与 --out-dir 不能同时使用。');
        }
        const { client, settings } = await openProjectHub(config, deps);
        try {
            const result = await client.callTool('fetch_outputs', { task_id: taskId });
            const assets = Array.isArray(result?.assets) ? result.assets : [];
            const downloaded = [];
            if (flags.out !== undefined) {
                if (!assets.length) throw appError('HUB_OUTPUT_MISSING', `任务 ${taskId} 未返回可下载输出。`);
                if (assets.length > 1) throw appError('INVALID_INPUT', `任务 ${taskId} 返回了 ${assets.length} 个文件，请改用 --out-dir DIR。`);
                const asset = assets[0];
                if (!asset?.id) throw appError('HUB_OUTPUT_MISSING', `任务 ${taskId} 输出缺少素材 ID。`);
                const outPath = await resolveSafePath(config.workspace, flags.out, {}, settings);
                downloaded.push(await client.downloadAsset(asset.id, outPath, asset.sha256));
            } else if (flags.outDir !== undefined) {
                if (!assets.length) throw appError('HUB_OUTPUT_MISSING', `任务 ${taskId} 未返回可下载输出。`);
                const dirPath = await resolveSafePath(config.workspace, flags.outDir, {}, settings);
                await fs.mkdir(dirPath, { recursive: true });
                const seen = new Set();
                for (let index = 0; index < assets.length; index += 1) {
                    const asset = assets[index];
                    if (!asset?.id) throw appError('HUB_OUTPUT_MISSING', `任务 ${taskId} 第 ${index + 1} 个输出缺少素材 ID。`);
                    let filename = safeOutputFilename(asset.name, asset.id);
                    if (seen.has(filename)) {
                        const ext = path.extname(filename);
                        const stem = ext ? filename.slice(0, -ext.length) : filename;
                        filename = `${stem}-${index + 1}${ext}`;
                    }
                    seen.add(filename);
                    const targetPath = path.join(dirPath, filename);
                    downloaded.push(await client.downloadAsset(asset.id, targetPath, asset.sha256));
                }
            }
            return {
                command: 'hub:outputs',
                taskId,
                assets,
                downloaded,
                result,
            };
        } finally {
            await client.close();
        }
    }

    throw appError('INVALID_INPUT', `Unknown hub command: ${parsed.command}`);
}
