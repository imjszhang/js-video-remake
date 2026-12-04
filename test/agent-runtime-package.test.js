import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const exec = promisify(execFile);
const project = new URL('../', import.meta.url);

test('锁定运行库的归档与安装版本一致，MCP 双向握手报告实际版本并保留协议协商', { timeout: 20000 }, async t => {
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-package-test-')));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const manifest = JSON.parse(await fs.readFile(new URL('package.json', project), 'utf8'));
    const lock = JSON.parse(await fs.readFile(new URL('package-lock.json', project), 'utf8'));
    const specifier = manifest.dependencies['js-agent-runtime'];
    assert.ok(specifier.startsWith('file:vendor/'));
    assert.equal(lock.packages[''].dependencies['js-agent-runtime'], specifier);
    const locked = lock.packages['node_modules/js-agent-runtime'];
    assert.equal(locked.resolved, specifier);
    const archive = fileURLToPath(new URL(specifier.slice(5), project));
    assert.equal(`sha512-${createHash('sha512').update(await fs.readFile(archive)).digest('base64')}`, locked.integrity);
    await exec('tar', ['-xzf', archive, '-C', directory]);
    const installed = fileURLToPath(new URL('../', import.meta.resolve('js-agent-runtime')));
    const unpacked = path.join(directory, 'package');
    assert.deepEqual(await fs.readFile(path.join(installed, 'dist/mcp-stdio.js')), await fs.readFile(path.join(unpacked, 'dist/mcp-stdio.js')));
    for (const [label, root] of [['安装目录', installed], ['临时解包目录', unpacked]]) {
        await t.test(label, async st => {
            const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
            const { RUNTIME_VERSION } = await import(pathToFileURL(path.join(root, 'dist/plan.js')));
            assert.equal(pkg.version, locked.version);
            assert.equal(RUNTIME_VERSION, pkg.version);
            assert.match(await fs.readFile(path.join(root, 'dist/plan.d.ts'), 'utf8'), new RegExp(`RUNTIME_VERSION = ${JSON.stringify(pkg.version).replaceAll('.', '\\.')}[;]`));
            const requests = [];
            const protocolVersion = '2025-03-26';
            const server = http.createServer(async (req, res) => {
                let raw = '';
                for await (const chunk of req) raw += chunk;
                const message = JSON.parse(raw);
                requests.push(message);
                if (message.id === undefined) { res.writeHead(202); res.end(); return; }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.method === 'initialize'
                    ? { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
                    : { tools: [{ name: 'fixture_tool', inputSchema: { type: 'object', properties: {} } }] } }));
            });
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            const child = spawn(process.execPath, [path.join(root, 'dist/mcp-stdio.js'), JSON.stringify({
                url: `http://127.0.0.1:${server.address().port}/mcp`, tokenEnv: 'JS_AGENT_RUNTIME_MCP_TOKEN_0', enabledTools: ['fixture_tool'],
            })], { env: { PATH: process.env.PATH, JS_AGENT_RUNTIME_MCP_TOKEN_0: 'local-fixture-token' }, stdio: ['pipe', 'pipe', 'pipe'] });
            let stderr = '';
            child.stderr.on('data', chunk => { stderr += chunk; });
            const exited = new Promise(resolve => child.once('exit', resolve));
            const lines = createInterface({ input: child.stdout });
            st.after(async () => {
                child.kill();
                await exited;
                lines.close();
                await new Promise(resolve => server.close(resolve));
            });
            const replies = lines[Symbol.asyncIterator]();
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture-client', version: '1' } } })}\n`);
            const first = await replies.next();
            assert.equal(first.done, false, stderr);
            const reply = JSON.parse(first.value);
            assert.equal(reply.error, undefined);
            assert.equal(reply.result.serverInfo.version, pkg.version);
            assert.equal(requests[0].params.clientInfo.version, pkg.version);
            assert.equal(requests[0].params.protocolVersion, '2024-11-05');
            assert.equal(reply.result.protocolVersion, protocolVersion);
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
            const second = await replies.next();
            assert.equal(second.done, false, stderr);
            assert.deepEqual(JSON.parse(second.value).result.tools.map(tool => tool.name), ['fixture_tool']);
            assert.equal(stderr, '');
        });
    }
});
