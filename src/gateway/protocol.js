import { appError } from '../errors.js';

export const GATEWAY_SCHEMA = 'video-remake.gateway@1';
export const PROJECT_ID = /^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_PROJECTS = 2000;
export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function gatewayError(code, message, status = 400) {
    return Object.assign(appError(code, message), { status });
}

export function fields(value, allowed, required = allowed) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !allowed.includes(key))
        || required.some(key => !Object.hasOwn(value, key))) {
        throw gatewayError('GATEWAY_INVALID', '请求字段不符合网关协议，请仅发送允许的设备或项目摘要字段。');
    }
    return value;
}

export function textField(value, label, max = 200) {
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
        throw gatewayError('GATEWAY_INVALID', `${label}格式无效。`);
    }
    return value.trim();
}

export function deviceId(value) {
    if (typeof value !== 'string' || !/^d-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
        throw gatewayError('GATEWAY_INVALID', '设备编号必须是完整的 d-UUID。');
    }
    return value;
}

export function workbenchUrl(value) {
    const input = textField(value, '工作台地址', 2048);
    let url;
    try { url = new URL(input); } catch { throw gatewayError('GATEWAY_INVALID', '工作台地址需要完整的 HTTP 或 HTTPS 地址。'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || input.includes('?') || input.includes('#')) {
        throw gatewayError('GATEWAY_INVALID', '工作台地址只接受不含凭据、查询参数或片段的 HTTP 或 HTTPS 地址。');
    }
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url.href;
}

function timestamp(value, label) {
    const input = textField(value, label, 50);
    const parsed = new Date(input);
    if (!Number.isFinite(parsed.getTime())) throw gatewayError('GATEWAY_INVALID', `${label}格式无效。`);
    return parsed.toISOString();
}

export function projects(value) {
    if (!Array.isArray(value) || value.length > MAX_PROJECTS) throw gatewayError('GATEWAY_INVALID', `项目摘要最多 ${MAX_PROJECTS} 条。`);
    const seen = new Set();
    return value.map(item => {
        fields(item, ['id', 'slug', 'title', 'status', 'updatedAt'], ['slug', 'title']);
        const slug = textField(item.slug, '项目标识', 200);
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || seen.has(slug)) throw gatewayError('GATEWAY_INVALID', '项目标识无效或重复。');
        seen.add(slug);
        const result = { slug, title: textField(item.title, '项目名称', 500) };
        if (item.id !== undefined) {
            if (typeof item.id !== 'string' || !PROJECT_ID.test(item.id)) throw gatewayError('GATEWAY_INVALID', '项目永久编号必须是完整的 p-UUID。');
            result.id = item.id;
        }
        if (item.status !== undefined) result.status = textField(item.status, '项目状态', 100);
        if (item.updatedAt !== undefined) result.updatedAt = timestamp(item.updatedAt, '项目时间');
        return result;
    });
}

export function registration(value) {
    fields(value, ['code', 'deviceId', 'name', 'workbenchUrl', 'version']);
    return { code: textField(value.code, '配对码', 100), deviceId: deviceId(value.deviceId),
        name: textField(value.name, '设备名称', 100), workbenchUrl: workbenchUrl(value.workbenchUrl), version: textField(value.version, '版本', 100) };
}

export function heartbeat(value) {
    fields(value, ['deviceId', 'name', 'workbenchUrl', 'version', 'shareProjects', 'projects']);
    if (typeof value.shareProjects !== 'boolean') throw gatewayError('GATEWAY_INVALID', '分享项目开关必须是布尔值。');
    const summaries = projects(value.projects);
    return { deviceId: deviceId(value.deviceId), name: textField(value.name, '设备名称', 100),
        workbenchUrl: workbenchUrl(value.workbenchUrl), version: textField(value.version, '版本', 100),
        shareProjects: value.shareProjects, projects: value.shareProjects ? summaries : [] };
}

export function projectLink(base, slug) {
    const url = new URL(workbenchUrl(base));
    url.hash = `project=${encodeURIComponent(slug)}`;
    return url.href;
}
