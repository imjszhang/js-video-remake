import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { packVideo, unpackVideo } from '../src/videos.js';
import { readZip, writeZip } from '../src/zip.js';
import { parseArgv } from '../src/args.js';
import { execute } from '../cli/remake.js';

const rootPackage = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
const hyperframes = rootPackage.dependencies.hyperframes;
const missing = file => assert.rejects(fs.stat(file), { code: 'ENOENT' });
const projectId = /^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function templateFiles() {
    return {
        'video.json': { schema: 'video-package@1', id: 'demo', version: 1, title: '导入测试模板', frame: { width: 1280, height: 720, fps: 30, frames: 300 }, entry: 'index.html', output: 'renders/out.mp4', template: { format: 'video-template@1', inputs: {} } },
        'package.json': { dependencies: { hyperframes }, scripts: { inputs: 'node never-run.mjs', build: 'node never-run.mjs', compose: 'node never-run.mjs', render: 'node never-run.mjs', postinstall: 'node never-run.mjs' } },
        'package-lock.json': { lockfileVersion: 3, packages: { '': { dependencies: { hyperframes } }, 'node_modules/hyperframes': { version: hyperframes } } },
        'never-run.mjs': 'throw new Error("Import must never execute me");\n',
        'assets/data.bin': Buffer.from([0, 255, 34, 128]),
    };
}
function archive(files) {
    return writeZip(Object.entries(files).map(([name, data]) => ({ name: `demo-v1/${name}`, data: Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data) })));
}
async function fixture(t, files = templateFiles()) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-unpack-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    const file = path.join(root, 'download.video');
    const buffer = archive(files);
    await fs.writeFile(file, buffer);
    const config = { workspace, catalogPath: path.join(workspace, 'catalog.json') };
    return { root, file, buffer, config, workspace };
}

test('unpack creates an offline production, preserves archive bytes and records only relative provenance', async t => {
    const files = templateFiles();
    const f = await fixture(t, files);
    let calls = 0;
    const result = await unpackVideo(f.config, { file: f.file }, { runCommand: () => { calls++; throw new Error('Must not run'); }, now: () => new Date('2026-01-01T00:00:00Z') });
    assert.equal(calls, 0);
    assert.equal(result.command, 'video:unpack');
    assert.match(result.slug, projectId);
    assert.equal(result.id, result.slug);
    assert.equal(result.dir, `productions/${result.slug}/videos/demo-v1`);
    assert.equal(result.installed, false);
    assert.equal(result.sha256, createHash('sha256').update(f.buffer).digest('hex'));
    assert.deepEqual(await fs.readFile(f.file), f.buffer);
    for (const [name, value] of Object.entries(files)) {
        const data = Buffer.isBuffer(value) || typeof value === 'string' ? Buffer.from(value) : Buffer.from(JSON.stringify(value));
        assert.deepEqual(await fs.readFile(path.join(f.workspace, result.dir, name)), data, name);
    }
    const catalogText = await fs.readFile(f.config.catalogPath, 'utf8');
    assert.ok(!catalogText.includes(f.root));
    const catalog = JSON.parse(catalogText);
    assert.deepEqual(catalog.references, []);
    assert.equal(catalog.productions[0].templateImport.importedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(catalog.productions[0].status, 'commissioned');
    const identity = JSON.parse(await fs.readFile(path.join(f.workspace, 'productions', result.slug, 'PROJECT.json'), 'utf8'));
    assert.equal(identity.schema, 'video-remake.production@1');
    for (const field of ['id', 'title', 'createdAt']) assert.equal(identity[field], catalog.productions[0][field]);
    assert.equal(identity.createdAt, result.importedAt);
    assert.equal(identity.title, '导入测试模板');
    await missing(path.join(f.workspace, result.dir, 'node_modules'));
    await missing(`${f.config.catalogPath}.lock`);
    await missing(`${f.config.catalogPath}.template-import.lock`);
});

test('CLI unpack routes file and --as, and leaves existing catalog entries intact', async t => {
    const f = await fixture(t);
    const prior = { version: 1, references: [{ id: 'ref', title: '参考' }], productions: [{ slug: 'existing', dir: 'productions/existing', drafts: { version: 'v1' } }] };
    await fs.writeFile(f.config.catalogPath, JSON.stringify(prior));
    const result = await execute(parseArgv(['video:unpack', f.file, '--as', 'my-template', '--workspace', f.workspace]), {});
    assert.match(result.data.slug, projectId);
    assert.equal(result.data.title, 'my-template');
    const catalog = JSON.parse(await fs.readFile(f.config.catalogPath, 'utf8'));
    assert.deepEqual(catalog.references, prior.references);
    assert.deepEqual(catalog.productions[0], prior.productions[0]);
    assert.equal(catalog.productions[1].slug, result.data.slug);
    assert.equal(catalog.productions[1].title, 'my-template');
    await assert.rejects(execute(parseArgv(['video:unpack', '--workspace', f.workspace]), {}), { code: 'INVALID_INPUT' });
});

test('default production titles normalize legacy template text without changing the template package', async t => {
    for (const title of ['多行\n标题\t演示', '长标题'.repeat(100), '\n\t\u0000']) {
        const files = templateFiles();
        files['video.json'].title = title;
        const f = await fixture(t, files);
        const result = await unpackVideo(f.config, { file: f.file });
        assert.ok(result.title.length > 0 && result.title.length <= 200);
        assert.doesNotMatch(result.title, /[\u0000-\u001f\u007f]/);
        assert.equal(result.title, title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) || 'demo');
        assert.deepEqual(await fs.readFile(path.join(f.workspace, result.dir, 'video.json')), Buffer.from(JSON.stringify(files['video.json'])));
        await assert.rejects(unpackVideo(f.config, { file: f.file, slug: title }), { code: 'INVALID_INPUT' });
    }
});

test('reusing a template creates independent projects and preserves old slugs and directories', async t => {
    const f = await fixture(t);
    const first = await unpackVideo(f.config, { file: f.file, slug: '同名制作' });
    const second = await unpackVideo(f.config, { file: f.file, slug: '同名制作' });
    assert.notEqual(first.id, second.id);
    assert.equal(first.title, second.title);
    assert.deepEqual(await fs.readFile(path.join(f.workspace, first.dir, 'video.json')), await fs.readFile(path.join(f.workspace, second.dir, 'video.json')));
    const catalog = JSON.parse(await fs.readFile(f.config.catalogPath, 'utf8'));
    catalog.productions.push({ slug: 'legacy', dir: 'productions/legacy', referenceIds: [], status: 'commissioned' });
    await fs.writeFile(f.config.catalogPath, JSON.stringify(catalog));
    const before = await fs.readFile(f.config.catalogPath);
    await assert.rejects(unpackVideo(f.config, { file: f.file, slug: 'legacy' }), { code: 'ALREADY_EXISTS' });
    await fs.mkdir(path.join(f.workspace, 'productions/orphan'));
    await fs.writeFile(path.join(f.workspace, 'productions/orphan/keep'), 'keep');
    await assert.rejects(unpackVideo(f.config, { file: f.file, slug: 'orphan' }), { code: 'ALREADY_EXISTS' });
    assert.equal(await fs.readFile(path.join(f.workspace, 'productions/orphan/keep'), 'utf8'), 'keep');
    assert.deepEqual(await fs.readFile(f.config.catalogPath), before);
});

test('same template on independent devices gets independent identities without changing template bytes', async t => {
    const first = await fixture(t);
    const second = await fixture(t);
    const a = await unpackVideo(first.config, { file: first.file });
    const b = await unpackVideo(second.config, { file: second.file });
    assert.match(a.id, projectId);
    assert.match(b.id, projectId);
    assert.notEqual(a.id, b.id);
    assert.equal(a.video, b.video);
    for (const name of ['video.json', 'package.json', 'assets/data.bin']) {
        assert.deepEqual(await fs.readFile(path.join(first.workspace, a.dir, name)), await fs.readFile(path.join(second.workspace, b.dir, name)));
    }
});

test('concurrent direct imports preserve every new project in the shared catalog', async t => {
    const f = await fixture(t);
    const results = await Promise.all(Array.from({ length: 5 }, () => unpackVideo(f.config, { file: f.file, slug: '同名制作' })));
    assert.equal(new Set(results.map(result => result.id)).size, 5);
    const catalog = JSON.parse(await fs.readFile(f.config.catalogPath, 'utf8'));
    assert.deepEqual(catalog.productions.map(item => item.id).sort(), results.map(result => result.id).sort());
    for (const result of results) await fs.access(path.join(f.workspace, result.dir, 'video.json'));
});

test('invalid archive and malformed template contracts do not create catalog or production', async t => {
    const cases = [
        ['not zip', () => Buffer.from('broken')],
        ['missing manifest', files => { delete files['video.json']; }],
        ['missing lock', files => { delete files['package-lock.json']; }],
        ['wrong schema', files => { files['video.json'].schema = 'other'; }],
        ['wrong template format', files => { files['video.json'].template.format = 'other'; }],
        ['wrong package version', files => { files['video.json'].version = 2; }],
        ['wrong renderer', files => { files['package.json'].dependencies.hyperframes = '0.0.1'; }],
        ['wrong lock renderer', files => { files['package-lock.json'].packages['node_modules/hyperframes'].version = '0.0.1'; }],
        ['wrong root lock renderer', files => { files['package-lock.json'].packages[''].dependencies.hyperframes = '0.0.1'; }],
        ['missing render script', files => { delete files['package.json'].scripts.render; }],
        ['invalid frame', files => { files['video.json'].frame.frames = 0; }],
        ['outside entry', files => { files['video.json'].entry = '../index.html'; }],
        ['outside output', files => { files['video.json'].output = '/tmp/out.mp4'; }],
    ];
    for (const [label, mutate] of cases) {
        await t.test(label, async child => {
            const files = templateFiles();
            const buffer = mutate(files);
            const f = await fixture(child, files);
            if (Buffer.isBuffer(buffer)) await fs.writeFile(f.file, buffer);
            await assert.rejects(unpackVideo(f.config, { file: f.file }), { code: 'VIDEO_INVALID' });
            await missing(f.config.catalogPath);
            await missing(path.join(f.workspace, 'productions'));
        });
    }
});

test('failed extraction rolls back production and releases catalog lock while preserving catalog', async t => {
    const files = templateFiles();
    files['x'.repeat(300)] = 'cannot be written on supported filesystems';
    const f = await fixture(t, files);
    const catalog = JSON.stringify({ version: 1, references: [], productions: [{ slug: 'existing', dir: 'productions/existing' }] });
    await fs.writeFile(f.config.catalogPath, catalog);
    await assert.rejects(unpackVideo(f.config, { file: f.file }), { code: 'ENAMETOOLONG' });
    assert.deepEqual(await fs.readdir(path.join(f.workspace, 'productions')), []);
    await missing(`${f.config.catalogPath}.lock`);
    await missing(`${f.config.catalogPath}.template-import.lock`);
    await missing(`${f.config.catalogPath}.template-import.lock.json`);
    assert.equal(await fs.readFile(f.config.catalogPath, 'utf8'), catalog);
    await fs.writeFile(f.file, archive(templateFiles()));
    assert.match((await unpackVideo(f.config, { file: f.file })).slug, projectId);
});

test('failed catalog commit removes only the new production and preserves the old catalog', async t => {
    const f = await fixture(t);
    const catalog = JSON.stringify({ version: 1, references: [], productions: [{ slug: 'existing', dir: 'productions/existing' }] });
    await fs.writeFile(f.config.catalogPath, catalog);
    await fs.mkdir(path.join(f.workspace, 'productions/existing'), { recursive: true });
    await fs.writeFile(path.join(f.workspace, 'productions/existing/keep'), 'existing bytes');
    const catalogTarget = path.join(await fs.realpath(f.workspace), 'catalog.json');
    const rename = fs.rename;
    const mocked = t.mock.method(fs, 'rename', async (from, to) => {
        if (to === catalogTarget) throw Object.assign(new Error('catalog commit failed'), { code: 'EACCES' });
        return rename(from, to);
    });
    try {
        await assert.rejects(unpackVideo(f.config, { file: f.file }), { code: 'EACCES' });
    } finally { mocked.mock.restore(); }
    assert.deepEqual(await fs.readdir(path.join(f.workspace, 'productions')), ['existing']);
    assert.equal(await fs.readFile(path.join(f.workspace, 'productions/existing/keep'), 'utf8'), 'existing bytes');
    assert.equal(await fs.readFile(f.config.catalogPath, 'utf8'), catalog);
    await missing(`${f.config.catalogPath}.lock`);
});

test('invalid titles leave the workspace unchanged and path-like titles are never used as directories', async t => {
    const f = await fixture(t);
    for (const slug of ['', '  ', 'contains\nnewline', 'x'.repeat(201)]) {
        await assert.rejects(unpackVideo(f.config, { file: f.file, slug }), { code: 'INVALID_INPUT' });
    }
    await missing(f.config.catalogPath);
    const result = await unpackVideo(f.config, { file: f.file, slug: '../outside' });
    assert.equal(result.title, '../outside');
    assert.match(result.slug, projectId);
    await missing(path.join(f.workspace, 'outside'));
});

test('import leaves a preexisting legacy temporary symlink and its target untouched', async t => {
    const f = await fixture(t);
    const outside = path.join(f.root, 'important.json');
    await fs.writeFile(outside, 'private content');
    const legacyTemp = `${f.config.catalogPath}.template-import.lock.json`;
    await fs.symlink(outside, legacyTemp);
    assert.match((await unpackVideo(f.config, { file: f.file })).slug, projectId);
    assert.equal(await fs.readFile(outside, 'utf8'), 'private content');
    assert.equal(await fs.readlink(legacyTemp), outside);
    await missing(`${f.config.catalogPath}.template-import.lock`);
    assert.deepEqual((await fs.readdir(f.workspace)).filter(name => name.startsWith('.template-catalog-')), []);
});

test('imported templates can be repacked with exactly one refreshed copy of each bundled skill', async t => {
    const files = templateFiles();
    files['.agents/skills/video-template/SKILL.md'] = 'old bundled skill';
    files['.claude/skills/video-template/SKILL.md'] = 'old bundled skill';
    const f = await fixture(t, files);
    const imported = await unpackVideo(f.config, { file: f.file });
    const packed = await packVideo(f.config, { slug: imported.slug });
    const entries = readZip(await fs.readFile(path.join(f.workspace, packed.output)));
    for (const prefix of ['.agents', '.claude']) {
        const skillEntries = entries.filter(entry => entry.name === `demo-v1/${prefix}/skills/video-template/SKILL.md`);
        assert.equal(skillEntries.length, 1);
        assert.notEqual(skillEntries[0].data.toString('utf8'), 'old bundled skill');
    }
    const second = await unpackVideo(f.config, { file: packed.output, slug: 'roundtrip' });
    assert.equal(second.video, 'demo-v1');
    assert.deepEqual(await fs.readFile(path.join(f.workspace, second.dir, 'assets/data.bin')), files['assets/data.bin']);
});

function filmTemplateFiles() {
    return {
        'video.json': {
            schema: 'video-package@1', engine: 'film@1', id: 'film-demo', version: 1, title: 'film 导入测试模板',
            frame: { width: 720, height: 1440, fps: 30, frames: 90 }, entry: 'index.html', output: 'renders/out.mp4',
            template: { format: 'video-template@1', inputs: { voice: { kind: 'audio' }, music: { kind: 'audio' } } },
        },
        'package.json': {
            name: 'film-demo', version: '1.0.0', private: true, type: 'module',
            scripts: {
                check: 'node tools/check.mjs && node tools/render.mjs --check',
                build: 'node tools/template-build.mjs',
                inputs: 'node tools/inputs.mjs',
                compose: 'node tools/compose.mjs',
                render: 'node tools/template-render.mjs --out renders/out.mp4',
            },
        },
        'tools/template-render.mjs': 'throw new Error("Import must never execute me");\n',
        'index.html': '<!doctype html><title>film-demo</title>\n',
    };
}

function filmArchive(files) {
    return writeZip(Object.entries(files).map(([name, data]) => ({
        name: `film-demo-v1/${name}`,
        data: Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data),
    })));
}

test('unpack supports dependency-free film@1 templates without package-lock.json and validates film constraints', async t => {
    const files = filmTemplateFiles();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-unpack-film-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    const file = path.join(root, 'film.video');
    await fs.writeFile(file, filmArchive(files));
    const config = { workspace, catalogPath: path.join(workspace, 'catalog.json') };

    const result = await unpackVideo(config, { file, slug: 'my-film-project' }, {
        runCommand: () => { throw new Error('Must not run'); },
    });
    assert.equal(result.command, 'video:unpack');
    assert.match(result.slug, projectId);
    assert.equal(result.title, 'my-film-project');
    assert.equal(result.engine, 'film@1');
    assert.equal(result.dir, `productions/${result.slug}/videos/film-demo-v1`);
    const brief = await fs.readFile(path.join(workspace, 'productions', result.slug, 'BRIEF.md'), 'utf8');
    assert.ok(!brief.includes('npm ci'));

    const packed = await packVideo(config, { slug: result.slug });
    const roundtrip = await unpackVideo(config, { file: packed.output, slug: 'my-film-copy' });
    assert.equal(roundtrip.engine, 'film@1');
    assert.equal(roundtrip.video, 'film-demo-v1');

    const badCases = [
        ['film with hyperframes dep', draft => { draft['package.json'].dependencies = { hyperframes }; }],
        ['film with hyperframes in optional lock', draft => { draft['package-lock.json'] = { lockfileVersion: 3, packages: { 'node_modules/hyperframes': { version: hyperframes } } }; }],
        ['film with invalid render script', draft => { draft['package.json'].scripts.render = 'node tools/other.mjs'; }],
        ['film missing template-render.mjs', draft => { delete draft['tools/template-render.mjs']; }],
        ['film missing check script', draft => { delete draft['package.json'].scripts.check; }],
    ];
    for (const [label, mutate] of badCases) {
        await t.test(label, async child => {
            const badRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-unpack-film-bad-'));
            child.after(() => fs.rm(badRoot, { recursive: true, force: true }));
            const badWorkspace = path.join(badRoot, 'workspace');
            await fs.mkdir(badWorkspace);
            const badFiles = filmTemplateFiles();
            mutate(badFiles);
            const badFile = path.join(badRoot, 'bad-film.video');
            await fs.writeFile(badFile, filmArchive(badFiles));
            const badConfig = { workspace: badWorkspace, catalogPath: path.join(badWorkspace, 'catalog.json') };
            await assert.rejects(unpackVideo(badConfig, { file: badFile }), { code: 'VIDEO_INVALID' });
            await missing(badConfig.catalogPath);
            await missing(path.join(badWorkspace, 'productions'));
        });
    }
});
