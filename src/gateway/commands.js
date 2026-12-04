import { appError } from '../errors.js';

export async function executeGateway(config, parsed, deps = {}) {
    const { command, positionals, flags } = parsed;
    const expected = command === 'gateway:revoke' ? 1 : 0;
    if (positionals.length !== expected) {
        throw appError('INVALID_INPUT', `${command} ${expected ? '需要一个设备编号' : '不接受位置参数'}。`);
    }
    if (command.startsWith('gateway:')) {
        if (command === 'gateway:serve') {
            const { serveGateway } = await import('./service.js');
            return serveGateway(config, deps);
        }
        const store = await import('./store.js');
        if (command === 'gateway:init') return store.initGateway(config);
        if (command === 'gateway:pair') return store.createPairing(config, deps);
        if (command === 'gateway:devices') return store.listGatewayDevices(config, deps);
        if (command === 'gateway:projects') return store.listGatewayProjects(config, deps);
        if (command === 'gateway:revoke') return store.revokeGatewayDevice(config, positionals[0]);
    }
    const client = await import('./client.js');
    if (command === 'device:status') return client.registrationStatus(config);
    if (command === 'device:heartbeat') return client.heartbeatGateway(config, deps);
    if (command === 'device:join') {
        return client.joinGateway(config, {
            gatewayUrl: flags.gateway, code: flags.code, name: flags.name,
            workbenchUrl: flags.url, shareProjects: flags.shareProjects ?? false,
        }, deps);
    }
    if (command === 'device:share') {
        if (typeof flags.enabled !== 'boolean') throw appError('INVALID_INPUT', 'device:share 需要 --enabled true 或 --enabled false。');
        return client.setRegistrationOptions(config, { shareProjects: flags.enabled }, deps);
    }
    if (command === 'device:leave') return client.leaveGateway(config, { force: flags.force ?? false }, deps);
    throw appError('INVALID_INPUT', '未知的网关或设备命令。');
}
