import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { executeAgent } from '../src/agent.js';
import { printHuman } from '../src/format.js';

const API_KEY = 'fixture-model-private-key-976431';
const HUB_TOKEN = `mcp_hub_${'fixture-private-hub-'.repeat(3)}`;
const HUB_URL = 'http://hub.test:8899/mcp/comfyui';
const INSTRUCTION = '只检查这份离线测试工程，并报告检查结果。';

async function fixture(t, { mcpSetting, token = true, configName = 'agent-runtime.json' } = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remake-agent-hub-app-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    const storage = path.join(root, 'agent-state');
    const callsFile = path.join(root, 'fake-invocations.jsonl');
    await fs.mkdir(workspace);
    const executable = path.join(root, 'fake-codex.mjs');
    const source = `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const apiKey = process.env.JS_AGENT_RUNTIME_API_KEY;
const hubToken = process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0;
const isVersion = args.includes('--version');
const summary = {
    phase: isVersion ? 'version' : 'generate',
    hasApiKey: Boolean(apiKey), hasHubToken: Boolean(hubToken),
    correctApiKey: apiKey === ${JSON.stringify(API_KEY)},
    rawReferenceEnvPresent: process.env.VIDEO_REMAKE_MCP_HUB_TOKEN !== undefined,
    unrelatedEnvPresent: process.env.UNRELATED_PRIVATE_SECRET !== undefined,
    sandbox: args.includes('--sandbox') ? args[args.indexOf('--sandbox') + 1] : null,
    argvHasSecret: args.some(value => value.includes(${JSON.stringify(API_KEY)}) || value.includes(${JSON.stringify(HUB_TOKEN)})),
};
if (isVersion) {
    fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(summary) + '\\n', { mode: 0o600 });
    process.stdout.write('codex-cli fixture-1.0.0\\n');
    process.exit(0);
}
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
summary.promptHasSecret = prompt.includes(${JSON.stringify(API_KEY)}) || prompt.includes(${JSON.stringify(HUB_TOKEN)});
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(summary) + '\\n', { mode: 0o600 });
if (!summary.correctApiKey || summary.hasHubToken || summary.argvHasSecret || summary.promptHasSecret
    || summary.rawReferenceEnvPresent || summary.unrelatedEnvPresent) {
    process.stderr.write('fixture credential isolation failed\\n');
    process.exit(8);
}
const echoed = [apiKey, encodeURIComponent(apiKey), Buffer.from(apiKey).toString('base64')].join(' | ');
const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
emit({ type: 'thread.started', thread_id: 'fixture-hub-thread' });
process.stderr.write('fixture diagnostic ' + echoed + '\\n');
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'fixture completed ' + echoed } });
emit({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3, cached_input_tokens: 0 } });
`;
    await fs.writeFile(executable, source, { mode: 0o755 });
    const document = {
        schemaVersion: 1, defaultTarget: 'fixture', timeoutMs: 5000,
        ...(mcpSetting === undefined ? {} : { mcp: mcpSetting }),
        targets: [
            { name: 'fixture', enabled: true,
                harness: { adapter: 'codex', executable, permission: 'workspace-write' },
                backend: { auth: 'api-key', provider: 'fixture', model: 'fixture', protocol: 'responses',
                    baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FIXTURE_MODEL_KEY' },
            },
            { name: 'agy-local', enabled: true,
                ...(mcpSetting === undefined ? {} : { mcp: { projectHub: false } }),
                harness: { adapter: 'antigravity', executable, permission: 'workspace-write' },
                backend: { auth: 'agy-login', model: 'gemini-4-neon-high' },
            },
        ],
    };
    await fs.writeFile(path.join(workspace, configName), JSON.stringify(document));
    const tokenFile = path.join(workspace, 'private-data', 'access.note');
    if (token) {
        await fs.mkdir(path.dirname(tokenFile));
        await fs.writeFile(tokenFile, HUB_TOKEN, { mode: 0o600 });
    }
    const config = {
        workspace,
        env: { VIDEO_REMAKE_AGENT_HOME: storage, FIXTURE_MODEL_KEY: API_KEY,
            VIDEO_REMAKE_MCP_HUB_TOKEN: HUB_TOKEN, UNRELATED_PRIVATE_SECRET: 'must-not-be-inherited' },
        media: { video: { provider: 'comfy-mcp', settings: { hubUrl: HUB_URL, hubTokenFile: tokenFile } } },
    };
    const options = configName === 'agent-runtime.json' ? {} : { agentConfig: configName };
    async function invocations() {
        try { return (await fs.readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    }
    return { root, workspace, storage, callsFile, tokenFile, config, options, invocations };
}

function assertPrivate(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    for (const secret of [API_KEY, HUB_TOKEN]) {
        for (const variant of [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')]) {
            assert.equal(text.includes(variant), false, '模型密钥和 Hub 令牌均须脱敏');
        }
    }
}

test('弃用 mcp.projectHub 注入：遗留配置保留兼容并输出警告，所有目标改用 hub:* CLI 且不联网注入 MCP', async (t) => {
    for (const mcpSetting of [undefined, { projectHub: false }, { projectHub: true }]) {
        const f = await fixture(t, { mcpSetting, token: false });
        const noNetwork = { fetchImpl: () => assert.fail('agent:plan / doctor / run 不得联网注入 MCP') };
        const configuration = await executeAgent(f.config, 'config');
        assert.equal(configuration.mcp, undefined);
        const expectWarn = mcpSetting !== undefined;
        assert.equal(Boolean(configuration.warnings?.length), expectWarn);

        for (const target of ['fixture', 'agy-local']) {
            const planned = await executeAgent(f.config, 'plan', { target, instruction: INSTRUCTION });
            assert.deepEqual(planned.plan.execution.request.mcpServers ?? [], []);
            assert.equal(planned.plan.hubPlan, undefined);
            assert.equal(JSON.stringify(planned).includes(HUB_URL), false);
            assert.match(planned.plan.execution.process.stdin, /node cli\/remake\.js hub:\*/);
            assert.equal(Boolean(planned.warnings?.length), expectWarn);
            assertPrivate(planned);
            if (expectWarn) {
                const human = [];
                printHuman({ ok: true, data: planned }, line => human.push(line));
                assert.match(human.join('\n'), /警告: .*mcp\.projectHub/);
            }
        }

        const doctored = await executeAgent(f.config, 'doctor', {}, noNetwork);
        assert.equal(doctored.readiness.ok, true);
        assert.equal(doctored.readiness.checks.some(check => check.name === 'mcp-hub'), false);
        assert.equal(Boolean(doctored.warnings?.length), expectWarn);

        const ran = await executeAgent(f.config, 'run', { instruction: INSTRUCTION }, noNetwork);
        assert.equal(ran.run.status, 'completed');
        assert.equal(ran.run.mcp, undefined);
        assertPrivate(ran);
        const generation = (await f.invocations()).filter(call => call.phase === 'generate');
        assert.equal(generation.length, 1);
        assert.equal(generation[0].hasHubToken, false);
        assert.equal(generation[0].rawReferenceEnvPresent, false);
    }
});

test('Agent 拒绝机密输入目录及自定义令牌、Agent 配置路径，三种输入入口一致', async (t) => {
    const f = await fixture(t, { configName: 'private-agent-settings.json' });
    const blocked = ['.secrets/token', '.mcp/client.json', '.mcp.json', '.codex/config.toml', '.codexconfig',
        '.cursor/mcp.json', '.claude/settings.json', 'AUTH.json', 'private-data/access.note', 'private-agent-settings.json'];
    for (const name of blocked) {
        if (['private-data/access.note', 'private-agent-settings.json'].includes(name)) continue;
        await fs.mkdir(path.dirname(path.join(f.workspace, name)), { recursive: true });
        await fs.writeFile(path.join(f.workspace, name), 'private configuration contents');
    }
    for (const name of blocked) {
        for (const input of [
            { instruction: INSTRUCTION, inputs: [name] }, { instruction: INSTRUCTION, skills: [name] }, { instructionFile: name },
        ]) {
            await assert.rejects(executeAgent(f.config, 'plan', { ...f.options, ...input }), { code: 'INVALID_INPUT' });
        }
    }
    assert.deepEqual(await f.invocations(), []);
    await assert.rejects(fs.stat(f.storage), { code: 'ENOENT' });
});

test('Agent 拒绝普通笔记或直接指令中复制的 Hub 令牌', async (t) => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.workspace, 'notes.md'), `普通笔记中的意外凭据 ${HUB_TOKEN}`);
    for (const options of [
        { instruction: HUB_TOKEN }, { instructionFile: 'notes.md' },
        { instruction: INSTRUCTION, inputs: ['notes.md'] }, { instruction: INSTRUCTION, skills: ['notes.md'] },
    ]) {
        await assert.rejects(executeAgent(f.config, 'plan', options), (error) => {
            assert.equal(error.code, 'INVALID_INPUT');
            assertPrivate(error.message);
            return true;
        });
    }
    await assert.rejects(fs.stat(f.storage), { code: 'ENOENT' });
});
