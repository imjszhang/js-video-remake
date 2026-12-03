# 本地依赖包

当前依赖 `js-agent-runtime-0.3.1-local.1.tgz` 基于 npm `js-agent-runtime@0.3.1`。它保留 `claude-config` 的系统入口兼容修复。版本检查使用启动时的 HOME 定位 Claude 安装，并通过临时 `CLAUDE_CONFIG_DIR` 隔离配置。

重新打包时，从 npm 下载基准版本，解包后在包根目录应用 `patch -p1 < js-agent-runtime-metadata.patch`，同步修改包版本与 `dist/plan.js`、`dist/plan.d.ts` 中的运行时版本，再将 `package/` 打成归档并更新锁文件。历史归档保留用于复核。
