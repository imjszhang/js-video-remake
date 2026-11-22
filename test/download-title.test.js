import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispositionTitle, directDownloadTitle } from '../src/downloads/title.js';

test('server filename prefers UTF-8, strips paths and extension and falls back safely', () => {
    assert.equal(dispositionTitle("attachment; filename=download.mp4; filename*=UTF-8''%E4%B8%AD%E6%96%87.mp4"), '中文');
    assert.equal(dispositionTitle('attachment; filename="folder/name; demo.MP4"'), 'name; demo');
    assert.equal(dispositionTitle("attachment; filename=fallback.mp4; filename*=UTF-8''%broken"), 'fallback');
    assert.equal(dispositionTitle('inline'), undefined);
});

test('title lookup follows redirects using HEAD and tolerates missing metadata', async () => {
    const calls = [];
    const title = await directDownloadTitle('https://example.com/download', { fetchImpl: async (url, init) => {
        calls.push([url, init.method]);
        return calls.length === 1 ? new Response(null, { status: 302, headers: { location: '/file' } })
            : new Response(null, { headers: { 'content-disposition': "attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.mp4" } });
    } });
    assert.equal(title, '中文');
    assert.deepEqual(calls, [['https://example.com/download', 'HEAD'], ['https://example.com/file', 'HEAD']]);
    assert.equal(await directDownloadTitle('https://example.com/download', { fetchImpl: async () => { throw new Error('offline'); } }), undefined);
});

test('HTTP proxy HEAD reads headers without waiting for the advertised video body', async t => {
    const { default: http } = await import('node:http');
    const { once } = await import('node:events');
    const server = http.createServer((request, response) => {
        assert.equal(request.method, 'HEAD');
        response.writeHead(200, { 'content-length': '9196429', 'content-disposition': 'attachment; filename="proxy-video.mp4"' });
        response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    assert.equal(await directDownloadTitle('http://example.com/video', {
        proxy: `http://127.0.0.1:${server.address().port}`,
    }), 'proxy-video');
});
