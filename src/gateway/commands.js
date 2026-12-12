import { appError } from '../errors.js';

export async function executeGateway(config, parsed, deps = {}) {
    const { command, positionals, flags } = parsed;
    const expected = ['gateway:revoke', 'device:daemon'].includes(command) ? 1 : 0;
    if (positionals.length !== expected) {
        const hint = command === 'device:daemon' ? '需要一个操作名（install、uninstall 或 status）' : '需要一个设备编号';
        throw appError('INVALID_INPUT', `${command} ${expected ? hint : '不接受位置参数'}。`);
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
    if (command === 'device:daemon') {
        const { manageDaemon } = await import('./daemon.js');
        return manageDaemon(config, positionals[0], {
            label: flags.label,
            host: flags.host || '127.0.0.1',
            port: flags.port || 8786,
        });
    }
    const client = await import('./client.js');
    if (command === 'device:status') {
        const status = await client.registrationStatus(config);
        if (flags.probe) return { ...status, probe: await client.probeGateway(config, deps) };
        return status;
    }
    if (command === 'device:heartbeat') return client.heartbeatGateway(config, deps);
    if (command === 'device:join') {
        return client.joinGateway(config, {
            gatewayUrl: flags.gateway, code: flags.code, name: flags.name,
            workbenchUrl: flags.url, shareProjects: flags.shareProjects ?? false,
        }, deps);
    }
    if (command === 'device:configure') {
        const options = {};
        if (flags.gateway !== undefined) options.gatewayUrl = flags.gateway;
        if (flags.url !== undefined) options.workbenchUrl = flags.url;
        if (flags.name !== undefined) options.name = flags.name;
        if (flags.enabled !== undefined) options.shareProjects = flags.enabled;
        else if (flags.shareProjects !== undefined) options.shareProjects = flags.shareProjects;
        if (!Object.keys(options).length) {
            throw appError('INVALID_INPUT', 'device:configure 至少需要 --gateway、--url、--name 或 --enabled 之一。');
        }
        return client.setRegistrationOptions(config, options, deps);
    }
    if (command === 'device:share') {
        if (typeof flags.enabled !== 'boolean') throw appError('INVALID_INPUT', 'device:share 需要 --enabled true 或 --enabled false。');
        return client.setRegistrationOptions(config, { shareProjects: flags.enabled }, deps);
    }
    if (command === 'device:leave') return client.leaveGateway(config, { force: flags.force ?? false }, deps);
    throw appError('INVALID_INPUT', '未知的网关或设备命令。');
}
