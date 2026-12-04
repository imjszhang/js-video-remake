import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { appError } from './errors.js';

export const PRODUCTION_SCHEMA = 'video-remake.production@1';
export const PRODUCTION_ID_RE = /^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function assertProductionTitle(value) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw appError('INVALID_INPUT', '制作名称需要 1 到 200 个字符，不能包含换行或控制字符。');
    }
    return value.trim();
}

export function createProductionIdentity(title, { now = new Date() } = {}) {
    const name = assertProductionTitle(title);
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw appError('INVALID_INPUT', '制作创建时间无效。');
    const id = `p-${randomUUID()}`;
    return { id, slug: id, title: name, createdAt: now.toISOString() };
}

export async function writeProductionIdentity(productionDir, identity) {
    const { id, title, createdAt } = identity;
    if (!PRODUCTION_ID_RE.test(id)) throw appError('INVALID_INPUT', '制作 ID 必须是完整的 p-UUID。');
    const record = { schema: PRODUCTION_SCHEMA, id, title: assertProductionTitle(title), createdAt };
    await fs.writeFile(path.join(productionDir, 'PROJECT.json'), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
    return record;
}
