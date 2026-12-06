import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execute } from '../cli/remake.js';
import { HELP, parseArgv } from '../src/args.js';
import { printHuman } from '../src/format.js';

const HUB_URL = 'http://hub.test:8899/mcp/comfyui';
const HUB_TOKEN = `mcp_hub_${'hub-cli-test-token-'.repeat(3)}`;

function sha256Hex(buffer) {
    return createHash('sha256').update(buffer).digest('hex');
}

async function setupWorkspace(t, { withHub = true } = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remake-hub-cli-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    const tokenFile = path.join(workspace, '.secrets', 'comfy-hub.token');
    if (withHub) {
        await fs.mkdir(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
        await fs.writeFile(tokenFile, `${HUB_TOKEN}\n`, { mode: 0o600 });
        await fs.writeFile(path.join(workspace, 'video-remake.json'), JSON.stringify({
            media: {
                video: {
                    provider: 'comfy-mcp',
                    hubUrl: HUB_URL,
                    hubTokenFile: '.secrets/comfy-hub.token',
                },
            },
        }));
    } else {
        await fs.writeFile(path.join(workspace, 'video-remake.json'), '{}');
    }
    return { root, workspace, tokenFile };
}

function createFakeHub({ tools = ['server_info', 'search_templates', 'get_template', 'fetch_template', 'nodes', 'list_assets', 'validate_workflow', 'list_workflow_slots', 'list_workflow_notes', 'set_workflow_slot', 'upload_file', 'run_workflow', 'run_template', 'generate_image', 'job', 'fetch_outputs'], handlers = {}, assets = new Map() } = {}) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const parsed = new URL(url);
        assert.equal(init.headers?.Authorization || init.headers?.authorization, `Bearer ${HUB_TOKEN}`);
        if (parsed.pathname === '/assets' && init.method === 'PUT') {
            const chunks = [];
            for await (const chunk of init.body) chunks.push(Buffer.from(chunk));
            const buf = Buffer.concat(chunks);
            const id = sha256Hex(buf).slice(0, 32);
            const hash = sha256Hex(buf);
            assets.set(id, buf);
            calls.push({ kind: 'upload', id, bytes: buf.length, filename: init.headers['x-asset-filename'] });
            return Response.json({ id, service: 'comfyui', bytes: buf.length, sha256: hash }, { status: 201 });
        }
        if (parsed.pathname.startsWith('/assets/') && init.method === 'GET') {
            const id = parsed.pathname.slice('/assets/'.length);
            calls.push({ kind: 'download', id });
            const buf = assets.get(id);
            if (!buf) return new Response('missing', { status: 404 });
            return new Response(buf, { status: 200, headers: { 'content-length': String(buf.length) } });
        }
        assert.equal(url, HUB_URL);
        if (init.method === 'DELETE') {
            calls.push({ kind: 'close' });
            return new Response(null, { status: 204 });
        }
        const rpc = JSON.parse(init.body);
        calls.push({ kind: 'rpc', method: rpc.method, params: rpc.params });
        if (rpc.method === 'notifications/initialized') return new Response(null, { status: 204 });
        let result;
        if (rpc.method === 'initialize') {
            result = { protocolVersion: '2025-03-26', capabilities: {} };
        } else if (rpc.method === 'tools/list') {
            result = { tools: tools.map((name) => ({ name })) };
        } else if (rpc.method === 'tools/call') {
            const toolName = rpc.params.name;
            const args = rpc.params.arguments || {};
            const custom = handlers[toolName];
            const payload = custom ? await custom(args, calls) : { ok: true, tool: toolName, args };
            result = { structuredContent: payload };
        } else {
            return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { message: 'unsupported' } });
        }
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result }, {
            headers: rpc.method === 'initialize' ? { 'Mcp-Session-Id': 'hub-cli-session' } : {},
        });
    };
    return { calls, assets, fetchImpl };
}

const runCli = (workspace, argv, deps = {}, env = {}) => execute(parseArgv([...argv, '--workspace', workspace]), env, deps);

test('Hub CLI 拒绝缺失配置或错误 provider，并绝不泄露设备令牌', async (t) => {
    const { workspace, tokenFile } = await setupWorkspace(t, { withHub: false });
    await assert.rejects(runCli(workspace, ['hub:info']), { code: 'CONFIG_INVALID' });

    const configured = await setupWorkspace(t, { withHub: true });
    await fs.chmod(configured.tokenFile, 0o644);
    await assert.rejects(
        runCli(configured.workspace, ['hub:info'], { fetchImpl: () => assert.fail('令牌权限不合格时不应联网') }),
        (error) => {
            assert.match(error.message, /0600|令牌/);
            assert.equal(error.message.includes(HUB_TOKEN), false);
            assert.equal(error.message.includes(tokenFile), false);
            return true;
        },
    );
});

test('hub:info、hub:templates、hub:template、hub:nodes 与 hub:assets 完整调用 Hub 工具并关闭会话', async (t) => {
    const { workspace } = await setupWorkspace(t);
    const hub = createFakeHub({
        handlers: {
            server_info: () => ({ bridge: 'running', remote: { online: true, version: '0.41.0' } }),
            search_templates: (args) => ({
                templates: args.exclude_api
                    ? [{ name: 'video_minimax_h3_r2v', title: 'MiniMax H3 R2V', api: false }]
                    : [{ name: 'video_minimax_h3_r2v', api: false }, { name: 'api_minimax_h3_r2v', api: true }],
            }),
            get_template: ({ name }) => ({ name, params: ['prompt'] }),
            fetch_template: ({ name }) => ({ name, workflow_id: 'wf-from-template', api: false }),
            nodes: (args) => ({ count: 2, query: args.query || null }),
            list_assets: () => ({ assets: [{ id: 'a'.repeat(32), name: 'clip.mp4' }] }),
        },
    });

    const info = await runCli(workspace, ['hub:info'], { fetchImpl: hub.fetchImpl });
    assert.equal(info.data.command, 'hub:info');
    assert.equal(info.data.service, 'comfyui');
    assert.equal(info.data.serverInfo.remote.online, true);
    assert.ok(info.data.tools.includes('run_workflow'));
    assert.equal(hub.calls.filter((c) => c.kind === 'close').length, 1);

    const templates = await runCli(workspace, ['hub:templates', '--query', 'MiniMax H3', '--type', 'video'], { fetchImpl: hub.fetchImpl });
    assert.equal(templates.data.excludeApi, true);
    const searchCall = hub.calls.find((c) => c.params?.name === 'search_templates');
    assert.deepEqual(searchCall.params.arguments, { query: 'MiniMax H3', type: 'video', exclude_api: true });

    const includedApi = await runCli(workspace, ['hub:templates', '--include-api'], { fetchImpl: hub.fetchImpl });
    assert.equal(includedApi.data.excludeApi, false);

    const inspected = await runCli(workspace, ['hub:template', 'video_minimax_h3_r2v'], { fetchImpl: hub.fetchImpl });
    assert.equal(inspected.data.fetched, false);

    const fetched = await runCli(workspace, ['hub:template', '--name', 'video_minimax_h3_r2v', '--fetch'], { fetchImpl: hub.fetchImpl });
    assert.equal(fetched.data.fetched, true);
    assert.equal(fetched.data.result.workflow_id, 'wf-from-template');

    const nodes = await runCli(workspace, ['hub:nodes', 'MiniMax'], { fetchImpl: hub.fetchImpl });
    assert.equal(nodes.data.result.query, 'MiniMax');

    const listed = await runCli(workspace, ['hub:assets'], { fetchImpl: hub.fetchImpl });
    assert.equal(listed.data.result.assets.length, 1);
});

test('hub:workflow 支持校验、查询槽位与注释，以及单条/文件链式改槽位', async (t) => {
    const { workspace } = await setupWorkspace(t);
    let step = 0;
    const hub = createFakeHub({
        handlers: {
            validate_workflow: ({ workflow_id }) => ({ valid: true, workflow_id }),
            list_workflow_slots: ({ workflow_id }) => ({ workflow_id, slots: [{ address: '6.text', type: 'string' }] }),
            list_workflow_notes: ({ workflow_id }) => ({ workflow_id, notes: ['H3'] }),
            set_workflow_slot: ({ workflow_id, address, value }) => {
                step += 1;
                return { previous: workflow_id, workflow_id: `wf-v${step + 1}`, address, value };
            },
        },
    });

    const validated = await runCli(workspace, ['hub:workflow', 'wf-v1'], { fetchImpl: hub.fetchImpl });
    assert.equal(validated.data.action, 'validate');
    assert.equal(validated.data.validation.valid, true);

    const inspected = await runCli(workspace, ['hub:workflow', '--workflow-id', 'wf-v1', '--slots', '--notes', '--validate'], { fetchImpl: hub.fetchImpl });
    assert.equal(inspected.data.action, 'inspect');
    assert.equal(inspected.data.slots.slots[0].address, '6.text');
    assert.deepEqual(inspected.data.notes.notes, ['H3']);
    assert.equal(inspected.data.validation.valid, true);

    const patchFile = path.join(workspace, 'patches.json');
    await fs.writeFile(patchFile, JSON.stringify([
        { address: '6.text', value: 'hello world' },
        { address: '12.seed', value: 42 },
    ]));
    const patched = await runCli(workspace, ['hub:workflow', 'wf-v1', '--patch-file', 'patches.json', '--validate'], { fetchImpl: hub.fetchImpl });
    assert.equal(patched.data.previousWorkflowId, 'wf-v1');
    assert.equal(patched.data.workflowId, 'wf-v3');
    assert.equal(patched.data.updates.length, 2);
    assert.equal(patched.data.validation.workflow_id, 'wf-v3');

    const single = await runCli(workspace, ['hub:workflow', 'wf-v1', '--address', '12.steps', '--value-json', '24'], { fetchImpl: hub.fetchImpl });
    assert.equal(single.data.updates[0].result.value, 24);
});

test('hub:upload 与 hub:download 完成传输、upload_file 注册、SHA-256 校验与防覆盖', async (t) => {
    const { workspace } = await setupWorkspace(t);
    const payload = Buffer.from('sample-reference-image-bytes');
    const srcFile = path.join(workspace, 'ref.png');
    await fs.writeFile(srcFile, payload);
    const hub = createFakeHub({
        handlers: {
            upload_file: ({ asset_ids }) => ({ files: asset_ids.map((id, i) => ({ asset_id: id, remote_name: `remote-${i + 1}.png` })) }),
        },
    });

    const uploaded = await runCli(workspace, ['hub:upload', 'ref.png', '--to-comfy'], { fetchImpl: hub.fetchImpl });
    assert.equal(uploaded.data.asset.sha256, sha256Hex(payload));
    assert.equal(uploaded.data.comfy.files[0].remote_name, 'remote-1.png');

    await assert.rejects(runCli(workspace, ['hub:upload', '.secrets/comfy-hub.token'], { fetchImpl: hub.fetchImpl }), { code: 'INVALID_INPUT' });

    const outRel = 'downloads/out.png';
    const downloaded = await runCli(workspace, ['hub:download', uploaded.data.asset.id, '--out', outRel, '--sha256', uploaded.data.asset.sha256], { fetchImpl: hub.fetchImpl });
    assert.equal(downloaded.data.bytes, payload.length);
    assert.deepEqual(await fs.readFile(path.join(workspace, outRel)), payload);

    await assert.rejects(
        runCli(workspace, ['hub:download', uploaded.data.asset.id, '--out', outRel, '--sha256', uploaded.data.asset.sha256], { fetchImpl: hub.fetchImpl }),
        { code: 'ALREADY_EXISTS' },
    );
    await assert.rejects(
        runCli(workspace, ['hub:download', uploaded.data.asset.id, '--out', 'downloads/bad.png', '--sha256', '0'.repeat(64)], { fetchImpl: hub.fetchImpl }),
        { code: 'HUB_DOWNLOAD_INVALID' },
    );
    await assert.rejects(fs.stat(path.join(workspace, 'downloads/bad.png')), { code: 'ENOENT' });
});

test('hub:run 强制非 API MiniMax H3 门禁、保留幂等 request_id 并处理 uncertain', async (t) => {
    const { workspace } = await setupWorkspace(t);
    let hubCalled = false;
    const blockedHub = createFakeHub({
        handlers: {
            run_template: () => { hubCalled = true; return { task: { id: 't1', status: 'queued' } }; },
        },
    });

    await assert.rejects(runCli(workspace, ['hub:run', '--template', 'api_minimax_h3_r2v', '--allow-api'], { fetchImpl: blockedHub.fetchImpl }), { code: 'HUB_POLICY_BLOCKED' });
    await assert.rejects(runCli(workspace, ['hub:template', 'api_minimax_h3_r2v', '--fetch', '--allow-api'], { fetchImpl: blockedHub.fetchImpl }), { code: 'HUB_POLICY_BLOCKED' });
    await assert.rejects(runCli(workspace, ['hub:run', '--template', 'video_minimax_h3_r2v', '--confirm-spend'], { fetchImpl: blockedHub.fetchImpl }), { code: 'HUB_POLICY_BLOCKED' });
    await assert.rejects(runCli(workspace, ['hub:run', '--template', 'api_vendor_video'], { fetchImpl: blockedHub.fetchImpl }), { code: 'HUB_POLICY_BLOCKED' });
    assert.equal(hubCalled, false, '策略门禁必须在联网提交前拦截');

    const submitted = [];
    const liveHub = createFakeHub({
        handlers: {
            run_template: (args) => { submitted.push({ tool: 'run_template', args }); return { task: { id: 'task-tpl', status: 'queued' } }; },
            generate_image: (args) => { submitted.push({ tool: 'generate_image', args }); return { task: { id: 'task-img', status: 'running' } }; },
            run_workflow: (args) => {
                submitted.push({ tool: 'run_workflow', args });
                if (args.request_id === 'req-uncertain') {
                    return { task: { id: 'task-u1', status: 'uncertain', error: 'timeout after submit' } };
                }
                return { task: { id: 'task-wf', status: 'queued', prompt_id: 'prompt-9' } };
            },
        },
    });

    const wfRun = await runCli(workspace, ['hub:run', '--workflow-id', 'wf-1', '--request-id', 'req-1'], { fetchImpl: liveHub.fetchImpl });
    assert.equal(wfRun.data.taskId, 'task-wf');
    assert.equal(wfRun.data.requestId, 'req-1');

    const tplRun = await runCli(workspace, ['hub:run', '--template', 'video_minimax_h3_r2v', '--params-json', '{"prompt":"speak"}'], { fetchImpl: liveHub.fetchImpl });
    assert.ok(tplRun.data.requestId.startsWith('vr-hub-'));
    assert.equal(submitted.find((s) => s.tool === 'run_template').args.name, 'video_minimax_h3_r2v');

    const imgRun = await runCli(workspace, ['hub:run', '--prompt', 'portrait studio lighting', '--request-id', 'req-img'], { fetchImpl: liveHub.fetchImpl });
    assert.equal(imgRun.data.tool, 'generate_image');
    assert.equal(imgRun.data.taskId, 'task-img');

    await assert.rejects(
        runCli(workspace, ['hub:run', '--workflow-id', 'wf-1', '--request-id', 'req-uncertain'], { fetchImpl: liveHub.fetchImpl }),
        (error) => {
            assert.equal(error.code, 'HUB_UNCERTAIN');
            assert.match(error.message, /task-u1/);
            assert.match(error.message, /req-uncertain/);
            return true;
        },
    );
});

test('hub:job 与 hub:outputs 支持轮询等待、输出批量校验下载及路径消毒', async (t) => {
    const { workspace } = await setupWorkspace(t);
    const clip = Buffer.from('generated-video-bytes');
    const clipId = sha256Hex(clip).slice(0, 32);
    let taskOkPolls = 0;
    const hub = createFakeHub({
        assets: new Map([[clipId, clip]]),
        handlers: {
            job: ({ task_id }) => {
                if (task_id === 'task-uncertain') return { task: { id: task_id, status: 'uncertain' } };
                if (task_id === 'task-fail') return { task: { id: task_id, status: 'failed', error: 'OOM on node 8' } };
                taskOkPolls += 1;
                if (taskOkPolls < 2) return { task: { id: task_id, status: 'running' } };
                return { task: { id: task_id, status: 'completed' } };
            },
            fetch_outputs: () => ({
                assets: [{ id: clipId, name: '../../escape/render.mp4', sha256: sha256Hex(clip) }],
            }),
        },
    });

    const uncertainStatus = await runCli(workspace, ['hub:job', 'task-uncertain'], { fetchImpl: hub.fetchImpl });
    assert.equal(uncertainStatus.data.uncertain, true);

    await assert.rejects(runCli(workspace, ['hub:job', 'task-fail', '--wait'], { fetchImpl: hub.fetchImpl, sleep: async () => {} }), {
        code: 'HUB_JOB_FAILED',
        message: /OOM on node 8/,
    });

    const completed = await runCli(workspace, ['hub:job', 'task-ok', '--wait', '--poll-interval-ms', '5', '--wait-timeout-ms', '5000'], {
        fetchImpl: hub.fetchImpl,
        sleep: async () => {},
    });
    assert.equal(completed.data.status, 'completed');
    assert.equal(taskOkPolls, 2);

    const outputs = await runCli(workspace, ['hub:outputs', 'task-ok', '--out-dir', 'deliverables-tmp'], { fetchImpl: hub.fetchImpl });
    assert.equal(outputs.data.downloaded.length, 1);
    const savedPath = outputs.data.downloaded[0].path;
    assert.equal(path.dirname(savedPath), path.join(workspace, 'deliverables-tmp'));
    assert.equal(path.basename(savedPath), 'render.mp4');
    assert.deepEqual(await fs.readFile(savedPath), clip);
});

test('printHuman 正确排版 hub:* 输出，agent:plan 为无 MCP 目标提示 hub:* 入口且不泄密', async (t) => {
    const lines = [];
    printHuman({
        ok: true,
        data: {
            command: 'hub:info',
            service: 'comfyui',
            url: HUB_URL,
            tools: ['server_info', 'run_workflow'],
            serverInfo: { bridge: 'running', remote: { online: true, version: '0.41.0' } },
        },
    }, (line) => lines.push(line));
    assert.match(lines.join('\n'), /Hub 服务: comfyui/);
    assert.match(lines.join('\n'), /远端状态: 在线/);

    const { root, workspace } = await setupWorkspace(t);
    const agyExe = path.join(root, 'fake-agy');
    await fs.writeFile(agyExe, `#!/bin/sh\necho 1.5.20\n`, { mode: 0o755 });
    await fs.writeFile(path.join(workspace, 'agent-runtime.json'), JSON.stringify({
        schemaVersion: 1,
        defaultTarget: 'agy',
        mcp: { projectHub: false },
        targets: [{
            name: 'agy',
            enabled: true,
            harness: { adapter: 'antigravity', executable: agyExe, permission: 'workspace-write' },
            backend: { auth: 'agy-login', model: 'gemini-4-neon-high' },
        }],
    }));
    const planned = await runCli(workspace, ['agent:plan', '--instruction', '生成一段镜头'], {
        fetchImpl: () => assert.fail('plan 不得联网'),
    });
    const prompt = planned.data.plan.execution.process.stdin;
    assert.match(prompt, /node cli\/remake\.js hub:\*/);
    assert.equal(prompt.includes(HUB_URL), false);
    assert.equal(prompt.includes(HUB_TOKEN), false);
});

test('hub:upload --asset-id、hub:outputs --out、confirm_spend、超时与 --help', async (t) => {
    const { workspace } = await setupWorkspace(t);
    const clip = Buffer.from('single-output-bytes');
    const clipId = sha256Hex(clip).slice(0, 32);
    const dupA = sha256Hex(Buffer.from('dup-a')).slice(0, 32);
    const dupB = sha256Hex(Buffer.from('dup-b')).slice(0, 32);
    const hub = createFakeHub({
        assets: new Map([[clipId, clip], [dupA, Buffer.from('dup-a')], [dupB, Buffer.from('dup-b')]]),
        handlers: {
            upload_file: ({ asset_ids }) => ({ files: asset_ids.map((id) => ({ asset_id: id })) }),
            run_template: (args) => ({ args, task: { id: 'task-spend', status: 'queued' } }),
            job: ({ task_id }) => ({ task: { id: task_id, status: task_id === 'task-wait-u' ? 'uncertain' : 'running' } }),
            fetch_outputs: ({ task_id }) => (
                task_id === 'task-dup'
                    ? {
                        assets: [
                            { id: dupA, name: 'same.mp4', sha256: sha256Hex(Buffer.from('dup-a')) },
                            { id: dupB, name: 'same.mp4', sha256: sha256Hex(Buffer.from('dup-b')) },
                        ],
                    }
                    : { assets: [{ id: clipId, name: 'only.mp4', sha256: sha256Hex(clip) }] }
            ),
        },
    });

    const multi = await runCli(workspace, ['hub:upload', '--asset-id', `${dupA},${dupB}`, '--to-comfy'], { fetchImpl: hub.fetchImpl });
    assert.deepEqual(multi.data.assetIds, [dupA, dupB]);
    assert.equal(multi.data.comfy.files.length, 2);

    await assert.rejects(
        runCli(workspace, ['hub:run', '--template', 'api_partner_demo', '--allow-api', '--params-json', '{"confirm_spend":true}'], { fetchImpl: hub.fetchImpl }),
        { code: 'HUB_POLICY_BLOCKED' },
    );
    const spent = await runCli(workspace, ['hub:run', '--template', 'api_partner_demo', '--allow-api', '--confirm-spend', '--request-id', 'req-spend'], { fetchImpl: hub.fetchImpl });
    assert.equal(spent.data.result.args.confirm_spend, true);

    await assert.rejects(runCli(workspace, ['hub:job', 'task-wait-u', '--wait'], { fetchImpl: hub.fetchImpl, sleep: async () => {} }), { code: 'HUB_UNCERTAIN' });
    await assert.rejects(
        runCli(workspace, ['hub:job', 'task-slow', '--wait', '--poll-interval-ms', '5', '--wait-timeout-ms', '10'], {
            fetchImpl: hub.fetchImpl,
            sleep: () => new Promise((resolve) => setTimeout(resolve, 15)),
        }),
        { code: 'HUB_JOB_TIMEOUT' },
    );

    const singleOut = await runCli(workspace, ['hub:outputs', 'task-one', '--out', 'exports/one.mp4'], { fetchImpl: hub.fetchImpl });
    assert.deepEqual(await fs.readFile(singleOut.data.downloaded[0].path), clip);

    const dupOut = await runCli(workspace, ['hub:outputs', 'task-dup', '--out-dir', 'exports/dups'], { fetchImpl: hub.fetchImpl });
    assert.deepEqual(dupOut.data.downloaded.map((d) => path.basename(d.path)), ['same.mp4', 'same-2.mp4']);

    assert.match(HELP, /hub:info/);
    assert.match(HELP, /hub:outputs/);
});
