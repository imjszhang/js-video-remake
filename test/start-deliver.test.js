import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { downloadedVideo, legacyProduction, run, tempWorkspace } from './helpers.js';
import { readWebLibrary } from '../src/web-library.js';

async function boundWorkspace(t) {
    const workspace = await tempWorkspace(t, {
        videos: { abcdefghijk: downloadedVideo() },
    });
    await run(['bind', 'abcdefghijk'], workspace.env);
    return workspace;
}

test('start creates a permanent ID, preserves its name, and rejects using an existing ID', async (t) => {
    const workspace = await boundWorkspace(t);
    const result = await run(['start', 'youtube-abcdefghijk', '--as', 'my-face'], workspace.env);
    assert.equal(result.ok, true);
    const slug = result.data.production.slug;
    assert.match(slug, /^p-[0-9a-f-]{36}$/);
    assert.equal(result.data.production.id, slug);
    assert.equal(result.data.production.title, 'my-face');
    const root = path.join(workspace.directory, result.data.production.dir);
    for (const name of ['BRIEF.md', 'TREATMENT.md', 'PROGRESS.md', 'PROJECT.json', 'assets', 'drafts', 'videos']) {
        await fs.access(path.join(root, name));
    }
    await assert.rejects(fs.access(path.join(root, 'composition')), { code: 'ENOENT' });
    const brief = await fs.readFile(path.join(root, 'BRIEF.md'), 'utf8');
    assert.match(brief, /references\/youtube-abcdefghijk/);
    assert.ok(brief.includes(`remake video:new ${slug}`));
    await assert.rejects(
        run(['start', 'youtube-abcdefghijk', '--as', 'other', '--width', '1280'], workspace.env),
        (error) => error.code === 'INVALID_INPUT' && /video:new/.test(error.message),
    );
    await assert.rejects(
        run(['start', 'youtube-abcdefghijk', '--as', slug], workspace.env),
        (error) => error.code === 'ALREADY_EXISTS',
    );
});

test('list and get read the catalog', async (t) => {
    const workspace = await boundWorkspace(t);
    const { data: { production: { slug } } } = await run(['start', 'abcdefghijk', '--as', 'my-face'], workspace.env);
    const list = await run(['list'], workspace.env);
    assert.equal(list.data.references.length, 1);
    assert.equal(list.data.productions[0].slug, slug);
    const reference = await run(['get', 'youtube-abcdefghijk'], workspace.env);
    assert.equal(reference.data.kind, 'reference');
    const production = await run(['get', slug], workspace.env);
    assert.equal(production.data.kind, 'production');
});

test('deliver --from increments versions and writes a manifest', async (t) => {
    const workspace = await boundWorkspace(t);
    const { data: { production: { slug } } } = await run(['start', 'youtube-abcdefghijk', '--as', 'my-face'], workspace.env);
    const source = path.join(workspace.directory, 'draft.mp4');
    await fs.writeFile(source, 'take-one');
    const first = await run(['deliver', slug, '--from', source], workspace.env);
    assert.equal(first.data.version, 'v1');
    const second = await run(['deliver', slug, '--from', source], workspace.env);
    assert.equal(second.data.version, 'v2');
    const manifest = JSON.parse(await fs.readFile(
        path.join(workspace.directory, `deliverables/${slug}/v2/MANIFEST.json`),
        'utf8',
    ));
    assert.equal(manifest.slug, slug);
    assert.equal(manifest.productionId, slug);
    assert.deepEqual(manifest.referenceIds, ['youtube-abcdefghijk']);
    const catalog = JSON.parse(await fs.readFile(path.join(workspace.directory, 'catalog.json'), 'utf8'));
    assert.equal(catalog.productions[0].status, 'delivered');
    assert.equal(catalog.productions[0].deliverable.version, 'v2');
});

test('deliver rejects a Hypit build id', async (t) => {
    const workspace = await boundWorkspace(t);
    const { data: { production: { slug } } } = await run(['start', 'youtube-abcdefghijk', '--as', 'my-face'], workspace.env);
    await assert.rejects(
        run(['deliver', slug, '--build', '20260919-build', '--output', 'final.video'], workspace.env),
        (error) => error.code === 'INVALID_INPUT' && /--from/.test(error.message),
    );
});


test('legacy projects keep their slug, directory and CLI usage without identity backfill', async t => {
    const workspace = await boundWorkspace(t);
    await legacyProduction(workspace.directory, 'old-cut');
    const source = path.join(workspace.directory, 'draft.mp4');
    await fs.writeFile(source, 'legacy-take');
    const result = await run(['deliver', 'old-cut', '--from', source], workspace.env);
    assert.equal(result.data.production.slug, 'old-cut');
    assert.equal(result.data.production.id, undefined);
    assert.equal(result.data.production.dir, 'productions/old-cut');
    assert.equal((await run(['get', 'old-cut'], workspace.env)).data.production.slug, 'old-cut');
    await assert.rejects(run(['start', 'youtube-abcdefghijk', '--as', 'old-cut'], workspace.env), { code: 'ALREADY_EXISTS' });
    await assert.rejects(fs.access(path.join(workspace.directory, 'productions/old-cut/PROJECT.json')), { code: 'ENOENT' });
});

test('new project IDs drive package commands and web navigation while names stay readable', async t => {
    const workspace = await boundWorkspace(t);
    const title = '多设备同名制作';
    const { data: { production } } = await run(['start', 'youtube-abcdefghijk', '--as', title], workspace.env);
    const identityFile = path.join(workspace.directory, production.dir, 'PROJECT.json');
    const identityBefore = await fs.readFile(identityFile);
    const created = await run(['video:new', production.id, '--skip-install', '--width', '720', '--height', '1280', '--fps', '30', '--duration', '1'], workspace.env);
    assert.equal(created.data.slug, production.id);
    const manifest = JSON.parse(await fs.readFile(path.join(workspace.directory, created.data.dir, 'video.json'), 'utf8'));
    assert.equal(manifest.id, `${production.id}-code-v1`);
    assert.equal(manifest.title, `${title} code-v1`);
    const listed = await run(['video:list', production.id], workspace.env);
    assert.equal(listed.data.videos.length, 1);
    const library = await readWebLibrary(workspace.directory, { env: workspace.env });
    assert.equal(library.projects[0].id, production.id);
    assert.equal(library.projects[0].slug, production.id);
    assert.equal(library.projects[0].title, title);
    assert.deepEqual(await fs.readFile(identityFile), identityBefore);
    await assert.rejects(fs.access(path.join(workspace.directory, 'productions', title)), { code: 'ENOENT' });
});
