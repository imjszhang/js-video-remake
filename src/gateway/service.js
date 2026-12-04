import { createGatewayServer } from './server.js';
import { appError } from '../errors.js';

export function stopGatewayServer(server, { gracePeriodMs = 10000 } = {}) {
    return new Promise(resolve => {
        const timer = setTimeout(() => server.closeAllConnections(), gracePeriodMs);
        timer.unref();
        server.close(() => {
            clearTimeout(timer);
            resolve();
        });
    });
}

export async function serveGateway(config, deps = {}) {
    const server = await createGatewayServer(config, deps);
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(config.gateway.port, config.gateway.host, () => {
                server.removeListener('error', reject);
                resolve();
            });
        });
    } catch {
        throw appError('GATEWAY_LISTEN_FAILED', '网关启动失败，请检查监听地址和端口是否可用。');
    }
    const stop = () => { void stopGatewayServer(server); };
    if (deps.installSignalHandlers !== false) {
        for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
        server.once('close', () => {
            for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, stop);
        });
    }
    deps.onServer?.(server);
    const address = server.address();
    const host = config.gateway.host.includes(':') ? `[${config.gateway.host}]` : config.gateway.host;
    return { listening: true, url: config.gateway.publicUrl || `http://${host}:${address.port}/` };
}
