import { appError } from './errors.js';
import { readStoryboard, reviewShots, setAnchorFrozen, updateShotMeta } from './storyboard.js';
import { createStoryboardQueue } from './storyboard-queue.js';

function json(response, status, body, head = false) {
    const output = JSON.stringify(body);
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(output),
        'Cache-Control': 'no-store',
    });
    response.end(head ? undefined : output);
}

async function readJsonBody(request, maxBytes = 64 * 1024) {
    if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        request.resume();
        throw appError('INVALID_INPUT', '请求需要 JSON 内容。');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBytes) {
            request.resume();
            throw appError('TOO_LARGE', '请求内容过大。');
        }
        chunks.push(chunk);
    }
    try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw appError('INVALID_INPUT', '请求内容必须是 JSON 对象。');
        }
        return body;
    } catch (error) {
        if (error.code) throw error;
        throw appError('INVALID_INPUT', '请求内容不是有效的 JSON。');
    }
}

function errorStatus(error) {
    if (error?.code === 'NOT_FOUND') return 404;
    if (error?.code === 'TOO_LARGE') return 413;
    if (error?.code === 'HUB_UNCERTAIN' || error?.code === 'LEDGER_BUSY' || error?.code === 'ALREADY_EXISTS') return 409;
    if (error?.code) return 400;
    return 500;
}

function assertWriteOrigin(request) {
    if (request.headers['x-remake-action'] !== 'storyboard' || request.headers['sec-fetch-site'] === 'cross-site') {
        request.resume();
        return false;
    }
    return true;
}

function publicBoard(board) {
    const { media: _media, ...rest } = board;
    return rest;
}

export function createStoryboardController({ root, deps = {}, sendAsset }) {
    const queue = deps.queue || createStoryboardQueue({ root, deps });

    async function handle(request, response, url) {
        const prefix = /^\/api\/projects\/([a-z0-9-]+)\/storyboard(?:\/(.*))?$/.exec(url.pathname);
        if (!prefix) return false;
        const slug = prefix[1];
        const rest = prefix[2] || '';
        const method = request.method;
        const head = method === 'HEAD';

        try {
            if (!rest && ['GET', 'HEAD'].includes(method)) {
                const board = await readStoryboard(root, slug, { queueSnapshot: queue.snapshot(slug) });
                if (!board) return json(response, 404, { error: '项目不存在。' }, head), true;
                json(response, 200, publicBoard(board), head);
                return true;
            }

            const mediaMatch = /^media\/([a-f0-9]{32})$/.exec(rest);
            if (mediaMatch && ['GET', 'HEAD'].includes(method)) {
                const board = await readStoryboard(root, slug, { queueSnapshot: queue.snapshot(slug) });
                const asset = board?.media?.get(mediaMatch[1]);
                if (!asset) {
                    json(response, 404, { error: '分镜媒体不存在。' }, head);
                    return true;
                }
                await sendAsset(request, response, asset, url.searchParams.has('download'));
                return true;
            }

            if (method !== 'POST') {
                response.setHeader('Allow', 'GET, HEAD, POST');
                json(response, 405, { error: '不支持的请求方法。' });
                return true;
            }

            if (!assertWriteOrigin(request)) {
                json(response, 403, { error: '请从分镜看板页面发起操作。' });
                return true;
            }

            const shotMatch = /^shots\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(rest);
            if (shotMatch) {
                const body = await readJsonBody(request);
                const updated = await updateShotMeta(root, slug, shotMatch[1], body);
                const board = await readStoryboard(root, slug, { queueSnapshot: queue.snapshot(slug) });
                json(response, 200, { ok: true, shot: updated, summary: board?.summary || null });
                return true;
            }

            if (rest === 'review') {
                const body = await readJsonBody(request);
                const result = await reviewShots(root, slug, body);
                const board = await readStoryboard(root, slug, { queueSnapshot: queue.snapshot(slug) });
                json(response, 200, { ok: true, ...result, summary: board?.summary || null });
                return true;
            }

            const anchorMatch = /^anchors\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/freeze$/.exec(rest);
            if (anchorMatch) {
                const body = await readJsonBody(request);
                const frozen = body.frozen !== false;
                const anchor = await setAnchorFrozen(root, slug, anchorMatch[1], frozen);
                json(response, 200, { ok: true, anchor });
                return true;
            }

            if (rest === 'jobs') {
                const body = await readJsonBody(request);
                const result = await queue.enqueue(slug, body);
                json(response, 202, { ok: true, ...result });
                return true;
            }

            const cancelJobMatch = /^jobs\/([A-Za-z0-9_-]{1,80})\/cancel$/.exec(rest);
            if (cancelJobMatch) {
                request.resume();
                const result = queue.cancelJob(slug, cancelJobMatch[1]);
                json(response, 200, { ok: true, ...result, queue: queue.snapshot(slug) });
                return true;
            }

            if (rest === 'queue/cancel') {
                const hasJson = request.headers['content-type']?.split(';')[0].trim() === 'application/json';
                const body = hasJson ? await readJsonBody(request) : (request.resume(), {});
                const kind = body.kind === 'keyframe' || body.kind === 'video' ? body.kind : undefined;
                const result = queue.cancelAll(slug, kind);
                json(response, 200, { ok: true, ...result });
                return true;
            }

            json(response, 404, { error: '未知的分镜接口。' });
            return true;
        } catch (error) {
            if (!response.headersSent && !response.destroyed) {
                json(response, errorStatus(error), { error: error.message || '分镜操作失败。' });
            }
            return true;
        }
    }

    return {
        handle,
        queue,
        close: () => queue.close(),
    };
}
