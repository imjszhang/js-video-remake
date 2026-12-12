import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appError } from '../errors.js';

export const DEFAULT_LABEL = 'com.js-mesh.video-remake';
const WEB_ENTRY = fileURLToPath(new URL('../../cli/web.js', import.meta.url));

function xmlEscape(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;');
}

export function buildLaunchAgentPlist({
    label = DEFAULT_LABEL,
    nodePath = process.execPath,
    entryPath = WEB_ENTRY,
    root,
    host = '127.0.0.1',
    port = 8786,
    stdoutLog,
    stderrLog,
} = {}) {
    const resolvedRoot = path.resolve(root);
    const envPath = `${path.dirname(nodePath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
    const logDir = path.join(resolvedRoot, 'logs');
    const outPath = stdoutLog || path.join(logDir, 'video-remake.stdout.log');
    const errPath = stderrLog || path.join(logDir, 'video-remake.stderr.log');
    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        `  <key>Label</key><string>${xmlEscape(label)}</string>`,
        '  <key>ProgramArguments</key>',
        '  <array>',
        `    <string>${xmlEscape(nodePath)}</string>`,
        `    <string>${xmlEscape(entryPath)}</string>`,
        '  </array>',
        `  <key>WorkingDirectory</key><string>${xmlEscape(resolvedRoot)}</string>`,
        '  <key>EnvironmentVariables</key>',
        '  <dict>',
        `    <key>PATH</key><string>${xmlEscape(envPath)}</string>`,
        `    <key>REMAKE_HOST</key><string>${xmlEscape(host)}</string>`,
        `    <key>REMAKE_PORT</key><string>${xmlEscape(String(port))}</string>`,
        `    <key>REMAKE_ROOT</key><string>${xmlEscape(resolvedRoot)}</string>`,
        '  </dict>',
        '  <key>RunAtLoad</key><true/>',
        '  <key>KeepAlive</key><true/>',
        '  <key>ThrottleInterval</key><integer>10</integer>',
        `  <key>StandardOutPath</key><string>${xmlEscape(outPath)}</string>`,
        `  <key>StandardErrorPath</key><string>${xmlEscape(errPath)}</string>`,
        '</dict>',
        '</plist>',
        '',
    ].join('\n');
}

function plistPathFor(label) {
    if (!/^[A-Za-z0-9._-]+$/.test(label)) throw appError('INVALID_INPUT', 'LaunchAgent 标签格式无效。');
    return path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

function launchctlLoaded(target) {
    try {
        execFileSync('launchctl', ['print', target], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

export function manageDaemon(config, operation, { label = DEFAULT_LABEL, host = '127.0.0.1', port = 8786 } = {}) {
    if (process.platform !== 'darwin') {
        throw appError('UNSUPPORTED_PLATFORM', 'LaunchAgent 自动守护目前仅支持 macOS；其他平台可直接运行 npm start。');
    }
    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
        throw appError('INVALID_INPUT', '工作台端口必须是 1 到 65535 的整数。');
    }
    const uid = process.getuid();
    const target = `gui/${uid}/${label}`;
    const plistFile = plistPathFor(label);
    const logDir = path.join(config.workspace, 'logs');
    const stdoutLog = path.join(logDir, 'video-remake.stdout.log');
    const stderrLog = path.join(logDir, 'video-remake.stderr.log');

    if (operation === 'status') {
        return {
            label,
            plist: plistFile,
            installed: fs.existsSync(plistFile),
            loaded: launchctlLoaded(target),
            stdoutLog,
            stderrLog,
        };
    }
    if (operation === 'uninstall') {
        if (launchctlLoaded(target)) {
            try { execFileSync('launchctl', ['bootout', target], { stdio: 'ignore' }); } catch { /* already stopped */ }
        }
        if (fs.existsSync(plistFile)) fs.unlinkSync(plistFile);
        return { status: 'uninstalled', label, plist: plistFile };
    }
    if (operation === 'install') {
        fs.mkdirSync(path.dirname(plistFile), { recursive: true });
        fs.mkdirSync(logDir, { recursive: true });
        const content = buildLaunchAgentPlist({ label, root: config.workspace, host, port: portNumber, stdoutLog, stderrLog });
        const temp = `${plistFile}.tmp.${process.pid}`;
        fs.writeFileSync(temp, content, { mode: 0o600 });
        fs.renameSync(temp, plistFile);
        if (launchctlLoaded(target)) {
            try { execFileSync('launchctl', ['bootout', target], { stdio: 'ignore' }); } catch { /* reload */ }
        }
        execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistFile], { stdio: 'pipe' });
        return { status: 'installed', label, plist: plistFile, host, port: portNumber, stdoutLog, stderrLog };
    }
    throw appError('INVALID_INPUT', 'device:daemon 需要指定 install、uninstall 或 status。');
}
