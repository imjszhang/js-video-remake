import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createReferencePoster } from '../src/reference-poster.js';

test('first-frame extraction shares concurrent requests and invalidates changed files', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'reference-poster-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'video.mp4');
    await fs.writeFile(file, 'video');
    let calls = 0;
    const jpeg = Buffer.from([255, 216, 255, 217]);
    const poster = createReferencePoster({ runFfmpeg: async args => {
        calls += 1;
        assert.equal(args[args.indexOf('-i') + 1], file);
        assert.equal(args[args.indexOf('-frames:v') + 1], '1');
        assert.ok(!args.includes('-ss'));
        return { stdout: jpeg };
    } });
    const results = await Promise.all([poster({ path: file }), poster({ path: file })]);
    assert.deepEqual(results, [jpeg, jpeg]);
    assert.equal(calls, 1);
    await poster({ path: file });
    assert.equal(calls, 1);
    await fs.writeFile(file, 'changed-video');
    await poster({ path: file });
    assert.equal(calls, 2);
    const link = path.join(root, 'link.mp4');
    await fs.symlink(file, link);
    await assert.rejects(poster({ path: link }));
    assert.equal(calls, 2);
});

test('failed first-frame extraction can retry', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'reference-poster-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'video.mp4');
    await fs.writeFile(file, 'video');
    let calls = 0;
    const poster = createReferencePoster({ runFfmpeg: async () => {
        if (++calls === 1) throw new Error('decode failed');
        return { stdout: Buffer.from([255, 216, 255, 217]) };
    } });
    await assert.rejects(poster({ path: file }));
    assert.ok(Buffer.isBuffer(await poster({ path: file })));
});
