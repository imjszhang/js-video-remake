import os from 'node:os';
import path from 'node:path';
import { appError } from '../errors.js';

const invalid = message => appError('CONFIG_INVALID', message);

export function normalizeGatewayUrl(value, label = '网关地址') {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 2048
        || /[\u0000-\u001f\u007f]/.test(value) || /\s/.test(value.trim())) throw invalid(`${label}需要有效的 HTTP(S) 地址。`);
    try {
        const url = new URL(value.trim());
        if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || value.includes('?') || value.includes('#')) throw new Error();
        return url.href.replace(/\/+$/, '');
    } catch { throw invalid(`${label}需要不含凭据、查询参数或片段的 HTTP(S) 地址。`); }
}

export function normalizeGatewayConfig(raw = {}, { workspace = process.cwd(), overrides = {}, env = {} } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('gateway 必须是对象。');
    const host = overrides.gatewayHost ?? env.VIDEO_REMAKE_GATEWAY_HOST ?? raw.host ?? '127.0.0.1';
    if (typeof host !== 'string' || !host || host.length > 253 || !/^[a-zA-Z0-9.:-]+$/.test(host)) throw invalid('gateway.host 必须是有效的监听主机名或 IP 地址。');
    const number = (override, variable, key, fallback, maximum) => {
        const value = Number(overrides[override] ?? env[variable] ?? raw[key] ?? fallback);
        if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw invalid(`gateway.${key} 必须是 1 到 ${maximum} 的整数。`);
        return value;
    };
    const directory = overrides.gatewayDataDir ?? env.VIDEO_REMAKE_GATEWAY_DATA_DIR ?? raw.dataDir ?? '.gateway';
    if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) throw invalid('gateway.dataDir 必须是有效目录。');
    const trimmed = directory.trim();
    const publicUrl = overrides.gatewayPublicUrl ?? env.VIDEO_REMAKE_GATEWAY_PUBLIC_URL ?? raw.publicUrl;
    return {
        host,
        port: number('gatewayPort', 'VIDEO_REMAKE_GATEWAY_PORT', 'port', 8787, 65535),
        offlineAfterMs: number('gatewayOfflineAfterMs', 'VIDEO_REMAKE_GATEWAY_OFFLINE_AFTER_MS', 'offlineAfterMs', 90000, 2147483647),
        dataDir: trimmed.startsWith('~/') ? path.join(os.homedir(), trimmed.slice(2)) : path.resolve(workspace, trimmed),
        publicUrl: publicUrl === undefined || publicUrl === null ? null : normalizeGatewayUrl(publicUrl, '网关公开地址'),
        deviceFile: path.join(workspace, '.device-registration.json'),
    };
}
