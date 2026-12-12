#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { createWebServer } from '../src/web-server.js';
import { resolveConfig } from '../src/config.js';
import { startRegistrationHeartbeat } from '../src/gateway/client.js';

const root = process.env.REMAKE_ROOT || fileURLToPath(new URL('../', import.meta.url));
const host = process.env.REMAKE_HOST || '127.0.0.1';
const port = Number(process.env.REMAKE_PORT || 8786);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write('REMAKE_PORT 必须是 1–65535 的端口号。\n');
    process.exit(1);
}
const server = createWebServer({ root });
let registration;
let lastRegistrationError;
server.on('error', (error) => { process.stderr.write(`Video Remake 启动失败：${error.message}\n`); process.exitCode = 1; });
server.listen(port, host, () => {
    process.stdout.write(`Video Remake: http://${host}:${port}/\n`);
    try {
        const runtimeConfig = resolveConfig({ workspace: root });
        registration = startRegistrationHeartbeat(runtimeConfig, {
            onError: (error) => {
                const key = `${error?.code || 'UNKNOWN'}:${error?.httpStatus || ''}`;
                if (lastRegistrationError !== key) {
                    const statusText = error?.httpStatus ? ` HTTP ${error.httpStatus}` : '';
                    const detail = error?.code ? `${error.code}${statusText}` : 'GATEWAY_UNAVAILABLE';
                    process.stderr.write(`设备网关心跳异常 [${detail}]：${error?.message || '暂不可用'}；本机工作台继续运行。\n`);
                }
                lastRegistrationError = key;
            },
            onRecovered: (status) => {
                lastRegistrationError = undefined;
                process.stderr.write(`设备网关心跳已恢复在线（协议 v${status?.protocolVersion || 1}，网关 ${status?.gatewayUrl || ''}）。\n`);
            },
        });
    } catch {
        process.stderr.write('设备登记设置无效；本机工作台继续运行。\n');
    }
});
server.once('close', () => { void registration?.stop(); });
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
        const stopped = Promise.allSettled([server.shutdownTasks(), registration?.stop()]);
        server.close(async () => { await stopped; process.exit(0); });
        setTimeout(() => process.exit(0), 5000).unref();
    });
}
