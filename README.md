# Coo 桥控制台

<img src="./logo.png" width="88" alt="Coo 桥控制台" align="right">

**当前版本 1.3.15，配套 Coo World 1.3.15，协议 v3**

控制台显示各实例的桥内范围，唤醒由 AstrBot 判断。用「实例接入 → 检查一个会话」核查已知会话，使用 Coo 的「检测链路」测量往返时间。这两项都不会发送聊天消息。消息记录保留本次运行的最近 120 条，处理耗时从桥准备消息开始计算。结果未知时请先核实原会话。

AstrBot 4.30.4 上的其他插件可以通过 `ctx.service` 调用 `coo-health` 的异步 `snapshot()`，获取版本、实例数量和汇总计数。服务不提供聊天正文或发消息权限。

把 AstrBot 收到的 QQ 消息转给 [Cortico](https://github.com/Pal-AI-Lab/Cortico) 的人格，再把它的回复发回群里。  
*Bridge QQ messages from AstrBot to [Cortico](https://github.com/Pal-AI-Lab/Cortico) persona and send replies back to QQ.*

**分工**：AstrBot 保留 QQ 连接、账号、白名单和所有已有插件；Cortico 只负责「说什么」。  
***Division of work***: *AstrBot maintains QQ connections, accounts, whitelists, and all existing plugins; Cortico is only responsible for what to say.*

Cortico 侧的配套扩展是 [`cortico-world-astrbot`](https://github.com/as124da1231/cortico-world-astrbot)，两端使用协议 v3。AstrBot 管理员在「Coo 桥控制台 → 实例接入」设置模式、会话权限和投递方式。

项目地址：[as124da1231/astrbot_plugin_cortico_bridge](https://github.com/as124da1231/astrbot_plugin_cortico_bridge)。

消息组件按原始顺序交给配套 Coo 扩展。引用可带适配器取到的原文，合并转发可逐层查看。展开当前页时可一并获取图片、语音、普通文件和视频原件。可获取的原件依赖适配器和源文件的可用性，语音转写由 AstrBot 的语音设置控制。

### 实例接入与升级

1. 在 AstrBot 的「机器人」中创建并启用平台实例。
2. 在「Coo 桥控制台 → 实例接入」选择该实例、启用接入并填写主人用户 ID。
3. 由该用户发一条真实私聊完成绑定。安全模式只放行该主人私聊。需要群或频道、扩展私聊权限时，在当前实例选择完整模式，并确认共用 Coo 主会话的范围。

升级到 1.3.12 后，桥会按 AstrBot 实例迁移原 QQ、Discord 的接入范围与已确认的私聊。只有旧 QQ 号码、没有保存真实私聊地址时，需要该主人再发一条私聊完成绑定。未启用过桥的新装不会自动放行同名实例。

从桥内设置唤醒的旧版本升级后，请在 AstrBot 或原有唤醒插件设置唤醒词、称呼和全量接话规则。实例授权、会话名单和已绑定的主人私聊照常保留。

收发使用 AstrBot 的原生消息事件。语音、附件和桌面主动发送取决于适配器能力。企业微信智能机器人使用原会话文字回包。固定 Webhook 发送没有原会话保证，桥不会用它给企微主动发送或回复。

## QQ 群聊与私聊

配置里的会话键优先用 AstrBot 的 UMO：`平台:消息类型:会话ID`。

```text
群聊：default:GroupMessage:123456789
私聊：default:FriendMessage:100000001
```

- 群范围：`group_scope` 为 `all` / `allowlist`。指定会话名单为空时，该实例的群聊均未放行。
- 私聊：`private_mode` 为 `owner` / `off` / `allowlist` / `all`。使用该实例最近会话列表添加 AstrBot 的原生 UMO。
- 私聊仍受 QQ 好友关系限制：bot 和对方不是好友时，QQ 会拒绝私聊回复。

### AstrBot 唤醒与消息投递

AstrBot 按原生唤醒设置和插件决定是否接话。指令和插件先运行。普通聊天进入 AstrBot 的 LLM 请求钩子后，桥尝试交给 Coo。桥已连接、会话已获授权、原生规则决定接话且 AstrBot 本地代理没有聊天模型可用时，桥会为这条事件临时提供一个本地提供商。Coo 接收后，AstrBot 在调用模型之前停止该轮。配置文件和当前会话的 AI 开关仍由 AstrBot 管理。

在实例页面中，私聊和群聊／频道分别设置投递方式，默认「合批」。开启「抢占未输出的回复」需要确认该范围。新消息可能抢占 Coo 主会话正在生成且尚未输出的回复，包括桌面回复。由桥管理的不同 AstrBot 会话继续按现有队列顺序等待。安全模式只接入已绑定的主人私聊。

## 图片

图片上限分三段，超过的图会被跳过，并在正文里留下明确原因：

```text
单张原图（World 侧）        6MB
单张 base64（插件接收）     8MB
单帧图片 base64 合计        10MB
WebSocket 单帧上限          16MB
```

`image_mode` 四种取值：

| 值 | 行为 |
|---|---|
| `auto`（默认） | 对端握手声明能收图就传原图；不能收图时尝试用视觉模型转述。没有可用视觉模型时，正文写 `[图片|对端模型不能读图，且没有可用的视觉模型转述]`，不静默丢图 |
| `image` | 强制传原图；适合明确知道对端能收图时使用。需要按对端能力自动转述时选择 auto |
| `describe` | 始终转述成文字；没有视觉模型或调用失败时写 `[图片|转述失败：原因]` |
| `off` | 只保留 `[图片]` 占位，不传原图、不调用视觉模型 |

视觉模型按 `image_vision_provider` 指定，留空自动挑一个带 `vision` / `VL` 的。单次识图最多等 25 秒；超时、异常或空描述只记日志并回一条失败原因，不会让整轮消息崩掉。

## 工具与身份

`tools_allow` 决定 Coo 能调哪些 AstrBot 工具：

- 空列表：一个都不给；
- `*`：只自动包含管理员在 `tools_risks` 里明确标为 read / write 的工具；
- 风险未标注的工具按 exec 管理。exec 必须显式点名，要求管理员身份和已获工具授权的连接；
- 工具清单和风险标签在插件启动日志里（搜「可调工具」），控制台「工具」栏也能看。

工具身份有两条路径，**都不信任 World 帧里传来的 `role` / `owner`**：

- **QQ 发言者**：这一轮由 QQ 消息触发时，用触发消息的事件执行，身份就是发言者；管理员工具由 AstrBot 权限层拦。
- 在 AstrBot「Coo 桥控制台 → QQ」绑定管理员 QQ，单独开启桌面主人工具。桌面主动发 QQ 使用机器人身份，另设目标。两项都使用同一枚桥接令牌。

权限拒绝、工具停用、不在白名单、这一轮已过期，都会**如实失败**并说明原因，不会回「成功」。工具异常原文只进日志，回给模型的是固定短句。

## 已知边界

- 语音转写、引用回复（`reply_to`）、状态工具目前只做过单测，没有实机用例。
- Coo 扩展在后台建立桥接连接，AstrBot 离线时 Coo 本机对话仍可启动。
- 发送确认超时会标成「结果未知」，不会自动重试；要重发前先确认对方有没有收到。
- 发图要求授权来自这一轮最后一条管理员消息；桌宠轮次和只收到通知的轮次不能复用旧授权。

## 它解决什么

Cortico 自带 QQ World 能直连 OneBot，但只做收发消息。如果你的 QQ 号上已经跑着一整套 AstrBot 插件（画图、点歌、战绩、媒体解析……），把这一套换掉代价很高。

这个插件让 AstrBot 继续当「手和脚」，只把「嘴」交给 Cortico：

```
QQ → OneBot → AstrBot（现有插件照常工作）
                     │ 本插件截住这一轮，推给 Cortico
                     ▼
              Cortico 想完 → 调工具 → 本插件发回 QQ
```

AstrBot 自己的模型不参与这些轮次；桥没连上时插件什么都不做，消息照常交给 AstrBot。

## 文档

- [新手图文教程：安装、连接和每项设置](docs/beginner-guide.md)
- [架构与边界](docs/architecture.md)
- [配置、错误码与接口](docs/reference.md)
- [接入安全模型](docs/security.md)

## 安装

1. 在 AstrBot 安装 `astrbot_plugin_cortico_bridge`，或把本仓库放进 `data/plugins/`。安装后在插件详情中打开「Coo 桥控制台」。
2. 确认插件已加载，打开「Coo 桥控制台 → 连接」。
3. 打开「接管对话」。同机 Coo 用默认的 `127.0.0.1`，不需要填 token。
4. 跨机连接时设置一枚桥接令牌。直连在 Coo 填 `ws://服务器IP:17999` 和同一个令牌。使用 TLS 代理时填 `wss://` 地址，代理与桥之间可走回环或私网。WS 本身是明文，两种连接均校验令牌。

依赖 `websockets >= 13`（AstrBot 官方镜像已自带）。

## 配置

桥接设置从 AstrBot 侧栏的「Coo 桥控制台」保存到原有插件配置。实例设置保存在 `instance_routes`。表中的旧字段用于对照 1.3.11 及更早版本的配置与迁移结果。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | 关 | 接管开关。关着时插件完全不介入 |
| `bridge_platforms` | `default` | 只接管这些 AstrBot 平台；`webchat`/`console`/`default1` 等平台不会被拦截或推送 |
| `group_scope` | `inherit` | 沿用旧群名单，也可选 `all` 全部群或 `allowlist` 指定群 |
| `group_allow` | 空 | 指定群名单，一行一个 UMO 或旧群号；只在 `group_scope=allowlist` 时生效，空名单不能保存 |
| `instance_routes.<实例 ID>.private_trigger` | `debounce` | 私聊合批或选择 `preempt` 抢占未输出的回复 |
| `instance_routes.<实例 ID>.group_trigger` | `debounce` | 已放行的群聊或频道的投递方式，完整模式生效 |
| `listen_port` | `17999` | 桥监听的端口。WSS 代理场景下，公网只需访问代理入口 |
| `listen_host` | `127.0.0.1` | 默认只允许本机连。直连时填写 Coo 可访问的地址，使用代理时填写代理可访问的地址 |
| `token` | 空 | 握手校验。监听 `127.0.0.1` 时可以留空；监听任何非回环地址时必填，否则桥拒绝启动 |
| `max_sends_per_minute` | `30` | 防止失控刷屏，`0` 表示不限 |
| `image_mode` | `auto` | 见上文「图片」 |
| `image_vision_provider` | 空 | 「转述」这条路用哪个视觉模型；留空自动挑一个带 vision / VL 的 |
| `tools_allow` | 空 | 一行一个工具名；通配授权只覆盖已审查的读写工具 |
| `tools_risks` | 空 | 一行一项 `工具名:read` 或 `工具名:write`；仅配置已确认行为的工具 |
| `owner_tool_qq` / `owner_platform` | 空 | 绑定安全模式的主人 QQ 与平台实例 |
| `desktop_tools_enabled` / `desktop_send_targets` | 关闭 / 空 | 分别授权完整模式的桌面主人工具及主动发送目标 |
| 语音设置 | 见参考 | [语音配置键](docs/reference.md#1-插件配置) |
| `private_mode` | `all` | `off` / `allowlist` / `all` |
| `private_allow` | 空 | 私聊白名单 |
| `private_admin_bypass` | 开 | 管理员即使不在私聊名单也能私聊 |
| `private_deny` | `ignore` | 名单外私聊：`ignore` 静默 / `astrbot` 交回 AstrBot |

在「实例接入」选中机器人后，可配置私聊投递。完整模式还可分别设置群聊与频道范围、投递方式、私聊范围和桌面权限。

## 主人是谁

在「实例接入 → 接入」指定当前实例的主人用户 ID，由这个用户私聊机器人完成绑定。更换主人会撤销旧私聊绑定。允许桌面对话使用主人工具时，该实例的主人还须具备 AstrBot 管理员资格。

## 能力

| 方向 | 能力 |
|---|---|
| 收 | 文字、图片（原图或转述）、语音（走 AstrBot 已配置的 STT） |
| 发 | 文字、图片、语音（TTS，失败自动退回文字）、引用回复、每分钟上限 |
| 群通知 | 撤回、戳一戳（戳到自己显示「你」）、入群、退群、管理员变更、上传文件 |
| 历史 | Cortico 侧用事件库检索，跨重启保留 |

群通知不会单独唤醒 bot，只作为上下文随下一批消息送达；`[撤回]` 这类行也不需要回应。通知实际走 `msg` 帧的 `kind: "notice"`，桥断开时不会被插件吞掉。

## 控制台

「连接与令牌」管理桥的接管开关、监听地址、发送上限和令牌。「实例接入」管理各机器人的主人、模式和会话范围。「共享能力」管理图片、语音和工具授权，「消息记录」可按实例筛选。日志级别在 AstrBot 的通用插件配置中调整。

- 概览显示连接状态和流量计数。「消息记录」提供会话流水、工具回执和最近会话。
- **群聊与频道**：会话范围、名单和群聊投递方式。
- **私聊**：私聊范围、名单和私聊投递方式。
- **工具**按插件分组，可以搜索工具名、参数或说明，按风险分类筛选。授权变更自动保存，请核对同步结果。
- **语音**显示转写和合成服务状态。「试听」只在网页播放。要发送测试语音，请先选择会话，再核对目标和文字并确认。测试语音合成失败时不会改发文字。
- 两个维护按钮「重开监听 / 清空统计」留在页头；清空统计会一起清掉面板上的流水。

## 状态接口与 token

`GET /status` 和 SSE `snapshot` **不再返回 token 明文**，只回 `tokenSet`（是否已设置）。

token 的复制 / 生成 / 清除都走 `POST /token`：

```json
{ "action": "generate" }
{ "action": "clear" }
```

- `generate`：`secrets.token_urlsafe(32)` 写回配置并重开监听；
- `clear`：清空 token，非回环监听会因缺 token 停止监听；
- 复制：控制台「连接」页的「访问令牌」提供复制、生成（轮换）和清除。复制走需要 AstrBot 管理后台鉴权的 `GET /token`，生成后会一次性显示新 token。

## 安全

- **默认只监听 `127.0.0.1`**。同机 Coo 不需要任何网络暴露。
- **本机免密**：只监听回环且 token 为空时，桥允许启动、不校验 token；浏览器仍会被 `Origin` 拒绝。
- 监听非回环地址（`0.0.0.0`、网卡 IP、`::`）时必须设置 `token`，否则桥拒绝绑定，面板会显示「非回环监听必须设置 token」。
- token 是共享密钥，不是身份系统。它挡住不知道密钥的人，挡不住知道密钥的人。
- 浏览器发起的 WebSocket 一定带 `Origin`，桥没有网页客户端，所以**带 `Origin` 的连接一律拒绝**（close 4403）。
- 凭据不能进 URL：`?token=` / `?access_token=` 直接拒绝（close 4401）。
- 未握手前不会收到任何 QQ 消息，也不能发 `send` / `tool` 帧。
- **`enabled=关` 时不开放端口**；发送和工具调用也会被拒绝（`door_closed`）。
- 桥是明文 WebSocket。跨公网时建议再套 TLS 反代或走 VPN/专网。

## 协议帧

协议 v3，`hello.v` 必须是 3。令牌只放在 Upgrade 的 `Authorization: Bearer` 请求头。模式同步后，读写请求还需匹配连接的模式代次和 QQ 会话授权。完整字段和错误码见 [参考](docs/reference.md)。

| 帧 | 方向 | 关键字段 |
|---|---|---|
| `hello` | World → 插件 | `v`、`capabilities`（令牌仅通过 `Authorization: Bearer` 传递） |
| `ready` | 插件 → World | `v`、`channel`、`self`、`admins`、`tts`、`conversations[]`（最多 20 条最近会话） |
| `msg` | 插件 → World | `umo`、`conv`、`sender`、`text`、`mentioned`、真人消息的 `deliveryTrigger`、`images` / `image_errors`、通知用 `kind: "notice"` |
| `tick` | 插件 → World | `ts`（epoch 秒） |
| `send` | World → 插件 | `rid`、`umo`（必填）、`conv`（UMO 的投影，可省略）、`text`、`replyTo`、`image`、`voice`、`at`（群 @，最多 10 个，支持 `all`） |
| `ack` | 插件 → World | `rid`、`ok`、`voice`、失败时 `error`（英文 code）+ `note`（中文）、结果未知时 `uncertain` |
| `tools` | 插件 → World | `items[]`：`name`、`risk`、`desc`、`sig` |
| `tool` | World → 插件 | `rid`、`name`、`args`、`modeRevision`、`umo`、`turn` 或 `actor: {kind:"desktop"}` |
| `tool-ack` | 插件 → World | `rid`、`ok`、成功 `result`、失败 `error` + `note` |

发送只认 `umo`：没有 `umo` 回 `missing_umo`，格式不对回 `invalid_umo`，桥没见过回 `unknown_umo`，与 `conv` 冲突回 `umo_conv_mismatch`。`ack` 的 `error` 只放 `errors.py` 里的英文 code，人看的中文放 `note`。`at` 只对群生效，最多 10 个，支持 `["all"]`（@全体，World 侧需先打开 `worlds.astrbot.allowAtAll`）；语音不能和 `at` 同条（`voice_at_conflict`），格式不对或超量回 `bad_at`。

通知没有单独的 `notice` 帧，统一是 `msg` + `kind: "notice"`；`ref` 是可选的原消息 id。

## 开发

```bash
python -m py_compile main.py bridge.py deliver.py tools.py owner_event.py errors.py
python -m py_compile diagnostics.py service_protocol.py bridge_provider.py message_segments.py
node --check views/status/app.js
```

服务器侧热更新：把整个目录覆盖到 `data/plugins/astrbot_plugin_cortico_bridge/` 后重载插件。

协议帧定义见 [参考](docs/reference.md) 与 [cortico-world-astrbot 的 README](https://github.com/as124da1231/cortico-world-astrbot#桥的协议)。

## 问题解答

交流 QQ 群 **1136066256**

## 许可

[MIT](LICENSE) © 2026 as124da1231
