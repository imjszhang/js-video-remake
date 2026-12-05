const REFRESH_INTERVAL = 30000;

/** 登记信息仍是外部输入；仅允许浏览器直接打开不含凭据的 HTTP(S) 地址。 */
export function safeLinkHref(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch { return null; }
}

export function formatTimestamp(value) {
    if (!value) return '尚未上报';
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '时间未知';
}

export function createGatewayApp({
    document: doc = globalThis.document,
    fetchImpl = globalThis.fetch,
    clipboard = globalThis.navigator?.clipboard,
    confirmImpl = message => globalThis.confirm(message),
    setTimeoutImpl = globalThis.setTimeout,
    clearTimeoutImpl = globalThis.clearTimeout,
    now = () => Date.now(),
    apiBase = new URL('./api/gateway/', import.meta.url),
    gatewaySessionUrl = null,
} = {}) {
    const ids = ['page-status', 'login-panel', 'login-form', 'admin-token', 'login-button', 'dashboard', 'session-actions', 'refresh-button', 'logout-button', 'logout-retry-button', 'gateway-id', 'device-count', 'online-count', 'project-count', 'devices-list', 'projects-list', 'pairing-button', 'pairing-result', 'pairing-code', 'pairing-expiry', 'copy-pairing-button'];
    const ui = Object.fromEntries(ids.map(id => [id, doc.getElementById(id)]));
    let authenticated = false;
    let epoch = 0;
    let pollTimer;
    let expiryTimer;
    let pendingRefresh;
    let pairing;
    let workbenchRoutes = {};

    const element = (tag, className, text) => {
        const node = doc.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = String(text);
        return node;
    };
    const status = (message, error = false) => {
        ui['page-status'].textContent = message;
        ui['page-status'].dataset.level = error ? 'error' : 'info';
    };
    const stopPolling = () => {
        clearTimeoutImpl(pollTimer);
        pollTimer = undefined;
    };
    const clearPairing = () => {
        clearTimeoutImpl(expiryTimer);
        expiryTimer = undefined;
        pairing = null;
        ui['pairing-code'].value = '';
        ui['pairing-expiry'].textContent = '';
        ui['pairing-result'].hidden = true;
    };
    const showLogin = (message = '请输入管理员令牌登录。', error = false) => {
        authenticated = false;
        epoch += 1;
        stopPolling();
        clearPairing();
        ui['admin-token'].value = '';
        ui['login-panel'].hidden = false;
        ui.dashboard.hidden = true;
        ui['session-actions'].hidden = true;
        ui['logout-retry-button'].hidden = true;
        ui['devices-list'].replaceChildren();
        ui['projects-list'].replaceChildren();
        ui['gateway-id'].textContent = '';
        for (const id of ['device-count', 'online-count', 'project-count']) ui[id].textContent = '0';
        ui['login-button'].disabled = false;
        ui['pairing-button'].disabled = false;
        ui['refresh-button'].disabled = false;
        status(message, error);
    };
    const request = async (route, { method = 'GET', body } = {}) => {
        const response = await fetchImpl(new URL(route, apiBase), {
            method,
            credentials: 'same-origin',
            mode: 'same-origin',
            cache: 'no-store',
            headers: { 'X-Gateway-App-Request': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const data = await response.json();
        if (!response.ok) {
            const error = new Error(data.error || `请求失败（${response.status}）`);
            error.status = response.status;
            throw error;
        }
        return data;
    };
    const handleError = (error, prefix) => {
        if (error.status === 401) showLogin('登录已失效，请重新输入管理员令牌。', true);
        else status(`${prefix}：${error.message}`, true);
    };
    const link = (label, address) => {
        const href = safeLinkHref(address);
        if (!href) return element('span', 'muted', '地址不可用');
        const anchor = element('a', '', label);
        anchor.href = href;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        return anchor;
    };
    const presence = online => element('span', `presence${online ? ' online' : ''}`, online ? '在线' : '离线');
    const deviceEntry = device => {
        if (!gatewaySessionUrl) return safeLinkHref(device.workbenchUrl);
        const route = workbenchRoutes[device.deviceId];
        if (typeof route !== 'string' || !/^\.\/workbenches\/d-[a-f0-9-]+\/$/.test(route)) return null;
        return safeLinkHref(new URL(route, new URL('../../', apiBase)).href);
    };
    const renderDevice = device => {
        const entry = deviceEntry(device);
        const card = element('article', 'device-card');
        const heading = element('div', 'card-heading');
        heading.append(element('h3', '', device.name || device.deviceId), presence(device.online));
        const details = element('dl', 'device-details');
        for (const [label, value] of [
            ['版本', device.version || '尚未上报'],
            ['地址', entry || (gatewaySessionUrl ? '未配置代理入口' : '尚未设置')],
            ['最近上报', formatTimestamp(device.lastSeen)],
            ['项目索引', device.shareProjects ? `已开启 · ${device.projectCount ?? 0} 个项目` : '未开启'],
        ]) details.append(element('dt', '', label), element('dd', '', value));
        const actions = element('div', 'card-actions');
        const revokeButton = element('button', 'danger', '撤销登记');
        revokeButton.type = 'button';
        revokeButton.addEventListener('click', () => revokeDevice(device, revokeButton));
        if (entry) actions.append(link('打开工作台 ↗', entry));
        if (gatewaySessionUrl) actions.append(link('局域网直连 ↗', device.workbenchUrl));
        actions.append(revokeButton);
        card.append(heading, details, actions);
        if (!device.online) card.append(element('p', 'offline-note', '设备离线，保留上次登记信息。地址可能暂时无法访问。'));
        return card;
    };
    const renderProject = project => {
        const card = element('article', 'project-card');
        card.append(element('h3', '', project.title || project.id || '未命名项目'));
        const locations = Array.isArray(project.locations) ? project.locations : [];
        card.append(element('code', 'project-id', project.id || `旧项目 · ${locations[0]?.deviceName || locations[0]?.deviceId || '未知设备'} / ${locations[0]?.slug || project.key}`));
        const list = element('ul', 'locations');
        for (const location of locations) {
            const row = element('li', 'location');
            const info = element('div', 'location-info');
            info.append(element('span', '', location.deviceName || location.deviceId), presence(location.online));
            const detail = [`最近上报 ${formatTimestamp(location.lastSeen)}`];
            if (location.status) detail.push(`项目状态 ${location.status}`);
            if (location.updatedAt) detail.push(`项目更新 ${formatTimestamp(location.updatedAt)}`);
            if (!location.online) detail.push('离线，地址可能暂时无法访问');
            info.append(element('span', 'location-meta', detail.join(' · ')));
            row.append(info, link('打开项目 ↗', location.url));
            list.append(row);
        }
        card.append(list);
        return card;
    };
    const loadWorkbenchRoutes = async () => {
        if (!gatewaySessionUrl) return {};
        const response = await fetchImpl(new URL('./device-workbenches', gatewaySessionUrl), {
            credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
        });
        if (response.status === 404) return {}; // 兼容尚未升级的统一网关。
        if (!response.ok) {
            const error = new Error('无法读取设备代理入口');
            error.status = response.status;
            throw error;
        }
        return (await response.json()).data?.devices || {};
    };
    const refresh = ({ restoring = false } = {}) => {
        const currentEpoch = epoch;
        if (pendingRefresh?.epoch === currentEpoch) return pendingRefresh.promise;
        stopPolling();
        ui['refresh-button'].disabled = true;
        const promise = (async () => {
            try {
                const [deviceData, projectData, routes] = await Promise.all([request('devices'), request('projects'), loadWorkbenchRoutes()]);
                if (currentEpoch !== epoch) return;
                workbenchRoutes = routes;
                authenticated = true;
                ui['login-panel'].hidden = true;
                ui.dashboard.hidden = false;
                ui['session-actions'].hidden = false;
                ui['gateway-id'].textContent = deviceData.gatewayId || projectData.gatewayId || '';
                const devices = deviceData.devices || [];
                const projects = projectData.projects || [];
                ui['device-count'].textContent = String(devices.length);
                ui['online-count'].textContent = String(devices.filter(device => device.online).length);
                ui['project-count'].textContent = String(projects.length);
                ui['devices-list'].replaceChildren(...(devices.length ? devices.map(renderDevice) : [element('p', 'empty', '还没有登记设备。生成配对码后，在设备上运行 device:join。')]));
                ui['projects-list'].replaceChildren(...(projects.length ? projects.map(renderProject) : [element('p', 'empty', '还没有分享的项目。在已登记设备上运行 device:share --enabled true 开启项目索引。')]));
                status(`已更新 · ${formatTimestamp(now())}`);
            } catch (error) {
                if (currentEpoch !== epoch) return;
                if (restoring && error.status === 401) showLogin();
                else handleError(error, '刷新失败');
            } finally {
                if (currentEpoch === epoch) {
                    ui['refresh-button'].disabled = false;
                    if (authenticated) pollTimer = setTimeoutImpl(() => refresh(), REFRESH_INTERVAL);
                }
                if (pendingRefresh?.epoch === currentEpoch) pendingRefresh = null;
            }
        })();
        pendingRefresh = { epoch: currentEpoch, promise };
        return promise;
    };
    const login = async event => {
        event.preventDefault();
        const token = ui['admin-token'].value.trim();
        if (!token) { status('请输入管理员令牌。', true); return; }
        epoch += 1;
        const currentEpoch = epoch;
        stopPolling();
        ui['login-button'].disabled = true;
        ui['admin-token'].value = '';
        status('正在登录…');
        try {
            if (gatewaySessionUrl) {
                const response = await fetchImpl(gatewaySessionUrl, { method: 'POST', credentials: 'same-origin', headers: { Authorization: `Bearer ${token}`, 'X-Gateway-App-Request': '1' } });
                if (!response.ok) throw new Error('统一网关认证失败');
            } else await request('session', { method: 'POST', body: { token } });
            if (currentEpoch !== epoch) return;
            authenticated = true;
            ui['login-panel'].hidden = true;
            ui.dashboard.hidden = false;
            ui['session-actions'].hidden = false;
            await refresh();
        } catch (error) {
            if (currentEpoch === epoch) showLogin(`登录失败：${error.message}`, true);
        } finally {
            if (currentEpoch === epoch) ui['login-button'].disabled = false;
        }
    };
    const logout = async () => {
        showLogin('正在退出登录…');
        const currentEpoch = epoch;
        ui['login-button'].disabled = true;
        try {
            if (gatewaySessionUrl) {
                const response = await fetchImpl(gatewaySessionUrl, { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Gateway-App-Request': '1' } });
                if (!response.ok) throw new Error('统一网关退出失败');
            } else await request('session', { method: 'DELETE' });
            if (currentEpoch === epoch) status('已退出登录。');
        } catch (error) {
            if (currentEpoch === epoch) {
                ui['logout-retry-button'].hidden = false;
                status(`页面数据已清除，但服务器退出登录失败，请重试：${error.message}`, true);
            }
        } finally {
            if (currentEpoch === epoch) ui['login-button'].disabled = false;
        }
    };
    const createPairing = async () => {
        if (!authenticated) return;
        const currentEpoch = epoch;
        ui['pairing-button'].disabled = true;
        try {
            const result = await request('pairings', { method: 'POST', body: {} });
            if (currentEpoch !== epoch) return;
            clearPairing();
            pairing = result;
            ui['pairing-code'].value = result.code;
            ui['pairing-expiry'].textContent = `有效期至 ${formatTimestamp(result.expiresAt)}`;
            ui['pairing-result'].hidden = false;
            const remaining = new Date(result.expiresAt).getTime() - now();
            if (!Number.isFinite(remaining) || remaining <= 0) {
                clearPairing();
                status('配对码已过期，请重新生成。', true);
                return;
            }
            expiryTimer = setTimeoutImpl(() => {
                clearPairing();
                status('配对码已过期，需要连接设备时请重新生成。');
            }, remaining);
            status('已生成一次性配对码。');
        } catch (error) {
            if (currentEpoch === epoch) handleError(error, '生成配对码失败');
        } finally {
            if (currentEpoch === epoch) ui['pairing-button'].disabled = false;
        }
    };
    const copyPairing = async () => {
        if (!pairing) return;
        if (new Date(pairing.expiresAt).getTime() <= now()) {
            clearPairing();
            status('配对码已过期，请重新生成。', true);
            return;
        }
        const currentEpoch = epoch;
        try {
            if (!clipboard?.writeText) throw new Error('剪贴板不可用');
            await clipboard.writeText(pairing.code);
            if (currentEpoch === epoch) status('配对码已复制。');
        } catch {
            if (currentEpoch !== epoch) return;
            ui['pairing-code'].focus();
            ui['pairing-code'].select();
            status('浏览器未允许复制，已选中配对码，请手动复制。');
        }
    };
    const revokeDevice = async (device, button) => {
        if (!authenticated) return;
        const name = device.name || device.deviceId;
        if (!confirmImpl(`撤销设备“${name}”的网关登记？\n地址：${device.workbenchUrl || '未设置'}\n设备 ID：${device.deviceId}\n\n该设备的登记凭据将失效，设备及项目索引将从网关移除。远端项目文件不会被删除。重新连接需要新的配对码。`)) return;
        const currentEpoch = epoch;
        button.disabled = true;
        try {
            await request(`devices/${encodeURIComponent(device.deviceId)}`, { method: 'DELETE' });
            if (currentEpoch !== epoch) return;
            if (pendingRefresh?.epoch === currentEpoch) await pendingRefresh.promise;
            if (currentEpoch !== epoch) return;
            await refresh();
            if (currentEpoch === epoch) status(`已撤销设备“${name}”的登记，远端项目文件保持不变。`);
        } catch (error) {
            if (currentEpoch === epoch) handleError(error, '撤销登记失败');
        } finally { button.disabled = false; }
    };

    ui['login-form'].addEventListener('submit', login);
    ui['refresh-button'].addEventListener('click', () => refresh());
    ui['logout-button'].addEventListener('click', logout);
    ui['logout-retry-button'].addEventListener('click', logout);
    ui['pairing-button'].addEventListener('click', createPairing);
    ui['copy-pairing-button'].addEventListener('click', copyPairing);
    return {
        start: () => refresh({ restoring: true }),
        refresh,
        destroy: () => { epoch += 1; authenticated = false; stopPolling(); clearPairing(); },
    };
}

async function startBrowserApp() {
    const url = new URL('./api/v1/gateway-session', import.meta.url);
    let gatewaySessionUrl = null;
    try {
        const response = await fetch(url, { credentials: 'same-origin' });
        if (response.ok && (await response.json()).data?.mode === 'gateway') {
            gatewaySessionUrl = url;
            document.querySelector('label[for="admin-token"]').textContent = 'local-llm-deploy 访问令牌';
            document.querySelector('#login-panel > p').textContent = '使用统一网关认证进入管理页面。';
            await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'X-Gateway-App-Request': '1', 'X-Local-Console': '1' } });
        }
    } catch { /* 普通独立部署继续使用本地认证。 */ }
    createGatewayApp({ gatewaySessionUrl }).start();
}
if (typeof document !== 'undefined') void startBrowserApp();
