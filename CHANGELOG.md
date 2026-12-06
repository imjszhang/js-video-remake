# 更新记录

本文件记录每次发布的主要变化。版本号与 `package.json`、`package-lock.json` 保持一致，发布规则见[版本管理](docs/versioning.md)。

## 未发布

## 0.4.2 — 2026-12-06

本项目仍处于 `0.x` 测试阶段，本次作为测试版本（Pre-release）发布，接口、模板格式和配置尚不承诺稳定兼容。

### 主要变化

- **ComfyUI Hub 统一 CLI 封装**：
  - 新增 `hub:info`、`hub:templates`、`hub:template`、`hub:nodes`、`hub:assets`、`hub:workflow`、`hub:upload`、`hub:download`、`hub:run`、`hub:job`、`hub:outputs` 命令，基于项目既有 `createHubClient`、设备令牌校验与 `media.video` 代理机制执行，使所有执行器（`codex`、`claude-code`、`deepseek-harness`、`antigravity`）与终端会话都能通过统一命令行完成模板查询、槽位修改、文件传输、提交、轮询与 SHA-256 校验下载。
  - 在 `hub:templates`、`hub:template --fetch` 与 `hub:run` 中内建代码级门禁：默认排除 API 模板、强制拦截 `api_minimax_h3_*` 与 H3 Max 模板并禁止为 H3 传入 `confirm_spend`，保留 `request_id` 幂等重用并在返回 `uncertain` 时带回 `task_id` / `request_id` 终止盲目重提。
- **弃用并移除 `mcp.projectHub` 注入链路**：
  - 移除 `agent:run` / `agent:plan` / `agent:doctor` 的项目 MCP Hub 注入与反向转发链路（移除 `src/agent-hub.js`、`src/hub-relay.js` 及旧测试），不再为 Codex 放宽工作区 `.trust_level` 信任级别；将启动包装重命名为 `src/codex-proxy-wrapper.mjs`（仅保留 Codex 订阅出图所需的 `shell_environment_policy` HTTP 代理透传）。
  - 更新 `agent:plan` 提示、`remake-media` 技能及 `docs/agent-runtime.md`、`docs/media-providers.md`、`README.md`、`agent-runtime.example.json`。

### 迁移与限制

- 更新后运行 `npm ci` 按锁文件安装依赖；保持 `private: true`，不发布到 npm。
- 既有本机 `agent-runtime.json` 中遗留的 `mcp.projectHub` 字段仍保留格式校验并给出弃用警告，但不再注入项目 MCP；确认无需保留后可从本机配置中移除 `mcp` 字段。
- 手动桌面端 MCP 注册脚本 `scripts/configure-mcp-hub.mjs` 与独立文件传输脚本 `scripts/mcp-hub-files.js` 继续保留兼容；Hub 与 Agent 回归测试均使用模拟实现，未在发布前执行全量真实远端或模型调用验证。

### 验证

- 完整 `npm test`（含原生预览与分阶段渲染）：888 项，888 通过、0 失败、0 跳过。
- `npm run agent:harness:check` 与 `git diff --check` 通过。

## 0.4.1 — 2026-12-06

本项目仍处于 `0.x` 测试阶段，本次作为测试版本（Pre-release）发布，接口、模板格式和配置尚不承诺稳定兼容。

### 主要变化

- **Agent 执行器与运行库升级**：
  - 正式接入 `antigravity` 执行器（系统安装的 `agy` CLI，支持 `agy-login` 与 `gemini-api-key` 认证）：补齐 `gemini-api-key` 凭据读取与脱敏、`100,000` 字节提示词上限检查、`.gemini` 输入隔离、`stream-json` 增量文本与工具事件日志解析、工作台展示名，以及目标级 `"mcp": { "projectHub": false }` 显式覆盖以兼容顶层启用 `comfy-hub` 的配置。
  - 将 Agent 运行库升级到基于 npm `0.3.2` 的仓内打包 `0.3.2-local.2`（保留 Claude 系统启动入口兼容补丁，并统一 Claude/DSH MCP 桥双向握手的版本标识；协议版本继续独立协商）。
  - 项目托管的 Claude Code 升级到 `2.1.335`，DeepSeek Harness `0.2.2-rc.5` 保持项目精确锁定用于隔离复刻；普通运行可显式使用全局 DSH，并为隔离模式误用外部 DSH 提供配置修正提示。
- **独立设备登记网关**：
  - 新增可独立部署的设备登记网关（`gateway:*` / `device:*` 命令与 `npm run gateway`）：支持一次性配对码、设备在线状态、可选项目摘要索引、工作台与项目直达链接、管理页及撤销登记，以及免登录只读状态页 `/status`。
  - 推荐由 `local-llm-deploy` 原生承载设备网关，与统一入口在同一进程运行；支持显式迁移旧设备身份、凭据、配对和心跳，制作工作台保持独立，原生登记通过管理页面或 API 操作，旧网关 CLI 继续管理独立登记库（含迁移、验证与保留新增状态的回退说明）。
  - 网关支持读取本机已有认证文件，管理页支持复用统一网关应用会话与下游文件凭据认证；设备卡片支持统一网关提供的工作台代理入口（无映射时明确提示），登记/心跳/退出请求统一复用顶层 SOCKS5 代理配置并保留回环直连。
- **跨设备项目编号与台账并发锁**：
  - 新制作统一使用完整 `p-<UUID>` 永久编号（覆盖参考建项、Agent 开项与 `.video` 导入），支持中文名称并在项目页可复制完整编号，目录保存 `PROJECT.json`；旧项目继续按原 slug 使用。
  - 台账更新统一使用跨进程锁和原子保存，避免并发建项与其他操作互相覆盖。
- **模板校验与测试体系**：
  - 修复 `video:unpack` 与网页「导入模板」校验：导入零依赖 `film@1` `.video` 模板时不再强制要求 `package-lock.json`，同时仍校验不含 HyperFrames 依赖并具备合法 `render` 脚本。
  - `npm test` 强制纳入两项原生渲染测试；新增 `test:prepare` 准备固定本地依赖与 `test:quick` 快速回归，测试期间不访问外网并默认清理分阶段临时产物。

### 迁移与限制

- 更新后运行 `npm ci`，按锁文件安装依赖；保持 `private: true`，不发布到 npm。
- 已有制作、旧 slug 项目、冻结代码视频包与历史模板无需迁移；网关登记库、设备凭据、台账临时文件与锁文件均保留在本机不提交，网关离线不影响本机使用，也不同步制作文件或配置。
- `antigravity` 使用系统安装的 `agy`（不纳入 `managed` 托管），单次提示词上限 100,000 字节，打印模式保留 `~/.gemini` 作用域；Agent 与外部服务回归测试均使用模拟实现，未在发布前执行全量真实远端或模型调用验证。

### 验证

- 完整 `npm test`（含原生预览与分阶段渲染）：904 项，904 通过、0 失败、0 跳过。
- `npm run agent:harness:check` 与 `git diff --check` 通过。

## 0.4.0 — 2026-12-02

本项目仍处于 `0.x` 测试阶段，本次作为测试版本（Pre-release）发布，接口、模板格式和配置尚不承诺稳定兼容。

### 主要变化

- **参考配乐分析与纯代码配乐全链路**：
  - 新增 `reference:listen <参考ID>`，只读分析原片 BPM、节拍与小节重拍、分频鼓点、调性与和弦级数、段落能量与 Drop 卡点，输出 `listen/{audio.json,summary.md,qa.svg}`（默认零依赖 Node+FFmpeg DSP，支持可选 `python` Demucs+librosa 后端，`agent:run` 自动载入 `listen/summary.md`）。
  - 新增 `soundtrack:design <slug>` 与 `soundtrack:render <slug>`，基于分析蓝图确定性生成原创 `soundtrack.json` 并同步 `film.json` 节拍表；内置 48 kHz 立体声多轨 DSP 合成器（可选 MIDI+FluidSynth 渲染）并经 FFmpeg 完成 `-14 LUFS` 母带及 `--voice` 侧链闪避混音。
  - `film` 运行时升级至 `0.4.0`，新增 `loadSoundtrack()`/`audioAt()` 音画同源采样与自动封装 `assets/soundtrack.wav`；`video:template` 收成的 film 模板在同时填写口播和音乐时升级为中频让位 EQ + `sidechaincompress` 自动闪避混音。
  - 网页工作台同步新增参考视频页配乐分析弹窗（内嵌 `qa.svg`）及项目页「配乐工坊」工作区（可视化调参、随机换种子合成、试听与实时段落脉冲跟踪）。
- **分镜看板与双通道素材队列**：
  - 项目页新增「分镜看板」工作区，当制作包含 `shots.json` 时自动聚合 `pipeline-state.json`、`assets/ledger.json` 与参考抽帧，支持三联对比卡片、锚点冻结、单镜提示词编辑、批量审阅以及多路并发出图与单卡 GPU 串行出片（断点接管与 `uncertain` 停机保护）。
  - `media:land` 增加跨进程文件锁与随机原子临时文件名；`src/media/mcp-hub.js` 新增可复用的 `createHubClient`。
- **film 视频引擎与模板体系**：
  - 新增独立 `film` 视频引擎（`video:new --engine film`），脱离 HyperFrames 通过本机 Chrome 与 FFmpeg 渲染，并支持通过 `video:template` 收成模板及打包。
  - 制作工作台 Agent 监视窗口支持选择新建包引擎，分开选择执行器、Provider 与模型。
- **参考管理、下载与 Agent 流程改进**：
  - 支持直链下载自动提取文件名标题、未知分辨率 MP4 直链保留原始画质、无封面原片自动提取第一帧缓存、参考归档/标签与移除确认。
  - 完善 `agent:run --reference --as` 先建项绑定、`--continue` 断点续接、分任务代理与 Hub 文件传输走项目代理。

### 迁移与限制

- 更新后运行 `npm ci`，按锁文件安装依赖；保持 `private: true`，不发布到 npm。
- 已有制作、冻结代码视频包与历史模板无需批量迁移；`film` 运行时升级至 `0.4.0`，托管渲染会校验工程内 `runtime/` 与本机一致。
- 新克隆不含本地制作、原片、配置或密钥；外部生成服务、Python Demucs 及 FluidSynth 路径在回归测试中使用模拟实现，未在发布前执行全量真实远端或外置音频工具覆盖测试。

### 验证

- 完整 `npm test`：818 项，816 通过、0 失败、2 跳过。
- `git diff --check` 通过。

## 0.3.1 — 2026-11-15

安全修复补丁，作为正式 GitHub Release 发布。

### 修复

- 将 HyperFrames 的间接依赖 `hono` 从 4.13.13 更新至 4.13.18，`@hono/node-server` 从 2.1.5 更新至 2.1.8，修复 0.3.0 发布时审计报告中的两项依赖安全问题。
- 仅更新上述两个依赖的锁定版本，HyperFrames 及 Agent 执行器版本保持不变。
- 上游修复说明：[Hono](https://github.com/honojs/hono/releases/tag/v4.13.16)、[Node server](https://github.com/honojs/node-server/releases/tag/v2.1.6)。

### 迁移与限制

- 更新后运行 `npm ci`，按锁文件安装修复版本；已有制作和模板无需迁移。
- 本次修复根项目的依赖，不改写既有独立视频包的锁文件；历史包需单独核查其依赖。
- 项目仍处于 0.x 阶段，接口、模板格式和配置尚不承诺稳定兼容；外部服务测试使用模拟实现。

### 验证

- `npm ci` 安装成功；`npm audit`：0 项漏洞。
- 完整 `npm test`：759 项，757 通过、0 失败、2 跳过；`git diff --check` 通过。
- 未执行真实素材生成或远端服务端到端验证。

## 0.3.0 — 2026-11-15

本次作为正式 GitHub Release 发布，汇总 0.2.0 之后的更新。项目仍处于 0.x 阶段，接口、模板格式和配置尚不承诺稳定兼容。

### 主要变化

- Claude Code 同样支持模型发现，通过初始化协议读取当前连接模型及别名对应版本，接入工作台下拉列表；不发起生成请求。

- 工作台支持从所选系统 Codex 查询当前 ChatGPT 账号模型目录，自动填充模型下拉列表并支持刷新，保留自定义输入；模型发现不调用生成，失败不清空已有选项。

- 工作台 Agent 模型改为明确的下拉选择，随 Provider 更新候选列表，保留自定义模型输入，并阻止空模型提交；选择仅作用于本次任务。

- 修复系统 Claude 包装入口依赖 HOME 时无法通过运行器版本检查的问题。运行库更新为 0.2.3-mcp.2，claude-config 保留安装 HOME，并继续隔离版本检查配置；系统入口可动态跟随安装更新，无需固定 Cursor 版本路径。

- Agent 执行器支持项目托管：精确锁定 Claude Code 2.1.321、Codex CLI 0.169.0 和 DeepSeek Harness 0.2.1-rc.2，统一通过 npm ci 安装；新增版本检查命令和升级流程。示例默认使用 managed，仍支持显式选择系统安装。托管配置发现缺失或版本不符时拒绝继续。

### 修复

- `qwen-tts` 单句合成遇到 HTTP 502、503 或 504 时，同一句最多再请求四次，间隔 3、8、15、30 秒。其他错误仍立即失败。按模板字幕念稿时，已经合成成功的句子会留在该视频包的 `.work/speech-cache/`，中途失败后重跑会接着用，不重复请求。

### 新增

- 复刻工程可以收成模板。项目页有「把复刻工程收成模板」，命令是 `remake video:template <slug> [--video 包名 --title 名称]`。原包保留；新模板沿用当时的画面和时间轴，可替换口播和音乐，再预览、合成或导出 `.video`。填写口播或音乐的任何一项会替换原来的整条声音。人物、字幕和画面文字不会自动抽成输入，要改画面仍用「改造模板」。

- 已登记原片可以用 `reference:look <参考ID>` 只读抽时间戳帧，写到该参考的 `look/`。可指定时间范围和必须抽到的时间点；已有字幕会按时间附在帧上。命令不复制原片、不改台账、不转写，也不上传原片。理解笔记仍由阅读这些帧的 Agent 写入 `ANALYSIS.md` 和 `TIMELINE.md`。

- 模板网页口播支持按当前语音 provider 上传参考音频并逐句克隆，兼容命令行已保存音色；参考音频可自动转换，生成支持取消。旧口播文件失效时仍可打开生成入口，上传参考音频失败时显示具体错误。

- 可以保存自己的音色样本，再按字幕用这个音色念稿。`remake voice:save --from 参考.wav --text "录音里的原话"` 把 16-bit PCM WAV 和原话记到本机 `voices/`，`voice:list` 只读查看。`media:speech` 在 provider 为 `qwen-tts` 且没有另传参考音频时使用默认音色。`remake template:voice <slug> --video <包名>` 按模板字幕逐句合成，对齐时间窗后写入该模板的口播。网页里的「根据字幕生成口播」仍使用 macOS 系统音色。样本和 `voices.json` 只留在本机。
- 素材任务新增语音合成。默认 provider 是 `macos-say`，使用 macOS 系统音色；可选 `qwen-tts`，用参考 WAV 和对应台词克隆声音并返回 WAV。命令是 `remake media:speech`。
- 项目可以配置 SOCKS5 代理：`video-remake.json` 的 `proxy` 或环境变量 `VIDEO_REMAKE_PROXY`。配置后，程序自己发出的非本机 HTTP(S) 请求经该代理连接，`localhost` 和 `127.0.0.1` 仍直连。MLX 健康检查在配置了密钥文件时会带上 `Authorization`。
- 模板工作台可以导出提词稿：按当前字幕和个人信息生成只含念稿内容的纯文本、SRT、结构化 JSON 或大字提词卡，供外部提词器、平板或打印使用。已合成版本同样可以导出，不会写入或修改模板包。
- 新增命令 `remake template:script <slug> --video <包名> [--lang zh|en --format txt|srt|json|cards --out FILE]`，不加 `--out` 时直接输出到标准输出，便于管道或重定向。
- 新增网页接口 `GET /prompt`（`?language=zh|en&format=txt|srt|json|cards`），返回带下载文件名的内容。
- 身份占位符未填写或仍是模板默认值时拒绝导出并指出具体句号；句间空白超过 2 秒会写成停顿标记。
- `comfy-mcp` 探活可以携带网关密钥。配置 `media.video.apiKeyFile` 或 `COMFYUI_API_KEY_FILE` 后，请求 `system_stats` 会带上 `Authorization`；未配置时仍直接访问。
- `comfy-mcp` 新增 MCP Hub 连接配置 `hubUrl` / `hubTokenFile`，使用项目独立设备令牌。`media:doctor --task video` 通过 MCP 初始化、工具目录和 `server_info` 检查服务权限与远端在线状态；Hub 配置出错不回退直连，原有 `url` / `apiKeyFile` 保留兼容。
- Agent 的 ComfyUI 指南补充 Hub 素材上传、`workflow_id` / `task_id` 与 `request_id` 异步任务流程；Hub 输出须下载到客户端后再统一落地。保持 Agent 直接调用 MCP，不新增程序生成入口。
- 新增 `scripts/configure-mcp-hub.mjs`，为直接打开项目的 Codex、Claude Code、Cursor 生成本机私有的 `comfy-hub` 连接；新增 `scripts/mcp-hub-files.js`，用项目令牌上传参考素材、下载 Hub 输出并可核对 SHA-256。
- `agent:run` 可通过 `agent-runtime.json` 的 `mcp.projectHub: true` 显式载入当前项目的 `comfy-hub`，支持 Codex、Claude Code、DeepSeek Harness。默认仍关闭 MCP，不读取客户端连接文件或全局服务；只读目标限制为 9 个查询工具，其余任务权限最多 17 个工具，均受设备令牌权限限制。
- `agent:plan` 的 Hub 描述不含令牌，不读取密钥或写入 MCP 文件；`doctor` / `run` 检查既有令牌与远端服务，执行凭据由环境传入并双层脱敏，临时 MCP 配置退出清理。运行库锁定仓内的 `js-agent-runtime@0.2.3-mcp.2` 本地包，支持 `npm ci` 复现安装。
- 修复模板任务已显示完成或取消、下一次编辑仍被判定忙碌的竞态：任务终态持久化完成后再同步公布结果并解锁。

### 迁移

- 更新后运行 `npm ci`，安装锁定的 Agent 执行器及运行库；可用 `npm run agent:harness:check` 核对执行器版本。
- 现有显式指定系统执行器的配置继续有效；示例配置默认使用 `managed`。模型选择只影响本次任务，不改已有默认配置。
- 已有制作与模板无需批量迁移。复刻工程收成模板会创建新包，保留原包。

### 已知限制

- 新克隆不含本地制作、原片、音色、配置或密钥；远端服务、账号和模型可用性需要另行配置。
- 收成模板只自动开放口播和音乐输入，沿用固定画面与时间轴；替换其中任何一项会替换原来的整条声音。
- 工作台服务重启后，未完成的生成任务不保证自动续跑；技术检查通过不代表视觉还原达标。
- 回归测试中的外部服务使用模拟实现，不代表已完成真实素材生成或远端服务验证。
- `npm audit` 报告依赖树中的 `hono`、`@hono/node-server` 两项中等严重度问题；本次保留锁定依赖，未作未经验证的自动升级。

### 验证

- 完整 `npm test`：759 项，757 通过、0 失败、2 跳过。
- `git diff --check` 通过；`npm ci` 安装成功，三个托管 Agent 执行器的实际版本与锁定版本一致。
- 未执行真实素材生成或远端服务端到端验证。

## 0.2.0 — 2026-11-13

制作工作台分成库首页和项目页，并可以归档项目。仍是测试版，不承诺稳定接口或格式兼容。

### 主要变化

- 制作库首页显示统计、按最近改动排序的制作卡片，以及「从参考视频开始」「导入 .video 模板」两个起点。点面包屑或侧栏「＋」回到首页，地址栏记为 `#home=1`。
- 打开项目后只保留该项目：模板工作台与成片放映。归档和恢复在标题右侧的「⋯」菜单里。侧栏用「进行中 / 已归档」和「可播放」筛选，切换筛选不会关掉当前项目。
- 归档只在台账写入标记，素材、模板和成片都保留。台账不是当前格式时返回 409，并提示运行 `remake doctor`。
- 工作台页面拆成网络层、页面状态、制作库规则和设计层。静态资源必须登记后才能被页面引用，避免漏登记导致 404。
- 发布流程写入仓库说明：版本号、更新记录、完整测试和差异检查对齐后才提交、推送和发布。

### 迁移

- 已有项目没有 `archived` 字段时仍出现在「进行中」，不需要改配置或迁移文件。
- 台账 `version` 不是 1 时，项目列表仍可读取，但无法保存归档状态。先按 `remake doctor` 的提示处理台账。

### 已知限制

- 新克隆是空工作区，不包含本地制作、参考视频或私有素材。
- 渲染、下载、Agent 和素材生成需要各自的工具或服务；部分素材适配器仅经过模拟测试。
- 模板素材填写沿用固定时间轴；技术检查通过不代表视觉还原达标。
- 工作台服务重启后，未完成的生成任务不保证自动续跑。
- 地址栏没有指定项目时，首次打开仍进入当前范围内第一个可播放项目。制作库首页通过面包屑、侧栏「＋」或 `#home=1` 进入。

## 0.1.0 — 2026-11-10

首个测试版本，建立当前功能的发布基线；GitHub 标记为预发布（Pre-release），尚不承诺稳定接口或格式兼容。

### 主要功能

- 本地参考视频管理：文件、清单、文件夹扫描与链接下载。
- 网页模板工作台：导入 `.video`、填写素材、编辑中英字幕、生成静态预览与合成视频。
- 通过已配置的 Agent 改造模板，保留模板身份、版本与来源关系。
- macOS 系统语音口播，按字幕时间窗生成声音。
- 独立代码视频包、草稿登记与冻结、同步播放对比、对比片导出和正式交付。
- 图片、视频和转写的可配置素材工具，以及方法配方与 AI 复刻实验。

### 已知限制

- 新克隆是空工作区，不包含本地制作、参考视频或私有素材。
- 渲染、下载、Agent 和素材生成需要各自的工具或服务；部分素材适配器仅经过模拟测试。
- 模板素材填写沿用固定时间轴；技术检查通过不代表视觉还原达标。
- 工作台服务重启后，未完成的生成任务不保证自动续跑。
