# 独立设备网关

设备网关为多台 video-remake 工作台提供一个统一入口：查看已登记设备是否在线、打开工作台，并可选查看设备分享的项目索引。网关独立运行，不依赖某一台制作工作台的网页服务。

这一阶段不自动同步项目、素材或成片，独立部署不建立远程网络隧道。接入 local-llm-deploy 后，可由统一网关显式代理已登记设备的工作台；独立部署和“局域网直连”仍要求浏览器能连接设备登记地址。

在网关入口地址后加 `/status` 可免登录查看设备名称、在线状态和最近心跳（UTC），页面每 30 秒刷新。能访问该入口的人都能读取这三项信息。配对和撤销仍需管理员权限。

## 初始化与启动

在要运行网关的机器上，在仓库根目录执行：

```bash
node cli/remake.js gateway:init
npm run gateway
```

`gateway:init` 首次创建网关身份及管理员令牌，令牌只在初始化时显示一次，请保存好。默认监听 `127.0.0.1:8787`。打开命令输出的网关页面，输入管理员令牌登录。令牌只放在登录请求体里，登录状态使用 HttpOnly 会话 Cookie；页面不把令牌写入浏览器本地存储或 URL。

配置放在本机的 `video-remake.json`，例如：

```json
{
  "gateway": {
    "host": "127.0.0.1",
    "port": 8787,
    "dataDir": ".gateway",
    "offlineAfterMs": 90000,
    "publicUrl": "https://gateway.example.com/video-remake"
  }
}
```

`dataDir` 保存网关身份、凭据和登记记录。使用非默认目录时，初始化、启动和后续管理命令应使用相同配置；自定义目录应放到仓库外，或自行加入 `.gitignore`。配置可用 `VIDEO_REMAKE_GATEWAY_HOST`、`VIDEO_REMAKE_GATEWAY_PORT`、`VIDEO_REMAKE_GATEWAY_DATA_DIR`、`VIDEO_REMAKE_GATEWAY_OFFLINE_AFTER_MS`、`VIDEO_REMAKE_GATEWAY_PUBLIC_URL` 覆盖；命令行也支持 `--gateway-host`、`--gateway-port`、`--gateway-data-dir`、`--gateway-public-url`。

## 登记一台设备

1. 在网关页面点击“生成配对码”，复制码并留意截止时间。也可在网关机器运行 `node cli/remake.js gateway:pair`。
2. 在要登记的设备上，先启动工作台，再用配对码登记。`--url` 填写其他设备的浏览器实际能够访问的工作台地址：

```bash
node cli/remake.js device:join \
  --gateway https://gateway.example.com/video-remake \
  --code 配对码 \
  --name "剪辑工作站" \
  --url https://editor.example.com
```

3. 运行 `node cli/remake.js device:status` 检查当前设备的登记状态。工作台运行时会自动发送心跳，`node cli/remake.js device:heartbeat` 可主动上报一次。

配对码只能使用一次，有效期为 10 分钟。设备在本机工作区的 `.device-registration.json` 中保存自己的登记身份。这里的“设备”指一个工作区实例，每个实例同一时间只能登记到一个网关；一台机器上的不同工作区可以分别登记，网关主机也可以登记自己的工作台。复制项目时不要一并复制设备登记文件。

工作台默认每 30 秒发送心跳，网关页面每 30 秒刷新一次；超过 90 秒未收到心跳时，设备标为离线，已有记录会保留。离线表示网关没有收到近期心跳，不保证浏览器此刻能否打开该设备。

默认登记信息包括设备 ID、别名、应用版本、工作台地址和服务端记录的最近心跳时间。开启项目索引后还会上报各项目的 `id`（有永久 ID 时）、`slug`、`title`，以及存在时的 `status` 和 `updatedAt`；不会发送项目文件内容。

## 可选项目索引

设备默认只登记自身信息，不分享项目索引。可在登记时添加 `--share-projects`，或在已登记设备上执行：

```bash
node cli/remake.js device:share --enabled true
```

网关会显示该设备分享的项目名称、身份和所在位置。带永久 ID 的项目按 ID 聚合：同一项目存在于两台设备时，会显示两个可打开的位置；旧项目没有永久 ID，按设备分别显示，即使目录名称相同也不会合并。聚合索引不会合并或覆盖文件，也不会判断哪一份内容更新。

关闭分享：

```bash
node cli/remake.js device:share --enabled false
```

修改分享开关会自动发送一次心跳，无需再手动执行 `device:heartbeat`。如果关闭时网关不可达，本机仍会保存关闭设置，但网关端可能暂时保留上次分享的摘要；连接恢复后的心跳会清除这些摘要，也可由管理员撤销该设备立即清除网关记录。

网关机器也可以只读查询登记和项目索引：

```bash
node cli/remake.js gateway:devices
node cli/remake.js gateway:projects
```

## 退出与撤销

网页“退出登录”清除当前管理员会话以及页面上的配对码，不撤销设备登记。

在已登记设备上退出网关：

```bash
node cli/remake.js device:leave
```

网关不可达、仍需清除本机登记时可加 `--force`；网关端遗留记录需要管理员另行撤销。管理员可在网关页面选择具体设备，确认名称、地址和设备 ID 后撤销，也可在网关机器执行：

```bash
node cli/remake.js gateway:revoke 设备ID
```

撤销会使该设备的登记凭据失效，并移除网关上的设备及项目索引。远端制作、素材和成片不会删除。重新登记需要新的配对码。

## HTTPS 与反向代理子路径

跨机器部署时，通过 HTTPS 反向代理公开网关，并将 `gateway.publicUrl` 设为浏览器使用的完整入口。示例地址 `https://gateway.example.com/video-remake` 对应页面目录 `/video-remake/`；页面资源、API 和会话 Cookie 都按该前缀工作。代理可保留前缀转发，也可剥除前缀，但公开地址配置需要一致。

网关默认仅监听本机，适合让同机反向代理转发。需要直接监听其他网卡时再设置 `gateway.host`。设备登记的工作台地址另行配置，不会因为网关可访问而自动变得可访问。

网关数据目录、设备登记文件、本机配置和配对凭据均为私有数据，不纳入源码提交，不随项目目录复制。凭据文件使用仅属主可读写的 `0600` 权限，网关数据目录使用 `0700`；这属于文件权限保护，不是磁盘加密。管理员令牌和配对码无需放到 URL 中。

## 设备请求代理

设备登记、手动和自动心跳（包括关闭项目索引）、退出登记均复用工作台的顶层 `proxy` 配置，也可通过 `VIDEO_REMAKE_PROXY` 覆盖。代理格式为 `socks5://主机:端口`；非回环地址（包括内网网关）经代理访问，回环地址沿用公共请求封装直接连接。未配置时直连。修改配置后需重启工作台以更新自动心跳使用的配置。工作台的可访问地址仍需由其他设备直接访问，代理不提供反向隧道。

## 本地凭据与统一网关认证

直接从本机回环地址访问时，服务端使用数据目录中已有的 `admin-token` 文件验证管理员身份，文件缺失时显示令牌登录。文件应以 `0600` 权限保存在本机。

接入 local-llm-deploy 时使用 `console` 会话与 `bearer-file` 下游认证模式。统一网关验证应用管理会话后，从配置的绝对 `token_file` 路径读取设备网关令牌，通过服务端请求头提供给下游。浏览器只使用统一网关会话。统一网关已有的本机及可信局域网同源自动会话规则同样适用。状态页可匿名访问，设备登记和心跳继续使用配对及设备凭据。


## 工作台代理入口

统一网关可按设备永久 ID 配置 `device_workbenches` 映射。设备网关页面通过当前入口的 `api/v1/device-workbenches` 获取相对路径，卡片“地址”和“打开工作台”跟随当前协议、域名、端口和挂载前缀；原始登记地址保留为“局域网直连”。没有映射时显示“未配置代理入口”，不自动跳回局域网地址。独立访问仍使用登记地址。

代理映射与转发认证由 local-llm-deploy 管理，video-remake 不保存代理配置，也不改变登记及心跳地址。工作台流量经过统一网关转发，要求代理主机能连接目标设备；文件仍保存在设备本机，不进行项目同步或开启项目索引。代理入口需要当前设备网关登录会话，重新打开失效的书签时先返回设备网关登录。
