import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { main } from '../cli/remake.js';
import { executeAgent } from '../src/agent.js';
import { formatAgentConsole } from '../src/agent-console.js';
import { agentCredentialEnvironment } from '../src/agent-credentials.js';

const fixtureSource = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const secret = 'fixture-private-credential-4386';
const instruction = 'Inspect this fixture workspace and report the result.';

test('agent run and doctor load only the selected key from the project local credential file', async (t) => {
    const { config, workspace } = await fixture(t);
    delete config.env.FAKE_AGENT_KEY;
    await fs.writeFile(path.join(workspace, '.env.agent.local'), `FAKE_AGENT_KEY="${secret}"\nNODE_OPTIONS=--invalid-fixture-option\nOTHER_KEY=unselected\n`, { mode: 0o600 });
    const target = { backend: { auth: 'api-key', apiKeyEnv: 'FAKE_AGENT_KEY' } };
    const resolved = await agentCredentialEnvironment(config, target);
    assert.equal(resolved.FAKE_AGENT_KEY, secret);
    assert.equal(resolved.NODE_OPTIONS, undefined);
    assert.equal(resolved.OTHER_KEY, undefined);
    assert.equal(config.env.FAKE_AGENT_KEY, undefined);
    const planned = await executeAgent(config, 'plan', { instruction });
    assert.ok(!JSON.stringify(planned).includes(secret));
    assert.ok(!planned.plan.inputs.some(input => input.path === '.env.agent.local'));
    const doctor = await executeAgent(config, 'doctor');
    assert.equal(doctor.readiness.ok, true);
    const result = await executeAgent(config, 'run', { instruction });
    assert.equal(result.run.status, 'completed');
    for (const name of ['run.json', 'task.json', 'runtime/stdout.log', 'runtime/events.jsonl']) {
        assert.ok(!(await fs.readFile(path.join(result.run.runDir, name), 'utf8')).includes(secret));
    }
});

test('a production run shows its progress in the workbench and can continue from the files', async (t) => {
    const { config, workspace } = await fixture(t);
    await fs.mkdir(path.join(workspace, 'productions/demo/videos/demo-cut-v1'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'productions/demo/BRIEF.md'), '# brief\n');
    await fs.writeFile(path.join(workspace, 'productions/demo/notes.md'), 'keep this note\n');
    const catalog = JSON.parse(await fs.readFile(config.catalogPath, 'utf8'));
    catalog.productions.push({ slug: 'demo', dir: 'productions/demo', referenceIds: [], status: 'commissioned' });
    await fs.writeFile(config.catalogPath, JSON.stringify(catalog));
    const first = await executeAgent(config, 'run', { instruction, production: 'demo', inputs: ['productions/demo/notes.md'], timeoutMs: 5000 });
    const activity = JSON.parse(await fs.readFile(path.join(workspace, 'productions/demo/agent-activity.json'), 'utf8'));
    assert.equal(activity.status, 'completed');
    assert.equal(activity.runId, first.run.id);
    assert.deepEqual(activity.packages, ['demo-cut-v1']);
    assert.equal(JSON.stringify(activity).includes(secret), false);
    const continued = await executeAgent(config, 'plan', { continueRun: first.run.id });
    assert.equal(continued.plan.continuedFrom, first.run.id);
    assert.match(continued.plan.instruction, /续接/);
    assert.match(continued.plan.instruction, /Inspect this fixture/);
    assert.ok(continued.plan.inputs.some(input => input.path === 'productions/demo/notes.md'));
    assert.match(continued.plan.execution.request.prompt, /video:new/);
    assert.equal(continued.plan.execution.request.prompt.includes('--engine film'), false);
    assert.match(continued.plan.execution.request.prompt, /--instruction/);
    assert.equal(continued.plan.execution.request.timeoutMs, 5000);
    const revision = await executeAgent(config, 'plan', { continueRun: first.run.id, instruction: '把字幕改短' });
    assert.equal(revision.plan.production, 'demo');
    assert.equal(revision.plan.continuedFrom, first.run.id);
    assert.match(revision.plan.instruction, /优化/);
    assert.match(revision.plan.instruction, /把字幕改短/);
    assert.match(revision.plan.instruction, /Inspect this fixture/);
    await assert.rejects(executeAgent(config, 'plan', { continueRun: first.run.id, reference: 'local-demo', as: 'other' }), { code: 'INVALID_INPUT' });
    const stored = JSON.parse(await fs.readFile(path.join(first.run.runDir, 'run.json'), 'utf8'));
    stored.status = 'running';
    stored.owner = { pid: process.pid, hostname: os.hostname() };
    await fs.writeFile(path.join(first.run.runDir, 'run.json'), JSON.stringify(stored));
    await assert.rejects(executeAgent(config, 'plan', { continueRun: first.run.id }), { code: 'AGENT_BUSY' });
});

test('a production run tells the agent which video engine to create', async (t) => {
    const { config, workspace } = await fixture(t);
    await fs.mkdir(path.join(workspace, 'productions/demo'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'productions/demo/BRIEF.md'), '# brief\n');
    const catalog = JSON.parse(await fs.readFile(config.catalogPath, 'utf8'));
    catalog.productions.push({ slug: 'demo', dir: 'productions/demo', referenceIds: [], status: 'commissioned' });
    await fs.writeFile(config.catalogPath, JSON.stringify(catalog));
    const film = await executeAgent(config, 'plan', { instruction, production: 'demo', engine: 'film' });
    assert.match(film.plan.execution.request.prompt, /video:new demo --engine film/);
    assert.match(film.plan.execution.request.prompt, /不要把 film 包改成 HyperFrames/);
    const hyperframes = await executeAgent(config, 'plan', { instruction, production: 'demo', engine: 'hyperframes' });
    assert.match(hyperframes.plan.execution.request.prompt, /不要加 --engine film/);
    await assert.rejects(executeAgent(config, 'plan', { instruction, production: 'demo', engine: 'webgl' }), { code: 'INVALID_INPUT' });
});

test('agent run opens a bound production before the model starts', async (t) => {
    const { config, workspace } = await fixture(t);
    await fs.mkdir(path.join(workspace, 'references/local-demo'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'references/local-demo/SOURCE.json'), '{"title":"fixture"}\n');
    const catalog = JSON.parse(await fs.readFile(config.catalogPath, 'utf8'));
    catalog.references.push(
        { id: 'local-demo', dir: 'references/local-demo', status: 'bound' },
        { id: 'other-ref', dir: 'references/other-ref', status: 'bound' },
    );
    await fs.writeFile(config.catalogPath, JSON.stringify(catalog));
    const before = await snapshot(workspace);
    const preview = await executeAgent(config, 'plan', { reference: 'local-demo', as: 'new-cut', instruction: '复刻这条参考' });
    assert.equal(preview.plan.pendingProduction, true);
    assert.match(preview.plan.production, /^p-[0-9a-f-]{36}$/);
    assert.equal(preview.plan.productionTitle, 'new-cut');
    assert.equal(preview.plan.referenceId, 'local-demo');
    assert.match(preview.plan.execution.request.prompt, /编号仅用于预览/);
    assert.deepEqual(await snapshot(workspace), before);
    const result = await executeAgent(config, 'run', { reference: 'local-demo', as: 'new-cut', instruction: '复刻这条参考' });
    const slug = result.openedProduction;
    assert.match(slug, /^p-[0-9a-f-]{36}$/);
    assert.equal(result.run.production, slug);
    assert.notEqual(slug, preview.plan.production);
    const activity = JSON.parse(await fs.readFile(path.join(workspace, `productions/${slug}/agent-activity.json`), 'utf8'));
    assert.equal(activity.runId, result.run.id);
    assert.equal(activity.referenceId, 'local-demo');
    assert.match(activity.instruction, /复刻这条参考/);
    assert.match(await fs.readFile(path.join(workspace, `productions/${slug}/PROGRESS.md`), 'utf8'), new RegExp(result.run.id));
    assert.match(await fs.readFile(path.join(workspace, `productions/${slug}/BRIEF.md`), 'utf8'), /references\/local-demo/);
    const again = await executeAgent(config, 'plan', { reference: 'local-demo', as: slug, instruction: '再改一版' });
    assert.equal(again.plan.pendingProduction, false);
    assert.equal(again.plan.production, slug);
    const namedAgain = await executeAgent(config, 'plan', { reference: 'local-demo', as: 'new-cut', instruction: '同名另建' });
    assert.equal(namedAgain.plan.pendingProduction, true);
    await assert.rejects(executeAgent(config, 'plan', { reference: 'local-demo', instruction: '缺制作名' }), { code: 'INVALID_INPUT' });
    await assert.rejects(executeAgent(config, 'plan', { reference: 'other-ref', as: slug, instruction: '换参考' }), { code: 'ALREADY_EXISTS' });
});

test('explicit credentials take precedence and native targets never load the local key file', async (t) => {
    const { config, workspace } = await fixture(t);
    await fs.mkdir(path.join(workspace, '.env.agent.local'));
    const api = { backend: { auth: 'api-key', apiKeyEnv: 'FAKE_AGENT_KEY' } };
    assert.equal(await agentCredentialEnvironment(config, api), config.env);
    assert.equal(await agentCredentialEnvironment(config, { backend: { auth: 'chatgpt' } }), config.env);
    delete config.env.FAKE_AGENT_KEY;
    await assert.rejects(agentCredentialEnvironment(config, api), { code: 'CONFIG_INVALID' });
});

test('local credentials reject symlinks but plan and config remain independent of secrets', async (t) => {
    const { config, workspace, root } = await fixture(t);
    delete config.env.FAKE_AGENT_KEY;
    const external = path.join(root, 'external.env');
    await fs.writeFile(external, `FAKE_AGENT_KEY=${secret}\n`);
    await fs.symlink(external, path.join(workspace, '.env.agent.local'));
    assert.equal((await executeAgent(config, 'plan', { instruction })).command, 'agent:plan');
    assert.equal((await executeAgent(config, 'config')).command, 'agent:config');
    await assert.rejects(executeAgent(config, 'doctor'), { code: 'CONFIG_INVALID' });
    await assert.rejects(executeAgent(config, 'run', { instruction }), { code: 'CONFIG_INVALID' });
});

async function fixture(t, { mode = 'success', enabled = true, workspaceName = 'workspace' } = {}) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'video-remake-agent-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, workspaceName);
    const agentHome = path.join(root, 'agent-home');
    await fs.mkdir(workspace);
    const executable = path.join(root, `fake-agent-${mode}.mjs`);
    const source = await fs.readFile(fixtureSource, 'utf8');
    await fs.writeFile(executable, source.replace('#!/usr/bin/env node', `#!${process.execPath}`), { mode: 0o755 });
    const runtimeConfig = {
        schemaVersion: 1,
        defaultTarget: 'fake',
        timeoutMs: 1000,
        targets: [{
            name: 'fake',
            enabled,
            harness: { adapter: 'codex', executable, permission: 'workspace-write' },
            backend: {
                auth: 'api-key', provider: 'fixture', model: 'fixture', protocol: 'responses',
                baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'FAKE_AGENT_KEY',
            },
        }],
    };
    await fs.writeFile(path.join(workspace, 'agent-runtime.json'), JSON.stringify(runtimeConfig));
    const catalogPath = path.join(workspace, 'catalog.json');
    await fs.writeFile(catalogPath, JSON.stringify({ version: 1, references: [], productions: [] }));
    const config = { workspace, catalogPath, env: { VIDEO_REMAKE_AGENT_HOME: agentHome, FAKE_AGENT_KEY: secret } };
    return { root, workspace, agentHome, config, runtimeConfig };
}

async function writeInput(workspace, relative, content) {
    const target = path.join(workspace, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
}

async function snapshot(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const values = {};
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        const target = path.join(directory, entry.name);
        values[entry.name] = entry.isDirectory()
            ? await snapshot(target)
            : createHash('sha256').update(await fs.readFile(target)).digest('hex');
    }
    return values;
}

async function expectFailure(promise, code, status) {
    let failure;
    await assert.rejects(promise, (error) => {
        failure = error;
        assert.equal(error.code, code);
        assert.equal(error.data.command, 'agent:run');
        assert.equal(error.data.run.status, status);
        assert.ok(error.data.run.id);
        return true;
    });
    return failure.data.run;
}

async function assertSavedStatus(config, run, status) {
    const result = await executeAgent(config, 'status', { runId: run.id });
    assert.equal(result.command, 'agent:status');
    assert.equal(result.run.id, run.id);
    assert.equal(result.run.status, status);
    return result.run;
}

async function cli(config, argv, { json = true } = {}) {
    const stdout = [];
    const stderr = [];
    const code = await main([...argv, '--workspace', config.workspace, ...(json ? ['--json'] : [])], {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
    }, { ...config.env, VIDEO_REMAKE_WORKSPACE: config.workspace });
    if (json) assert.equal(stdout.length, 1, 'JSON mode emits exactly one stdout document');
    return { code, stdout, stderr, result: json ? JSON.parse(stdout[0]) : null };
}

async function writeStaleLock(agentHome) {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    await fs.mkdir(agentHome, { recursive: true });
    await fs.writeFile(path.join(agentHome, 'active.json'), JSON.stringify({
        id: 'r_stale', owner: { pid: child.pid, hostname: os.hostname() },
    }));
}

test('agent plan assembles explicit context without writing files or reading credentials', async (t) => {
    const { config, workspace, agentHome } = await fixture(t);
    const inputs = {
        'README.md': '# Fixture project\n',
        'AGENTS.md': 'Follow fixture project rules.\n',
        'notes/request.md': 'Use this explicit input.\n',
        'skills/example/SKILL.md': 'Use this explicit skill.\n',
    };
    for (const [relative, content] of Object.entries(inputs)) await writeInput(workspace, relative, content);
    Object.defineProperty(config.env, 'FAKE_AGENT_KEY', {
        enumerable: true,
        get() { throw new Error('Planning must not resolve credentials'); },
    });
    const before = await snapshot(workspace);
    const result = await executeAgent(config, 'plan', {
        instruction, inputs: ['notes/request.md'], skills: ['skills/example/SKILL.md'],
    });
    assert.equal(result.command, 'agent:plan');
    assert.equal(result.plan.workspace, workspace);
    assert.equal(result.plan.production, null);
    assert.equal(result.plan.enabled, true);
    assert.equal(result.plan.instruction, instruction);
    for (const [relative, content] of Object.entries(inputs)) {
        const input = result.plan.inputs.find((entry) => entry.path === relative);
        assert.ok(input, `${relative} is included`);
        assert.equal(input.sha256, createHash('sha256').update(content).digest('hex'));
        assert.equal(input.bytes, Buffer.byteLength(content));
        assert.ok(result.plan.execution.process.stdin.includes(content.trim()));
    }
    assert.ok(result.plan.execution.process.stdin.includes(instruction));
    assert.deepEqual(await snapshot(workspace), before);
    await assert.rejects(fs.access(agentHome), { code: 'ENOENT' });
});

test('agent plan reads instruction files and registered production/reference context', async (t) => {
    const { config, workspace } = await fixture(t);
    await fs.writeFile(config.catalogPath, JSON.stringify({
        version: 1,
        references: [{ id: 'youtube-fixture', dir: 'references/youtube-fixture' }],
        productions: [{ slug: 'sample-film', dir: 'productions/sample-film', referenceIds: ['youtube-fixture'] }],
    }));
    const inputs = {
        'instructions.md': instruction,
        'productions/sample-film/BRIEF.md': 'Production brief fixture.',
        'productions/sample-film/TREATMENT.md': 'Production treatment fixture.',
        'productions/sample-film/PROGRESS.md': 'Production progress fixture.',
        'references/youtube-fixture/SOURCE.json': '{"title":"Fixture reference"}',
        'references/youtube-fixture/ANALYSIS.md': 'Reference analysis fixture.',
        'references/youtube-fixture/TIMELINE.md': 'Reference timeline fixture.',
    };
    for (const [relative, content] of Object.entries(inputs)) await writeInput(workspace, relative, content);
    const result = await executeAgent(config, 'plan', { production: 'sample-film', instructionFile: 'instructions.md' });
    assert.equal(result.plan.production, 'sample-film');
    assert.equal(result.plan.instruction, instruction);
    for (const content of Object.values(inputs)) assert.ok(result.plan.execution.process.stdin.includes(content));
    for (const relative of Object.keys(inputs).filter((name) => name !== 'instructions.md')) {
        assert.ok(result.plan.inputs.some((input) => input.path === relative), `${relative} is recorded`);
    }
});

test('agent plan authorizes configured media providers without revealing credentials', async (t) => {
    const { config } = await fixture(t);
    config.media = {
        image: { provider: 'openai-image', settings: { apiKeyFile: '/secret/openai-image-key', baseUrl: 'http://10.1.2.3/v1', model: 'gpt-image-2' } },
        video: { provider: 'comfy-mcp', settings: { hubUrl: 'http://10.1.2.3/mcp/comfyui', hubTokenFile: '/secret/comfy-hub.token' } },
        speech: { provider: 'qwen-tts', settings: { apiKeyFile: '/secret/whisper-key', baseUrl: 'http://10.1.2.3:8888' } },
        transcribe: { provider: 'mlx-whisper', settings: { apiKeyFile: '/secret/whisper-key', transcriptionUrl: 'http://10.1.2.3:8888/v1/audio/transcriptions' } },
    };
    const result = await executeAgent(config, 'plan', { instruction });
    const prompt = result.plan.execution.process.stdin;
    assert.match(prompt, /本次运行已授权使用下列项目素材 provider/);
    assert.match(prompt, /出图 openai-image（program）：执行 node cli\/remake\.js media:image/);
    assert.match(prompt, /语音合成 qwen-tts（program）：执行 node cli\/remake\.js media:speech/);
    assert.match(prompt, /转写 mlx-whisper（program）：执行 node cli\/remake\.js media:transcribe/);
    assert.match(prompt, /出片 comfy-mcp（agent）：按 remake-media 技能/);
    for (const secretValue of ['/secret/openai-image-key', '/secret/comfy-hub.token', '/secret/whisper-key', '10.1.2.3', 'gpt-image-2']) {
        assert.equal(prompt.includes(secretValue), false, secretValue);
    }
});

test('agent doctor checks the executable and credential availability without starting a run', async (t) => {
    const { config, workspace, agentHome } = await fixture(t);
    const before = await snapshot(workspace);
    const result = await executeAgent(config, 'doctor', { checkLogin: true });
    assert.equal(result.command, 'agent:doctor');
    assert.equal(result.readiness.ok, true);
    assert.ok(result.readiness.checks.some((check) => check.name === 'executable' && check.status === 'passed'));
    assert.ok(result.readiness.checks.some((check) => check.name === 'credential' && check.status === 'passed'));
    assert.ok(result.readiness.checks.some((check) => check.name === 'login' && check.status === 'skipped'));
    assert.ok(!JSON.stringify(result).includes(secret));
    delete config.env.FAKE_AGENT_KEY;
    await assert.rejects(executeAgent(config, 'doctor'), (error) => {
        assert.equal(error.code, 'AGENT_NOT_READY');
        assert.equal(error.data.readiness.ok, false);
        return true;
    });
    await assert.rejects(executeAgent(config, 'run', { instruction }), { code: 'CONFIG_INVALID' });
    assert.deepEqual(await snapshot(workspace), before);
    await assert.rejects(fs.access(agentHome), { code: 'ENOENT' });
});

test('agent run executes the real runtime, persists status, and redacts all log streams', async (t) => {
    const { config, workspace } = await fixture(t);
    const events = [];
    const result = await executeAgent(config, 'run', { instruction }, { onEvent: (event) => events.push(event) });
    assert.equal(result.command, 'agent:run');
    assert.equal(result.run.status, 'completed');
    assert.match(result.run.execution.text, /fixture completed/);
    assert.ok(result.run.execution.text.includes(instruction));
    assert.equal(result.run.execution.sessionId, 'fixture-thread');
    assert.equal(result.run.execution.usage.totalTokens, 16);
    assert.equal(result.run.execution.exitCode, 0);
    assert.ok(events.some((event) => event.type === 'message'));
    assert.ok(events.some((event) => event.type === 'completed'));
    assert.ok(!JSON.stringify({ result, events }).includes(secret));
    assert.ok(!result.run.runDir.startsWith(`${workspace}${path.sep}`));
    const saved = await assertSavedStatus(config, result.run, 'completed');
    assert.equal(saved.execution.text, result.run.execution.text);
    const listed = await executeAgent(config, 'status');
    assert.ok(listed.runs.some((run) => run.id === result.run.id && run.status === 'completed'));
    for (const stream of ['stdout', 'stderr', 'events']) {
        const log = await executeAgent(config, 'logs', { runId: result.run.id, stream });
        assert.equal(log.command, 'agent:logs');
        assert.equal(log.id, result.run.id);
        assert.equal(log.stream, stream);
        assert.ok(log.text.includes('[REDACTED]'));
        assert.ok(!log.text.includes(secret));
    }
    const tail = await executeAgent(config, 'logs', { runId: result.run.id, stream: 'stdout', lines: 1 });
    assert.equal(tail.text.trim().split('\n').length, 1);
    assert.match(tail.text, /turn.completed/);
    const cancelled = await executeAgent(config, 'cancel', { runId: result.run.id });
    assert.equal(cancelled.status, 'completed');
    await assertSavedStatus(config, result.run, 'completed');
});

test('agent prevents overlapping workspace runs and releases the lock after completion', async (t) => {
    const { config } = await fixture(t);
    let checkedBusy = false;
    const first = await executeAgent(config, 'run', { instruction }, {
        async onEvent(event) {
            if (event.type === 'started') {
                await assert.rejects(executeAgent(config, 'run', { instruction }), { code: 'AGENT_BUSY' });
                checkedBusy = true;
            }
        },
    });
    assert.equal(checkedBusy, true);
    const second = await executeAgent(config, 'run', { instruction });
    assert.equal(second.run.status, 'completed');
    assert.notEqual(second.run.id, first.run.id);
});

test('agent preserves paths, timestamps, and logs when NO_PROXY is a dot', async (t) => {
    const { config, workspace } = await fixture(t, { workspaceName: 'workspace.with.dots' });
    config.env.NO_PROXY = '.';
    const result = await executeAgent(config, 'run', { instruction });
    assert.equal(result.run.workspace, workspace);
    assert.ok(Number.isFinite(Date.parse(result.run.createdAt)));
    assert.ok(Number.isFinite(Date.parse(result.run.finishedAt)));
    assert.ok(result.run.execution.text.includes(instruction));
    assert.ok(!JSON.stringify(result).includes(secret));
    const saved = await assertSavedStatus(config, result.run, 'completed');
    assert.equal(saved.workspace, workspace);
    assert.equal(saved.createdAt, result.run.createdAt);
    const task = JSON.parse(await fs.readFile(path.join(saved.runDir, 'task.json'), 'utf8'));
    assert.equal(task.workspace, workspace);
    for (const stream of ['stdout', 'events']) {
        const log = await executeAgent(config, 'logs', { runId: saved.id, stream });
        assert.ok(log.text.includes(instruction));
        assert.ok(log.text.includes('[REDACTED]'));
        assert.ok(!log.text.includes(secret));
    }
});

test('agent recovers a dead owner lock and cleans the recovery guard after completion', async (t) => {
    const { config, agentHome } = await fixture(t);
    await writeStaleLock(agentHome);
    const result = await executeAgent(config, 'run', { instruction });
    assert.equal(result.run.status, 'completed');
    for (const entry of ['active.json', 'lock-recovery']) {
        await assert.rejects(fs.access(path.join(agentHome, entry)), { code: 'ENOENT' });
    }
});

test('concurrent stale-lock recovery starts exactly one agent and cancellation releases its lock', { timeout: 10000 }, async (t) => {
    const { config, agentHome } = await fixture(t, { mode: 'slow' });
    await writeStaleLock(agentHome);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const started = Promise.withResolvers();
    let starts = 0;
    const deps = {
        signal: controller.signal,
        onEvent(event) {
            if (event.type === 'raw' && event.data.type === 'thread.started') {
                starts += 1;
                started.resolve();
            }
        },
    };
    const attempts = [0, 1].map(() => executeAgent(config, 'run', { instruction, timeoutMs: 5000 }, deps)
        .then(value => ({ value }), error => ({ error })));
    try {
        const rejected = await Promise.race(attempts);
        assert.equal(rejected.error?.code, 'AGENT_BUSY');
        await started.promise;
    } finally {
        controller.abort();
    }
    const outcomes = await Promise.all(attempts);
    assert.equal(starts, 1);
    assert.deepEqual(outcomes.map(({ error }) => error?.code).sort(), ['AGENT_BUSY', 'AGENT_CANCELLED']);
    const run = outcomes.find(({ error }) => error.code === 'AGENT_CANCELLED').error.data.run;
    await assertSavedStatus(config, run, 'cancelled');
    for (const entry of ['active.json', 'lock-recovery']) {
        await assert.rejects(fs.access(path.join(agentHome, entry)), { code: 'ENOENT' });
    }
});

for (const mode of ['nonzero', 'incomplete', 'failed']) {
    test(`agent ${mode} execution fails and retains the failed run`, async (t) => {
        const { config } = await fixture(t, { mode });
        const run = await expectFailure(executeAgent(config, 'run', { instruction }), 'AGENT_FAILED', 'failed');
        assert.equal(run.execution.status, 'failed');
        if (mode === 'nonzero') assert.equal(run.execution.exitCode, 7);
        if (mode === 'incomplete') assert.match(run.execution.error, /terminal completion event/);
        if (mode === 'failed') assert.match(run.execution.error, /fixture reported failure/);
        assert.ok(!JSON.stringify(run).includes(secret));
        await assertSavedStatus(config, run, 'failed');
    });
}

test('agent timeout stops a running executable and persists timed_out', { timeout: 10000 }, async (t) => {
    const { config } = await fixture(t, { mode: 'slow' });
    const run = await expectFailure(
        executeAgent(config, 'run', { instruction, timeoutMs: 1000 }), 'AGENT_TIMED_OUT', 'timed_out',
    );
    await assertSavedStatus(config, run, 'timed_out');
});

test('agent AbortSignal cancellation persists cancelled', { timeout: 10000 }, async (t) => {
    const { config } = await fixture(t, { mode: 'slow' });
    const controller = new AbortController();
    const run = await expectFailure(executeAgent(config, 'run', { instruction, timeoutMs: 5000 }, {
        signal: controller.signal,
        onEvent(event) {
            if (event.type === 'raw' && event.data.type === 'thread.started') controller.abort();
        },
    }), 'AGENT_CANCELLED', 'cancelled');
    await assertSavedStatus(config, run, 'cancelled');
});

test('agent cancel requests are observed by an active run', { timeout: 10000 }, async (t) => {
    const { config } = await fixture(t, { mode: 'slow' });
    let cancellation;
    const run = await expectFailure(executeAgent(config, 'run', { instruction, timeoutMs: 5000 }, {
        async onEvent(event) {
            if (event.type === 'raw' && event.data.type === 'thread.started') {
                cancellation = await executeAgent(config, 'cancel', { runId: event.runId });
            }
        },
    }), 'AGENT_CANCELLED', 'cancelled');
    assert.equal(cancellation.command, 'agent:cancel');
    assert.equal(cancellation.id, run.id);
    assert.equal(cancellation.status, 'cancel_requested');
    await assertSavedStatus(config, run, 'cancelled');
});

test('agent rejects missing/ambiguous instructions and unsafe file paths before execution', async (t) => {
    const { config, workspace, root, agentHome } = await fixture(t);
    await writeInput(workspace, 'instructions.md', instruction);
    await fs.writeFile(path.join(root, 'outside.md'), 'This is outside the workspace.');
    await fs.symlink(path.join(root, 'outside.md'), path.join(workspace, 'linked.md'));
    for (const options of [
        {},
        { instruction: '   ' },
        { instruction, instructionFile: 'instructions.md' },
        { instructionFile: '../outside.md' },
        { instructionFile: 'linked.md' },
        { instruction, inputs: ['../outside.md'] },
        { instruction, skills: ['../outside.md'] },
    ]) {
        await assert.rejects(executeAgent(config, 'run', options), (error) => {
            assert.equal(typeof error.code, 'string');
            assert.ok(!error.code.startsWith('ENO'), 'input rejection is an application error');
            return true;
        });
    }
    await assert.rejects(fs.access(agentHome), { code: 'ENOENT' });
});

test('agent rejects disabled and unknown targets without creating run state', async (t) => {
    const { config, agentHome } = await fixture(t, { enabled: false });
    for (const options of [{ instruction }, { instruction, target: 'missing' }]) {
        await assert.rejects(executeAgent(config, 'run', options), (error) => typeof error.code === 'string');
    }
    await assert.rejects(fs.access(agentHome), { code: 'ENOENT' });
});

test('agent status, logs, and cancel reject unknown or traversing run IDs', async (t) => {
    const { config, agentHome } = await fixture(t);
    for (const action of ['status', 'logs', 'cancel']) {
        for (const runId of ['missing-run', '../outside']) {
            await assert.rejects(executeAgent(config, action, { runId }), (error) => typeof error.code === 'string');
        }
    }
    const listed = await executeAgent(config, 'status');
    assert.deepEqual(listed.runs, []);
    await assert.rejects(fs.access(agentHome), { code: 'ENOENT' });
});

test('CLI routes agent plans and preserves every repeated input and skill flag', async (t) => {
    const { config, workspace, agentHome } = await fixture(t);
    const files = ['notes/first.md', 'notes/second.md', 'skills/first/SKILL.md', 'skills/second/SKILL.md'];
    for (const relative of files) await writeInput(workspace, relative, `Context from ${relative}.`);
    const { code, result, stderr } = await cli(config, [
        'agent:plan', '--instruction', instruction,
        '--input', files[0], `--input=${files[1]}`,
        '--skill', files[2], `--skill=${files[3]}`,
    ]);
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.equal(result.data.command, 'agent:plan');
    assert.equal(result.data.plan.workspace, workspace);
    assert.deepEqual(result.data.plan.inputs.map((input) => input.path).sort(), [...files].sort());
    assert.deepEqual(stderr, []);
    await assert.rejects(fs.access(agentHome), { code: 'ENOENT' });
});

test('CLI direct entrypoint drains a large JSON plan through its stdout pipe before exiting', async (t) => {
    const { config, workspace, agentHome } = await fixture(t);
    const largeInstruction = `${'详细任务'.repeat(12000)}\n最后一条指令必须完整保留。`;
    await writeInput(workspace, 'large-instruction.md', largeInstruction);
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
        fileURLToPath(new URL('../cli/remake.js', import.meta.url)),
        'agent:plan', '--workspace', workspace,
        '--instruction-file', 'large-instruction.md', '--json',
    ], {
        cwd: workspace,
        env: { ...config.env, VIDEO_REMAKE_WORKSPACE: workspace },
        maxBuffer: 2 * 1024 * 1024,
    });
    assert.ok(Buffer.byteLength(stdout) > 64 * 1024);
    assert.equal(stderr, '');
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.data.plan.instruction, largeInstruction);
    assert.ok(result.data.plan.execution.process.stdin.endsWith(largeInstruction));
    await assert.rejects(fs.access(agentHome), { code: 'ENOENT' });
});

test('CLI routes agent runs, status, and logs with a single JSON result and separates human progress', async (t) => {
    const { config } = await fixture(t);
    const success = await cli(config, ['agent:run', '--instruction', instruction]);
    assert.equal(success.code, 0);
    assert.equal(success.result.ok, true);
    assert.equal(success.result.data.run.status, 'completed');
    assert.deepEqual(success.stderr, []);
    const id = success.result.data.run.id;
    const status = await cli(config, ['agent:status', id]);
    assert.equal(status.code, 0);
    assert.equal(status.result.data.run.id, id);
    assert.equal(status.result.data.run.status, 'completed');
    const log = await cli(config, ['agent:logs', id, '--stream', 'stdout', '--lines', '1']);
    assert.equal(log.code, 0);
    assert.match(log.result.data.text, /turn.completed/);
    const human = await cli(config, ['agent:run', '--instruction', instruction], { json: false });
    assert.equal(human.code, 0);
    assert.equal(human.stderr.length, 1);
    assert.match(human.stderr[0], /Agent 已启动: r_/);
    assert.ok(human.stdout.some((line) => line.includes('completed')));
    assert.ok(!human.stdout.some((line) => line.includes('Agent 已启动:')));
});

test('CLI failed agent runs return exit 1 and retain the inspectable run record', async (t) => {
    const { config } = await fixture(t, { mode: 'nonzero' });
    const failure = await cli(config, ['agent:run', '--instruction', instruction]);
    assert.equal(failure.code, 1);
    assert.equal(failure.result.ok, false);
    assert.equal(failure.result.error.code, 'AGENT_FAILED');
    assert.equal(failure.result.data.command, 'agent:run');
    assert.equal(failure.result.data.run.status, 'failed');
    assert.equal(failure.result.data.run.execution.exitCode, 7);
    assert.deepEqual(failure.stderr, []);
    assert.ok(!JSON.stringify(failure.result).includes(secret));
    const status = await cli(config, ['agent:status', failure.result.data.run.id]);
    assert.equal(status.code, 0);
    assert.equal(status.result.data.run.status, 'failed');
});

test('CLI requires log run IDs and handles check-login as a boolean', async (t) => {
    const { config } = await fixture(t);
    const missingId = await cli(config, ['agent:logs']);
    assert.equal(missingId.code, 1);
    assert.equal(missingId.result.error.code, 'INVALID_INPUT');
    for (const flags of [['--check-login=false'], ['--check-login', 'false']]) {
        const response = await cli(config, ['agent:doctor', ...flags]);
        assert.equal(response.code, 0);
        assert.ok(!response.result.data.readiness.checks.some((check) => check.name === 'login'));
    }
    const checked = await cli(config, ['agent:doctor', '--check-login']);
    assert.equal(checked.code, 0);
    assert.ok(checked.result.data.readiness.checks.some((check) => check.name === 'login' && check.status === 'skipped'));
    const invalid = await cli(config, ['agent:doctor', '--check-login=maybe']);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.result.error.code, 'INVALID_INPUT');
});

test('antigravity targets support agy-login, gemini-api-key redaction, .gemini block and 100KB prompt limit', async (t) => {
    const { root, workspace, config } = await fixture(t);
    const geminiSecret = 'gemini-private-key-88412';
    const agyExe = path.join(root, 'fake-agy.mjs');
    await fs.writeFile(agyExe, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('1.5.20\\n'); process.exit(0); }
const key = process.env.GEMINI_API_KEY || '';
const settingsPath = args[args.indexOf('--settings') + 1];
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const prompt = args[args.indexOf('--print') + 1];
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
emit({ event: 'init', conversation_id: 'agy-conv-1', init: { cwd: process.cwd(), model: 'gemini-4-neon-high' } });
emit({ event: 'step_update', conversation_id: 'agy-conv-1', step_update: { conversation_id: 'agy-conv-1', step_type: 'agent_response', text_delta: '开始读取' } });
emit({ event: 'step_update', conversation_id: 'agy-conv-1', step_update: { conversation_id: 'agy-conv-1', step_type: 'tool', tool_name: 'read_file', tool_info: { AbsolutePath: 'README.md' } } });
emit({ event: 'step_update', conversation_id: 'agy-conv-1', step_update: { conversation_id: 'agy-conv-1', step_type: 'agent_response', text_delta: '正在整理 ' } });
emit({ event: 'step_update', conversation_id: 'agy-conv-1', step_update: { conversation_id: 'agy-conv-1', step_type: 'agent_response', text_delta: '结果' } });
process.stderr.write('diag ' + key + '\\n');
emit({ event: 'result', conversation_id: 'agy-conv-1', result: { conversation_id: 'agy-conv-1', status: 'SUCCESS', response: 'ok ' + settings.toolPermission + ' ' + key + ' :: ' + prompt.slice(0, 20), usage: { input_tokens: 10, output_tokens: 4, thinking_tokens: 2, cache_read_tokens: 1 } } });
`, { mode: 0o755 });
    await fs.writeFile(path.join(workspace, 'agent-runtime.json'), JSON.stringify({
        schemaVersion: 1,
        defaultTarget: 'agy-login',
        timeoutMs: 5000,
        targets: [
            {
                name: 'agy-login', enabled: true,
                harness: { adapter: 'antigravity', executable: agyExe, permission: 'workspace-write' },
                backend: { auth: 'agy-login', model: 'gemini-4-neon-high', reasoningEffort: 'high' },
            },
            {
                name: 'agy-api', enabled: true,
                harness: { adapter: 'antigravity', executable: agyExe, permission: 'workspace-write' },
                backend: { auth: 'gemini-api-key', model: 'gemini-4-neon-high' },
            },
        ],
    }));
    await fs.mkdir(path.join(workspace, '.gemini'), { recursive: true });
    await fs.writeFile(path.join(workspace, '.gemini/hooks.json'), '{}');
    await assert.rejects(executeAgent(config, 'plan', { instruction, inputs: ['.gemini/hooks.json'] }), { code: 'INVALID_INPUT' });
    await assert.rejects(executeAgent(config, 'plan', { instruction: 'a'.repeat(100_001) }), { code: 'INVALID_INPUT', message: /100000/ });

    const loginDoctor = await executeAgent(config, 'doctor', { target: 'agy-login', checkLogin: true });
    assert.equal(loginDoctor.readiness.ok, true);
    assert.ok(loginDoctor.readiness.checks.some(check => check.name === 'login' && check.status === 'skipped'));
    const loginRun = await executeAgent(config, 'run', { target: 'agy-login', instruction });
    assert.equal(loginRun.run.status, 'completed');
    assert.equal(loginRun.run.execution.responseModel, 'gemini-4-neon-high');
    assert.equal(loginRun.run.execution.usage.reasoningTokens, 2);
    assert.match(loginRun.run.execution.text, /proceed-in-sandbox/);
    const loginEvents = await executeAgent(config, 'logs', { runId: loginRun.run.id, stream: 'events' });
    assert.deepEqual(formatAgentConsole(loginEvents.text), [
        'Agent 已启动',
        '开始读取',
        '$ read_file · README.md',
        'ok proceed-in-sandbox  :: 你正在 video-remake 项目中',
    ]);

    await assert.rejects(executeAgent(config, 'doctor', { target: 'agy-api' }), { code: 'AGENT_NOT_READY' });
    await fs.writeFile(path.join(workspace, '.env.agent.local'), `GEMINI_API_KEY="${geminiSecret}"\n`, { mode: 0o600 });
    const apiDoctor = await executeAgent(config, 'doctor', { target: 'agy-api' });
    assert.equal(apiDoctor.readiness.ok, true);
    assert.ok(apiDoctor.readiness.checks.some(check => check.name === 'credential' && check.status === 'passed' && check.message.includes('GEMINI_API_KEY')));
    const apiRun = await executeAgent(config, 'run', { target: 'agy-api', instruction });
    assert.equal(apiRun.run.status, 'completed');
    assert.equal(JSON.stringify(apiRun).includes(geminiSecret), false);
    for (const file of ['run.json', 'task.json', 'runtime/stdout.log', 'runtime/stderr.log', 'runtime/events.jsonl']) {
        const text = await fs.readFile(path.join(apiRun.run.runDir, file), 'utf8');
        assert.equal(text.includes(geminiSecret), false, `${file} must redact GEMINI_API_KEY`);
    }
});
