# 本地依赖包

当前依赖 `js-agent-runtime-0.3.2-local.2.tgz` 基于 npm `js-agent-runtime@0.3.2`。它保留 `claude-config` 的系统入口兼容修复，并修复 MCP 桥握手的实现版本标识：`clientInfo.version` 与 `serverInfo.version` 均引用 `dist/plan.js` 中的 `RUNTIME_VERSION`，不影响独立协商的 `protocolVersion`。版本检查使用启动时的 HOME 定位 Claude 安装，并通过临时 `CLAUDE_CONFIG_DIR` 隔离配置。

重新打包时，从 npm 下载基准版本，解包后在包根目录依次应用 `patch -p1 < js-agent-runtime-metadata.patch` 和 `patch -p1 < js-agent-runtime-mcp-version.patch`，同步修改包版本与 `dist/plan.js`、`dist/plan.d.ts` 中的运行时版本，再将 `package/` 打成归档并更新锁文件。历史归档保留用于复核。

打包后运行 `npm ci`、`npm run test:prepare`、`node --test test/agent-runtime-package.test.js test/agent-system-entry.test.js` 和完整 `npm test`。包回归测试校验归档完整性、安装与打包版本，并分别启动安装目录和临时解包目录中的 MCP 桥，以本地 HTTP 服务验证双向版本标识、协议协商和工具列表。
