import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { testEnvironment } from './test-environment.js';

const workspace = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
try {
    if (args.length > 1 || args.length === 1 && !['--quick', '--prepare'].includes(args[0])) {
        throw new Error('使用 npm test、npm run test:quick 或 npm run test:prepare；定向测试请直接运行 node --test。');
    }
    const quick = args[0] === '--quick';
    const env = quick ? { ...process.env, REPRO_NATIVE_PREVIEW_TEST: '0', REPRO_NATIVE_STAGED_TEST: '0' }
        : await testEnvironment({ workspace, prepare: args[0] === '--prepare' });
    if (args[0] === '--prepare') console.log('完整验证依赖已就绪。运行 npm test 执行全部回归与原生渲染测试。');
    else {
        console.log(quick ? '快速回归：跳过两项原生渲染测试；不能替代提交前的 npm test。' : '完整验证：已强制启用原生预览与分阶段渲染测试，使用本地固定依赖。');
        const files = (await fs.readdir(new URL('../test/', import.meta.url))).filter(name => name.endsWith('.test.js')).sort().map(name => `test/${name}`);
        const child = spawn(process.execPath, ['--test', ...files], { cwd: workspace, env, stdio: 'inherit' });
        process.exitCode = await new Promise((resolve, reject) => {
            child.once('error', reject);
            child.once('exit', (code) => resolve(code ?? 1));
        });
    }
} catch (error) {
    console.error(`验证未完成：${error.message}`);
    process.exitCode = 1;
}
