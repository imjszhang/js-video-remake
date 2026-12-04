import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readCatalog, upsertProduction, writeCatalog } from '../src/catalog.js';
import { createProductionIdentity, PRODUCTION_ID_RE, PRODUCTION_SCHEMA } from '../src/production-identity.js';
import { getEntry, openProduction, startProduction } from '../src/start.js';

async function workspace(t, productions = []) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'production-identity-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const config = { workspace: root, catalogPath: path.join(root, 'catalog.json') };
    await writeCatalog(config.catalogPath, {
        version: 1, references: [{ id: 'local-reference', dir: 'references/local-reference' }], productions,
    });
    return config;
}

test('independent devices and repeated titles create different permanent project IDs', async t => {
    const firstDevice = await workspace(t);
    const secondDevice = await workspace(t);
    const title = '同名产品介绍';
    const [first, second] = await Promise.all([
        startProduction(firstDevice, { refId: 'local-reference', title }),
        startProduction(secondDevice, { refId: 'local-reference', title }),
    ]);
    const repeated = await startProduction(firstDevice, { refId: 'local-reference', slug: title });
    assert.equal(new Set([first, second, repeated].map(result => result.production.id)).size, 3);
    for (const [config, result] of [[firstDevice, first], [secondDevice, second], [firstDevice, repeated]]) {
        const production = result.production;
        assert.match(production.id, PRODUCTION_ID_RE);
        assert.equal(production.slug, production.id);
        assert.equal(production.title, title);
        assert.equal(production.dir, `productions/${production.id}`);
        const root = path.join(config.workspace, production.dir);
        const identity = JSON.parse(await fs.readFile(path.join(root, 'PROJECT.json'), 'utf8'));
        assert.deepEqual(identity, { schema: PRODUCTION_SCHEMA, id: production.id, title, createdAt: production.createdAt });
        assert.deepEqual((await openProduction(config, production.id)).production, production);
        assert.equal((await getEntry(config, production.id)).production.id, production.id);
        const brief = await fs.readFile(path.join(root, 'BRIEF.md'), 'utf8');
        assert.ok(brief.startsWith(`# ${title}\n`));
        assert.ok(brief.includes(`remake video:new ${production.id}`));
    }
    assert.equal((await readCatalog(firstDevice.catalogPath)).productions.length, 2);
    assert.equal((await readCatalog(secondDevice.catalogPath)).productions.length, 1);
});

test('legacy slugs remain readable without identity backfill or directory changes', async t => {
    const legacy = { slug: 'legacy-name', dir: 'productions/legacy-name', referenceIds: ['local-reference'], status: 'commissioned' };
    const config = await workspace(t, [legacy]);
    const root = path.join(config.workspace, legacy.dir);
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'BRIEF.md'), '旧制作内容');
    const before = await fs.readFile(config.catalogPath);
    assert.deepEqual((await openProduction(config, legacy.slug)).production, legacy);
    assert.deepEqual((await getEntry(config, legacy.slug)).production, legacy);
    assert.deepEqual(await fs.readFile(config.catalogPath), before);
    await assert.rejects(fs.access(path.join(root, 'PROJECT.json')), { code: 'ENOENT' });
    await assert.rejects(startProduction(config, { refId: 'local-reference', slug: legacy.slug }), { code: 'ALREADY_EXISTS' });
    assert.deepEqual(await fs.readFile(config.catalogPath), before);
    const fresh = await startProduction(config, { refId: 'local-reference', slug: 'new-name' });
    assert.equal(fresh.production.title, 'new-name');
    assert.deepEqual((await readCatalog(config.catalogPath)).productions[0], legacy);
    assert.equal(await fs.readFile(path.join(root, 'BRIEF.md'), 'utf8'), '旧制作内容');
});

test('creation refuses an orphan legacy directory and does not replace its files', async t => {
    const config = await workspace(t);
    const orphan = path.join(config.workspace, 'productions/orphan');
    await fs.mkdir(orphan, { recursive: true });
    await fs.writeFile(path.join(orphan, 'keep'), 'existing');
    const before = await fs.readFile(config.catalogPath);
    await assert.rejects(startProduction(config, { refId: 'local-reference', slug: 'orphan' }), { code: 'ALREADY_EXISTS' });
    assert.deepEqual(await fs.readFile(config.catalogPath), before);
    assert.equal(await fs.readFile(path.join(orphan, 'keep'), 'utf8'), 'existing');
    assert.deepEqual(await fs.readdir(path.join(config.workspace, 'productions')), ['orphan']);
});

test('permanent identities reject reassignment and duplicate identity records', async t => {
    const config = await workspace(t);
    const identity = createProductionIdentity('制作', { now: new Date('2026-01-01T00:00:00Z') });
    assert.equal(identity.createdAt, '2026-01-01T00:00:00.000Z');
    const catalog = await readCatalog(config.catalogPath);
    upsertProduction(catalog, { ...identity, dir: `productions/${identity.slug}` });
    assert.throws(() => upsertProduction(catalog, { slug: identity.slug, id: createProductionIdentity('另一制作').id }), { code: 'CATALOG_INVALID' });
    catalog.productions.push({ ...identity, slug: 'different-name' });
    await assert.rejects(writeCatalog(config.catalogPath, catalog), { code: 'CATALOG_INVALID' });
    assert.equal((await readCatalog(config.catalogPath)).productions.length, 0);
});

test('invalid creation input and missing references leave no new identity or catalog entry', async t => {
    const config = await workspace(t);
    const before = await fs.readFile(config.catalogPath);
    for (const title of ['', '  ', 'line\nbreak', 'x'.repeat(201)]) {
        await assert.rejects(startProduction(config, { refId: 'local-reference', title }), { code: 'INVALID_INPUT' });
    }
    await assert.rejects(startProduction(config, { refId: 'missing', title: '合法名称' }), { code: 'NOT_FOUND' });
    assert.deepEqual(await fs.readFile(config.catalogPath), before);
    await assert.rejects(fs.access(path.join(config.workspace, 'productions')), { code: 'ENOENT' });
});
