import { httpProxyFetch, socksFetch } from './media/socks.js';

function parseIpv4(hostname) {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
    if (!match) return null;
    const parts = match.slice(1).map(Number);
    return parts.every(part => part >= 0 && part <= 255) ? parts : null;
}

function extractMappedIpv4(bare) {
    const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(bare);
    if (dotted) return parseIpv4(dotted[1]);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
    if (!hex) return null;
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isBypassIpv4(octets) {
    if (!octets) return false;
    const [a, b] = octets;
    return (
        a === 127 // Loopback 127.0.0.0/8
        || a === 10 // RFC1918 10.0.0.0/8
        || (a === 100 && b >= 64 && b <= 127) // Tailscale CGNAT 100.64.0.0/10
        || (a === 172 && b >= 16 && b <= 31) // RFC1918 172.16.0.0/12
        || (a === 192 && b === 168) // RFC1918 192.168.0.0/16
        || (a === 169 && b === 254) // Link-local 169.254.0.0/16
    );
}

export function shouldBypassProxy(hostname) {
    if (typeof hostname !== 'string' || !hostname) return false;
    const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
    const bare = normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized;
    if (bare === 'localhost' || bare === '::1') return true;
    if (bare.endsWith('.local') || bare.endsWith('.ts.net')) return true;
    if (isBypassIpv4(parseIpv4(bare))) return true;
    if (isBypassIpv4(extractMappedIpv4(bare))) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(bare) || /^fe[89ab][0-9a-f]:/.test(bare)) return true;
    return false;
}

// Program HTTP. SOCKS5 and HTTP proxies carry public requests; loopback,
// Tailscale CGNAT (100.64.0.0/10) and private LAN targets always connect directly.
// Injected fetch implementations stay unchanged so tests do not open a proxy.
export function httpFetch(proxy, fetchImpl = fetch) {
    if (!proxy || fetchImpl !== fetch) return fetchImpl;
    const forward = proxy.startsWith('socks5:') ? socksFetch : httpProxyFetch;
    return (url, init) => {
        if (init?.direct) return fetchImpl(url, init);
        let target;
        try { target = new URL(url, 'http://local.invalid'); } catch { return fetchImpl(url, init); }
        if (shouldBypassProxy(target.hostname)) return fetchImpl(url, init);
        return forward(proxy, typeof url === 'string' ? url : target.href, init);
    };
}
