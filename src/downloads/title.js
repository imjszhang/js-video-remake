import { httpFetch } from '../http.js';

export function dispositionTitle(header) {
    if (typeof header !== 'string') return undefined;
    const fields = new Map();
    const pattern = /;\s*([\w*-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]*))/g;
    for (const match of header.matchAll(pattern)) {
        fields.set(match[1].toLowerCase(), match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3].trim());
    }
    let filename;
    const extended = fields.get('filename*');
    if (extended) {
        const encoded = /^utf-8'[^']*'(.*)$/i.exec(extended);
        if (encoded) { try { filename = decodeURIComponent(encoded[1]); } catch { /* Use the plain filename. */ } }
    }
    filename ||= fields.get('filename');
    if (!filename) return undefined;
    return filename.split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\.(mp4|webm|mkv|mov|m4v)$/i, '').trim().slice(0, 500) || undefined;
}

export async function directDownloadTitle(url, { proxy, fetchImpl, signal, timeoutMs = 5000 } = {}) {
    try {
        const requestSignal = AbortSignal.any([AbortSignal.timeout(Math.max(1, timeoutMs)), ...(signal ? [signal] : [])]);
        const fetcher = httpFetch(proxy, fetchImpl);
        // Follow only HTTP(S) redirects, without forwarding credentials or cookies.
        let target = new URL(url);
        for (let count = 0; count < 5; count += 1) {
            if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return undefined;
            const response = await fetcher(target.href, { method: 'HEAD', redirect: 'manual', signal: requestSignal });
            const title = response.ok ? dispositionTitle(response.headers.get('content-disposition')) : undefined;
            const location = response.headers.get('location');
            await response.body?.cancel();
            if (title || ![301, 302, 303, 307, 308].includes(response.status) || !location) return title;
            target = new URL(location, target);
        }
    } catch { /* Optional metadata must not make an otherwise valid download fail. */ }
    return undefined;
}
