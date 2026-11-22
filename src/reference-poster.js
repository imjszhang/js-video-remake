import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

// Extract lazily, serialize decoding and keep a bounded in-memory cache.
export function createReferencePoster({ runFfmpeg = args => execute('ffmpeg', args, {
    encoding: 'buffer', timeout: 15000, maxBuffer: 2 * 1024 * 1024,
}) } = {}) {
    const cache = new Map();
    let queue = Promise.resolve();
    return async asset => {
        if (await fs.realpath(asset.path) !== asset.path) throw new Error('原片路径已变化。');
        const stat = await fs.stat(asset.path);
        if (!stat.isFile()) throw new Error('原片不可读取。');
        const key = JSON.stringify([asset.path, stat.size, stat.mtimeMs, stat.ctimeMs]);
        if (cache.has(key)) return cache.get(key);
        const pending = queue.then(async () => {
            if (await fs.realpath(asset.path) !== asset.path) throw new Error('原片路径已变化。');
            const result = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin',
                '-protocol_whitelist', 'file,pipe', '-i', asset.path, '-map', '0:v:0',
                '-frames:v', '1', '-vf', 'scale=640:640:force_original_aspect_ratio=decrease',
                '-threads', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']);
            const output = result.stdout;
            if (!Buffer.isBuffer(output) || output.length < 3 || output[0] !== 0xff || output[1] !== 0xd8) {
                throw new Error('无法读取视频第一帧。');
            }
            return output;
        });
        queue = pending.catch(() => {});
        cache.set(key, pending);
        if (cache.size > 64) cache.delete(cache.keys().next().value);
        // Failed attempts can be retried on the next request.
        pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
        return pending;
    };
}
