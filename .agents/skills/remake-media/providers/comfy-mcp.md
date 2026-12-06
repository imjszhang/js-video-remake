# 出片 provider：comfy-mcp

`media.video.provider` 为 `comfy-mcp`（本项目默认）时使用。`execution` 为 `agent`，Agent 直接调已注册的 MCP 工具，支持 MCP Hub 和原有 Comfy MCP 直连两种方式。生成结果取得本地文件后，落到制作目录的 assets。

先运行 `node cli/remake.js media:doctor --task video --json`，按当前配置选择分支：

- **Hub。** `media.video.hubUrl` / `hubTokenFile`，或环境变量 `COMFY_MCP_HUB_URL` / `COMFY_MCP_HUB_TOKEN_FILE`，必须成对配置。地址是完整服务端点，例如 `http://hub-host:8899/mcp/comfyui`。令牌使用项目独立设备令牌，写入本机忽略的 `.secrets/comfy-hub.token`，权限为 `0600`，不使用管理员密钥。doctor 会初始化 MCP、检查工具目录并调用 `server_info`，核对生成所需工具和远端在线状态。失败不回退直连，不代表模板或模型已就绪。
- **直连兼容。** 没有 Hub 字段时，doctor 只检查 `COMFYUI_URL` / `media.video.url` 指向的 ComfyUI，不检查 MCP 是否注册。网关要求密钥时，配置 `media.video.apiKeyFile` 或 `COMFYUI_API_KEY_FILE`，探活会带上 `Authorization`。直连 Comfy MCP 只转发主机和端口，拒绝带路径的地址；实际出片以 MCP 自己的 `COMFYUI_URL` 为准，不要把 `/services/...` 或 Hub 的 `/mcp/...` 地址写进去。

适合：口播 Take、B-roll、镜头运动。
静帧走出图 provider。用户点名 Comfy 出图时用 `generate_image`，再 `media:land --kind image --provider comfy.generate_image`。

## 需求交接

先用 `media:prepare --task video --request <request.json> --json` 检查需求。通用输入是 `intent`、`images`、`audio`、`referenceVideo`、`duration`、`aspectRatio` 和 `require`，完整格式见 [素材 provider 文档](../../../../docs/media-providers.md)。当前适配器不接受非空 `options`。把输出的参考文件和意图映射到下面的模板输入；不要把模板名写成通用能力。

声明能力为 `text-to-video`、`image-to-video`、`audio-driven-video`、`pose-reference-video`、`multi-reference-video`。这表示适配器可以按下述规则寻找合适的工作流，不保证每个模板支持全部能力或任意组合。需求检查不联网；提交前还要核对目标、模板、节点、模型、时长和画幅限制。声明了文生视频也不改变下文对 t2v 模板的使用限制。

## Agent 环境差异

- **统一 CLI 入口（推荐，所有客户端通用）。** 只要配置了 `media.video.hubUrl` / `hubTokenFile`，任何会话（包括 Antigravity、Codex、Claude Code、DeepSeek Harness、`agent:run` 以及终端会话）都可以直接运行 `node cli/remake.js hub:*` 命令操作 Comfy Hub，由程序读取 `0600` 设备令牌与出片代理，无需配置 `.mcp.json` / `.codex/config.toml` / `.cursor/mcp.json`。
- **agent:run。** 已弃用 `agent-runtime.json` 的 `mcp.projectHub` MCP 注入，不再向子进程写入 `comfy-hub` 连接或放宽 Codex 信任级别；所有 `agent:run` 目标统一通过 `node cli/remake.js hub:*` 访问 Hub（详情见 [Agent 执行](../../../../docs/agent-runtime.md#在-agent-任务中使用-comfy-hub)）。
- **MCP 工具直调（手动客户端兼容）。** 如果用户在手动打开的桌面或终端会话中自行挂载了 `comfy-hub` MCP（如通过 `node scripts/configure-mcp-hub.mjs` 生成私有 `.codex/config.toml`、`.mcp.json`、`.cursor/mcp.json`）或旧直连 stdio `comfy-mcp`，也可直接调用对应 MCP 工具；先检查 `tools/list`，按实际 schema 调用。当前环境既无 Hub CLI 配置又无 Comfy MCP 连接时说明缺失并停下。原有直连仍可本地 stdio 注册，例如 Claude Code：`claude mcp add comfy-mcp --scope local -e COMFYUI_URL=<…> -- <comfy-mcp 可执行文件>`。本机路径和地址不写进仓库。
- **需确认的操作。** `install_node`、`confirm_spend`（对应 `hub:run --confirm-spend`）等需要用户确认的操作，即使当前环境没有弹出确认，也先问用户。

## 路由

1. `server_info`。Hub 模式检查 `bridge` 与 `remote.online`，远端目标由 Hub 管理员配置；当前设备令牌也必须能访问所需生成工具。直连模式看 `comfy_target`，核对 MCP 自己的 `COMFYUI_URL` 与预期目标一致。
2. 直连的本机 `server.running` 为 false 不代表远端不可用。不要为了出视频去 `launch_comfyui`；Hub 首版不开放远端启停。
3. 按实际 GPU、节点与模型能力选择工作流。Hub 的 `generate_image` / `run_template` / `run_workflow` 提交到服务配置的 ComfyUI，不在客户端执行。
4. 图里有 Partner / `API` 节点：先取得用户同意，同意之前不要 `confirm_spend`。Hub 不提供 `auth_status`，凭据或额度问题由管理员处理；直连有该工具时，`signed_in` 或 `registration_env_key_present` 即可，不要催重登。
5. **MiniMax H3 只走非 API 模板。** 搜 `search_templates(query="MiniMax H3", type="video", exclude_api=True)`，再确认行上 `api` 为 false。允许的 `name`：`video_minimax_h3_*`，以及蒸馏线 `video_fastvideo_fasth3_*`。同名的 `api_minimax_h3_*`、H3 Max、H3 Max Turbo 一律不用，即使标题一样。不要为 H3 传 `confirm_spend`。

按任务选图，不要只认名字前缀：

| 情况 | 模板 |
| --- | --- |
| 口播带原片声道 | `video_minimax_h3_r2v`（参考图 + 音频） |
| 要跟原片口播的姿态 / 动作 | `video_minimax_h3_fun_controlnet_union`（吃姿态参考视频；标题是 Fun ControlNet Union，tags 只有 `ControlNet`，搜 MiniMax 时别漏） |
| 定妆 / 多角度锁身份 | `video_minimax_h3_multiframe_reference` |

不要用 `video_minimax_h3_i2v` 对原片口播（只吃图，会自己生声音）。t2v、continuation、FastH3 只有用户点名或 R2V / ControlNet 明显不合适时再用。

## Hub 出片

Hub 的文件位于服务端。客户端的 `workflow_path` 或 `out_dir` 不能交给 Hub，Hub 返回的素材 ID 也不是本地路径。

1. 将本机工作流、图片、音频和参考片上传到 Hub，取得返回的 `id`（素材 ID）。推荐直接用 `node cli/remake.js hub:upload <本地文件> --to-comfy` 一步上传到 Hub 并传入远端 ComfyUI input，拿到 Hub `asset.id` 与 Comfy 远端文件名；也可通过 `hub:template <模板名> --fetch` 直接提取当前设备专属 `workflow_id`。
2. 工作流用 `hub:workflow <workflow_id>` 校验，用 `--slots` / `--notes` 查看槽位和注释，必要时用 `--address 6.text --value "..."` 或 `--patch-file <slots.json>` 修改（支持 `--validate` 在修改后立即校验），每次修改返回新的 `workflow_id`，原素材保留。
3. 提交生成使用 `node cli/remake.js hub:run`：`--workflow-id <id>`（对应 `run_workflow`）、`--template <name> --params <params.json>`（对应 `run_template`）或 `--prompt <文本>`（对应 `generate_image`）。命令固定异步提交；省略 `--request-id` 时会自动生成并回显，重试同一提交时必须复用同一 `--request-id`。CLI 会自动拦截 `api_minimax_h3_*`、H3 Max、未经 `--allow-api` 授权的 `api_*` 模板，以及针对 H3 传入 `--confirm-spend`。
4. 保存返回的 `task_id`。使用 `node cli/remake.js hub:job <task_id>` 查询，或加 `--wait` 轮询直到完成/失败/超时。若提交或轮询返回 `uncertain`（工具退出码非 0 且错误码 `HUB_UNCERTAIN`），保留输出的 `task_id` 与 `request_id`，先核对远端队列，不更换 `request_id` 重提。
5. 用 `node cli/remake.js hub:outputs <task_id> --out ./result.mp4`（单文件）或 `--out-dir <目录>` 取回结果到本地，CLI 会自动按服务端返回的 `sha256` 校验文件内容且拒绝覆盖已有文件；也可单独用 `hub:download <asset-id> --out <本地文件> --sha256 <sha256>` 或兼容脚本 `node scripts/mcp-hub-files.js`。确认文件实际存在、格式正确，再落地。

常用 `hub:*` 命令示例（均读取项目 `media.video` 设置及代理，不打印或泄露令牌）：

```bash
node cli/remake.js hub:info
node cli/remake.js hub:templates --query "MiniMax H3" --type video
node cli/remake.js hub:template video_minimax_h3_r2v --fetch
node cli/remake.js hub:upload ./reference.png --to-comfy
node cli/remake.js hub:workflow <workflow_id> --slots
node cli/remake.js hub:workflow <workflow_id> --address 6.text --value "..." --validate
node cli/remake.js hub:run --workflow-id <workflow_id> --request-id shot-01
node cli/remake.js hub:job <task_id> --wait
node cli/remake.js hub:outputs <task_id> --out ./result.mp4
```

兼容脚本 `node scripts/mcp-hub-files.js upload / download` 继续可用，推荐始终提供 `sha256`，校验失败不会保存文件，已有目标文件不会覆盖。

## 直连出片（兼容）

未选择 Hub 时保留原来的 Comfy MCP 参数：`run_workflow(workflow_path=..., wait=false)` 或 `run_template(..., wait=false)`，用返回的 `prompt_id` 查询 `job`，再 `fetch_outputs(prompt_id=..., out_dir=...)`。这里的文件路径属于运行 Comfy MCP 的机器；如果它不在客户端，还需把结果下载到本机。不要把直连参数用到 Hub 工具上。

## 本地落地

两种连接取得本地文件后，都通过同一入口登记：

```bash
node cli/remake.js media:land <slug> --kind video \
  --from <fetched-mp4> \
  --intent "<description>" \
  --provider comfy.run_workflow
```

`provider`：工作流用 `comfy.run_workflow`，模板用 `comfy.run_template`，只取回文件时用 `comfy.fetch_outputs`。

`--from` 必须是客户端可读取的真实文件，不能填 Hub `asset_id`、`download_path` 或 MCP 那台机器上的路径。工具参数以当前连接的 schema 为准。

## 对齐

Comfy 片段没有词级时间。要对齐口播，落地后再走转写 provider（`remake media:transcribe`）。不要指望 `build` 直接吃 Comfy 任务。

复刻原片光线时，Pose Control 只传姿态关键点，不会保留原片照明。先把定妆图与同机位原片帧并排比较主光方向、鼻影、耳根和颈侧暗部，以及背景的明暗关系；明显不符时先修定妆，不用全局调色代替缺失的光型。视频落地后再抽查每个镜头的开头、中间和结尾，确认说话或转头时光位与阴影保持一致，再进入合成。

## 停

- 搜到 MiniMax H3 但 `api: true` 或 `name` 以 `api_` 开头：丢掉，另找 `video_minimax_h3_*` 或 `video_fastvideo_fasth3_*`。不要改走 LTX / Kling / Seedance 充数，除非用户点名换模型。
- 有原片人像动作要跟、却没用 ControlNet：先看 `video_minimax_h3_fun_controlnet_union`，不要因为 tags 没有 MiniMax 就丢掉。
- 目标或 Hub 服务无法与当前配置对应：先确认，不要当成本机；不会为了继续任务自动切回直连或换服务。
- 缺节点 / 缺模型：先 `validate_workflow`。Hub 首版不开放 `workflow_deps`、`install_node`、`restart_comfyui`，交由服务管理员处理；直连提供这些工具时，安装或重启仍须取得对应授权。远程依赖应安装在远程，不只在客户端下模型。
- 同一 Hub `task_id` 或直连 `prompt_id` 超时只继续查询；Hub 重试提交保留原 `request_id`，不要另起生成。
