# ChatServer 使用手册

[← 快速上手](../README.zh-CN.md#快速上手) · [English](reference.md) · **简体中文**

| 主题 | 快速导航 |
| --- | --- |
| [配置](#配置) | [会话设置](#会话设置) · [定时任务](#定时任务) · [微信选项](#微信选项) · [过滤器](#过滤器) · [引用回复](#微信引用回复) |
| [对话](#角色设定) | [背景信息](#背景信息) · [会话记忆](#用量与会话记忆) · [工具](#工具) |
| [模型](#模型) | [管理命令](#模型管理命令) · [语音测试](#测试语音模型) · [图像测试](#测试图像模型) |
| [多媒体消息](#多媒体消息) | [音乐](#生成音乐) · [图片](#生成和编辑图片) · [语音输入](#接收语音) · [语音回复](#语音回复) · [视频](#接收视频) · [视频转写](#视频转写) |
| [运行机制](#运行机制) | [排查消息延迟](#排查消息延迟) · [断线重连](#断线重连与状态查询) · [开发](#开发) |

## 配置

服务端和模型管理命令应使用同一个配置目录。可通过 `--config_dir <目录>`（简写 `-c`）或环境变量 `CHATSERVER_CONFIG_DIR` 指定。指定目录时，启动前须创建 `config.json`。使用默认目录时，首次启动会自动创建 `{ "chats": [] }`，此时不会监听任何会话。

| 平台 | 默认目录 |
| --- | --- |
| macOS | `~/Library/Application Support/chatserver` |
| Linux | `$XDG_CONFIG_HOME/chatserver`，未设置时为 `~/.config/chatserver` |
| Windows | `%APPDATA%\chatserver` |

目录中包含 `config.json`、`models.json`，还可以放置忽略名单、令牌文件和 `<messager_name>_context`。ChatServer 在 `conversations/` 中管理会话记忆和媒体缓存。

在两个 JSON 文件中分别添加 `$schema`，指向[配置文件 Schema](../schemas/config.schema.json) 或[模型文件 Schema](../schemas/models.schema.json)，即可在支持的编辑器中获得补全和校验。例如 `"$schema": "file:///absolute/path/to/ChatServer/schemas/config.schema.json"`，路径中的空格写成 `%20`。

用以下命令查看实际生效的配置，无需启动微信适配器。

```bash
npm start -- --config_dir ./chatserver-config --print-config
```

### 会话设置

`chats` 数组的每一项都需要 `messager`。同一项中的 `filters`、`stt`、`tts`、`music` 和 `imageGen` 均可选。

| 字段 | 含义 |
| --- | --- |
| `messager.name` | 适配器名称，目前支持 `wechat`。 |
| `messager.replier` | 使用 `models.json` 中的 `服务商/模型ID`，也可填写 `{ "model": "provider/model-id", "maxVideoFramesPerMinute": 4 }`。这里要用真实的模型 ID。 |
| `messager.memoryTokenLimit` | 每个会话的笔记和已确认回复可用的 token 数，优先于全局默认值。 |
| `messager.persona` | 回复模型的身份、语气和对话风格。 |
| `messager.mainAccount` | 允许在私聊中使用 `/status` 的发言人 ID，须完全匹配。 |
| `messager.tasks` | 可选的[定时任务](#定时任务)。省略或填 `[]` 时不启用。 |
| `messager.localTools` | 本地工具名称或 `{ "type": "名称" }`。省略时使用默认工具，`[]` 关闭本地工具。 |
| `messager.apiTools` | 托管工具名称或定义对象。省略或填 `[]` 均不启用。 |
| `messager.imageWidthLimit`、`messager.imageHeightLimit` | 生成图片的最大宽度和高度，单位为像素。 |
| `messager.weeklyImageGenLimit`、`messager.dailyImageGenLimit` | 所有相关会话共用的周额度或日额度，二选一。默认每周 70 张，设为 0 可关闭。 |
| `messager.options` | 见下方微信选项。 |
| `filters` | 按顺序执行的过滤器。省略或填 `[]` 时跳过过滤。 |
| `stt` | 语音识别和视频转写。需要 `type: "model"` 和 `model`，可选 `audioConversionCmd`。 |
| `tts` | 语音合成。需要 `type: "model"` 和 `model`，可在 `options` 中指定音色等参数。 |
| `music` | 本地 [music_generation](#生成音乐) 工具调用的专用音乐模型。需要 `type: "model"` 和 `model`。 |
| `music.maxEditRefs` | 预留的参考音频数量限制，可设为非负整数。使用 mlx-serve 时，ChatServer 会忽略此设置，不发出警告。 |
| `music.randomSeed` | 设为 `true` 时每次请求都发送独立的随机种子，默认不发送。 |
| `music.audioConversionCmd` | 发送前将返回的音频转换为 WAV 的可选本地命令。仅使用可信命令，须包含 `{input}` 和 `{output}`。 |
| `imageGen` | 本地 `image_generation` 工具调用的专用图像模型。需要 `type: "model"` 和 `model`，优先于托管生图工具。 |
| `imageGen.maxEditRefs` | 每次编辑可用的参考图总数，包含被编辑的原图。设为 0 时只允许生成，省略时遵循服务商限制。 |
| `imageGen.preferredFormat` | 可选 `"png"` 或 `"jpeg"`，省略时由服务商决定。 |
| `imageGen.randomSeed` | 设为 `true` 时在每次生成或编辑时发送独立的随机种子，默认不发送。 |
| `imageGen.imageConversionCmd` | 专用模型返回结果后、缓存和发送前执行的本地转换命令，须包含 `{input}` 和 `{output}`。 |

### 定时任务

在 `messager` 中添加 `tasks` 并重启 ChatServer。以下示例按服务器本地时间每晚 21:00 检查群聊，只有超过三小时没有新消息才会将总结任务加入队列。

```json
{
  "name": "wechat",
  "replier": "provider/model-id",
  "options": { "chatIds": ["12345@chatroom"] },
  "tasks": [
    {
      "name": "每日总结",
      "chatId": "12345@chatroom",
      "prompt": "总结今天讨论的决定和待解决的问题。如果没有值得汇报的内容，就保持沉默。",
      "cron": "0 21 * * *",
      "silentChatOnly": 3
    }
  ]
}
```

每项任务必须填写 `name`、`chatId`、`prompt` 和 `cron`。`name` 用于在日志中标识任务，`chatId` 是接收结果的会话 ID。若通过 `options.chatIds` 限制监听范围，请将目标会话加入列表，以便收集上下文。即使未监听该会话，任务仍可向其发送结果。

`silentChatOnly` 可选，省略或设为 `0` 时不检查会话活跃情况。正数表示要求的静默小时数，可填小数，例如 `0.5` 表示 30 分钟。上例中，若当天 18:00 或之后有消息，就跳过当晚的任务。ChatServer 在任务入队前检查静默时长，即使定时器延迟触发，也按原定时间计算。跳过后等到下一次定时触发再检查。

收发的消息都计入，包括忽略名单中的发言、本人手动发送的消息和已确认发送的机器人回复。设置正数后，若本地未发现近期消息，ChatServer 会查询[微信会话预览](https://thisnick.github.io/agent-wechat/reference/http/threads/)，以覆盖服务启动前或监听范围外的消息。空会话满足静默要求。如果适配器未实现 `getLastMessageTime` 或无法确认会话是否满足静默要求，则跳过任务。控制台会记录每次执行或跳过的任务名称和会话 ID，跳过时还会注明原因。

回复模型根据 `prompt`，结合目标会话已有的记忆和近期缓冲消息执行任务，无法调取全天的完整聊天记录。发言人忽略名单仍然生效。任务跳过是否回复的判断，不会清除待处理的消息。

`cron` 依次指定分钟、小时、日、月、星期，也可以在最前面加上秒。定时任务按服务器本地时区执行。模型会收到任务触发时的本地时间和时区，即使处理时已过午夜，“今天”仍指原定日期。`current_time` 工具也默认使用服务器本地时间，可显式指定 `UTC` 等时区。

ChatServer 使用运行它的操作系统或容器的时区，可能与微信所在设备的时区不同。例如，服务器设为 UTC 时，`0 21 * * *` 会在每天 UTC 21:00 执行。若希望在不同部署环境中保持相同的本地执行时间，请在启动 ChatServer 前设置环境变量 `TZ`，例如 `TZ=Asia/Shanghai`。模型看到的聊天和记忆时间也使用该时区。

任务与普通回复共用发送队列，间隔为 30–120 秒。媒体尚未就绪时最多重试两次，分别等待 30 秒和 60 秒后重新排队。服务停机期间错过的任务不会补发。同一任务仍在排队或执行时会跳过新的触发。微信适配器在读取会话上下文和发送前都会向守护进程核实任务入队时的登录身份，身份变更或无法验证时终止本次任务。

### 微信选项

| `messager.options` 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:6174` | agent-wechat 服务根地址，末尾可带 `/v1`。 |
| `accountId` | 唯一已登录账号 | `GET /v1/accounts` 返回的服务端账号 ID，和微信用户名不同。令牌可访问多个已登录账号时必须指定。 |
| `tokenEnv` | `AGENT_WECHAT_TOKEN` | 保存 Bearer 令牌的环境变量名。 |
| `tokenFile` | 未设置 | 环境变量中没有令牌时读取该文件，相对路径以配置目录为准。 |
| `chatIds` | 所有会话 | 精确匹配会话 ID。设为 `[]` 时只监听已配置的 `mainAccount`。 |
| `reconnectIntervalMs` | `60000` | 事件流重连的初始等待时间。连续失败时等待时间按指数增加，设有上限。 |
| `timeoutMs` | `30000` | 单次 API 请求、打开事件流以及等待下一个数据块或心跳的超时时间，单位为毫秒。 |

令牌在启动时读取，需具备目标账号的 `read`、`send` 和 `media` 权限。群 ID 通常以 `@chatroom` 结尾。
即使 `chatIds` 中没有列出 `mainAccount`，服务也会监听与该账号的私聊。

### 聊天命令

每条命令需单独发送。两条命令都固定等待 5 秒后开始处理，不受普通回复队列的随机延迟影响。生成和发送还需要额外时间。控制台会记录命令、发言人、会话以及请求是已入队、被忽略还是被跳过。

- `/sum` 让回复模型在当前会话中总结最近两个话题。忽略名单中的发言人和当前登录账号发送的命令会被跳过，也不会触发冷却。每个会话从首次接受请求起，所有发言人共用 10 分钟的冷却时间。期间重复请求不会收到回复。重启服务会重置冷却时间。
- `/status` 只允许 `mainAccount` 在私聊中查询队列、投递、事件流和错误状态。此命令无需调用模型，也没有 10 分钟的冷却时间。其他发言人和群聊中的状态请求会被忽略。

总结只依据当前会话已保存的笔记和已确认发送的回复，并参考配置的背景信息。模型不会看到待处理的消息，因此总结可能遗漏刚刚讨论的话题。命令及其回复均不会进入会话缓冲区、笔记或回复记录。例如，在两条待处理消息之间发送 `/sum`，下一轮普通处理仍会一起收到这两条消息。

ChatServer 会等待先前的消息发送完毕并验证微信登录账号，直到提交发送请求时才开始匹配命令回复。内存中最多保留 2,000 条回复指纹和 2,000 个已匹配消息 ID 的哈希值。如果多个管道收到同一登录账号、同一会话中的同一条命令回复，各管道都会跳过它。

对于新的消息 ID，匹配时会核对会话、登录账号、文本和消息的原始时间，允许 10 分钟的时钟偏差。如果相同文本能匹配多次发送，服务器会根据后续到达的回复调整之前的匹配结果。每次发送最多只会过滤一条回复。原始时间缺失或无效时使用接收时间。若发送结果不确定，回复仍有可能到达，因此会保留指纹。如果微信已返回发送 ID，即使超时后才收到匹配的取消或失败事件，也会移除对应指纹。在这个时间范围内，手动发送的相同文本可能被误认为尚未匹配的命令回复。

### 过滤器

可将[快速上手](../README.zh-CN.md#快速上手)中的 `filters` 换成下面的数组。

```json
[
  { "type": "ignore" },
  {
    "type": "model",
    "model": "local/your-model-id",
    "options": { "instructions": "遇到提问选 allowed，广告选 denied，其他情况选 optional。" }
  }
]
```

`ignore`（别名 `ignore-sender`）从配置目录中的 `wechat_ignore` 读取发言人 ID。每行一个或用逗号分隔，`#` 表示注释。修改名单后自动重载，也可用 `options.file` 指向其他文件或用 `options.senderIds` 直接指定名单。

模型看不到被忽略者的消息。如果能够识别引用原作者，ChatServer 会保留新评论并移除被忽略者的原文、图片和元数据中的副本。引用者或原作者被忽略时，引用图片都会隐藏。查询缓存时先核对完整 ID，再缩短标签。相同规则适用于视频、抽帧和转写。启用名单后，缺少发布者信息的旧图片和发言人 ID 不完整的旧视频会隐藏，直到原消息补全信息。过滤不会删除缓存或延长有效期。

`options.instructions` 只需描述判断标准。模型须返回一个小写单词。

| 结果 | 处理方式 |
| --- | --- |
| `allowed` | 要求回复。 |
| `denied` | 阻止本轮回复。 |
| `optional` | 交给下一个过滤器或回复模型决定。 |

返回其他内容时不回复。过滤模型须支持 `reasoning.effort: none`。启用视觉查询后，过滤模型可用 `read_image` 和 `read_video` 查看图片和保留的视频，无法调用其他工具。

### 微信引用回复

ChatServer 将[被引用的消息](https://thisnick.github.io/agent-wechat/how-it-works/message-types/#quotes)作为独立的 `quote` 对象，与新评论一起交给过滤模型和回复模型。对象包含原作者、消息类型和可用状态。原文、链接和摘要共用摘录额度，空间不足时优先缩短摘录并保留较新的内容。引用图片沿用当前消息的媒体接口和图片限制。缺少作者 ID 时标为 `unknown` 并保留已有显示名。已撤回或缺失的内容不会补查。

回复模型可将 `quoteMessageId` 设为一条标有 `canQuote: true` 的可见消息 ID。适配器将其映射到同一会话中的微信消息和服务端 ID，发送[原生引用回复](https://thisnick.github.io/agent-wechat/use/send/#quote-a-message)。无效选择会被忽略。引用适用于文字和单独发送的图片说明。语音和纯图片消息不带引用。服务拒绝发送时只记录错误，不自动重发。

### 角色设定

`messager.persona` 接受非空字符串，例如 `"你是一位随和、略带幽默感的朋友。请用轻松的语气给出实用的摄影建议。"`。可以在 JSON 字符串中用 `\n` 分段。省略时使用默认助手。该字段只影响回复模型，回复长度、引用、工具、JSON 和记忆规则仍然生效。修改后重启服务。

### 背景信息

可自行创建 UTF-8 纯文本文件 `<配置目录>/<messager_name>_context`，例如 `chatserver-config/wechat_context`。用 ID 指明每段信息适用于谁。

```text
好友 wxid_alice：小艾正在学摄影，喜欢简短实用的建议。
群聊 123456@chatroom：摄影俱乐部，群友经常讨论周末外拍计划。
```

显示名依次优先使用群昵称、好友备注或联系人姓名、微信昵称。回复时模型会优先使用显示名。由于昵称可能重复或变更，身份识别、`mainAccount`、忽略名单和消息投递都使用稳定的微信 ID。

同名适配器共用背景文件，每轮重新读取。过滤模型和回复模型会收到这些信息，语音识别模型不会收到。背景信息不写入会话记忆。`low`、`high`、`xhigh` 分别可用 2,000、4,000、8,000 个 token，与近期消息分开计算。内容超长时标记截断。文件缺失或为空时不添加背景，读取失败时记录警告后继续。

### 用量与会话记忆

在 `config.json` 顶层设置 `tokenUsageMode`。省略时（包括旧配置）默认为 `high`。重启后生效。使用 `--print-config` 查看实际限额。下表的单位均为 token。

| 模式 | 近期消息 | 背景文件 | 默认记忆 | 文本合计 |
| --- | ---: | ---: | ---: | ---: |
| `low` | 8,000 | 2,000 | 1,000 | 11,000 |
| `high` | 16,000 | 4,000 | 180,000 | 200,000 |
| `xhigh` | 32,000 | 8,000 | 760,000 | 800,000 |

| 其他限额 | `low` | `high` | `xhigh` |
| --- | ---: | ---: | ---: |
| 单条文字消息 | 2,000 | 4,000 | 8,000 |
| 单条语音转写 | 2,000 | 2,000 | 2,000 |
| 单条新增记忆 | 300 | 1,000 | 2,000 |
| 单次本地工具结果 | 8,000 | 12,000 | 16,000 |
| 每次初始输入或工具结果中的视频转写 | 2,000 | 2,000 | 2,000 |
| 每类媒体的缓存标签 | 1,000 | 2,000 | 4,000 |

近期消息的额度包含元数据和媒体标签。模型只会收到实际存在的记忆。各模式的消息和图片数量、视频抽帧频率、每张图片预留的 2,048 个 token 及回复长度相同。

可通过 `contextLimits` 覆盖各项预设，上限为对应的 `xhigh` 值。完整请求最多 1,000,000 个 token。请根据服务商的上下文窗口设置 `contextLimits.modelInputTokens`。启动时先扣除近期消息和背景文件额度、视频转写的 2,000 个 token，以及指令、工具定义和 JSON 结构的 4,096 个 token。剩余空间决定记忆上限。例如 `high` 模式的输入上限设为 64,000 时，默认记忆降至 37,904。

`messager.memoryTokenLimit` 可单独指定各会话的记忆额度，范围为 100 到 760,000，并受实际可用空间和 `contextLimits.maxMemoryTokenLimit` 限制。超出可用空间的显式设置会导致启动校验失败。

```json
{
  "tokenUsageMode": "high",
  "contextLimits": { "modelInputTokens": 256000 },
  "chats": [{
    "messager": { "name": "wechat", "replier": "provider/model-id", "memoryTokenLimit": 150000 }
  }]
}
```

每次请求还会核算实际大小。本地工具调用和结果最多预留输入上限的八分之一，且不超过工具结果额度加 256 个 token。最新消息必要时也能使用预留空间。系统优先选取能放入的最新图片和记忆，再按剩余空间分配视频帧。降低上限后，旧记录可在多轮中分批总结。单条记录过长时先总结开头，余下部分仍保存在磁盘上。

#### 记忆存储和过期规则

每个会话用一个 JSON 文件保存笔记和确认发出的回复。启动适配器前自动通过原子替换将第 1 版迁移到第 2 版，无效文件会记录并跳过。第 2 版使用毫秒时间戳，过期策略和共用回复渠道只记录一次。媒体缓存单独存放。

记忆额度按传给模型的紧凑 JSON 计算，包含元数据。模型看到的服务器本地时间精确到秒，并包含事件发生时的 UTC 偏移量。这样就能区分夏令时结束时重复出现的时间，例如 `01:30:00-07:00` 和 `01:30:00-08:00`。笔记和回复使用本次请求的短 ID。只能删除本轮可见的笔记。新笔记可引用可见记忆、近期消息以及可访问媒体的来源消息。成功调用图片和视频查询工具后，也可引用返回的消息 ID。引用无效时仅丢弃对应笔记。

`memoryUpdates.notes` 只包含新增笔记。`low` 要求同时返回 `notes` 和 `forget` 数组，即使为空也要提供。其他模式下，只有明确撤回或出现矛盾时才需要 `forget`。

- **low** 保存三天的文本，超出额度时先删除最早的记录。
- **high 和 xhigh** 的文本不会随时间过期。启动时会清理原先已过期的记录，并长期保留其余文本，闲置会话也适用。用量达到额度的 95% 时，回复模型会在禁用工具的情况下总结旧记录，可能产生额外请求。近期记录约占一半额度。摘要最多占四分之一，且分别不超过 8,000 和 16,000 个 token。每轮至多尝试一次。摘要为空、超长或生成失败时保留原记录，一分钟后可重试。摘要可能丢失细节。
- 切回 `low` 会重新应用时间和容量限制。所有模式的图片和视频都只保留三天。

### 工具

旧字段 `messager.tools` 已更名为 `messager.localTools`，继续使用旧字段会报错。以下字段放在 `messager` 内，可同时启用本地计算、时间查询和服务商托管的网页搜索。

```json
{
  "localTools": ["calculate", { "type": "current_time" }],
  "apiTools": [
    { "type": "web_search", "search_context_size": "low" }
  ]
}
```

两种数组均可混用字符串和对象。`localTools` 的对象只能有 `type`，名称须已注册，重复项自动合并。省略时启用[默认工具](#默认工具)。`apiTools` 的对象须有非空 `type`，其他参数会原样发给服务商。`"web_search"` 等价于 `{ "type": "web_search" }`。两项都设为 `[]` 可关闭全部工具。

托管工具需要服务商和模型支持。服务商会校验工具和选项，不支持时请求失败。`function` 和 `custom` 需注册为本地工具。托管工具须在服务端完成，支持返回文字和生成的图片。过滤器和格式修复请求不使用托管工具。

每次生成尝试跨多个模型轮次最多调用 8 次本地工具和 8 次托管工具。托管请求通过 `max_tool_calls` 指定剩余额度，需服务商支持。调用本地工具后，下轮会带上此前的输出和推理结果。整轮重试可能重复调用托管工具并产生费用，已生成的图片会复用。

回复会保留服务商返回的完整来源链接。必要时先缩短正文，如果仅链接就超长，则停止发送。即使对方没有索要来源，也会保留[托管网页搜索](https://developers.openai.com/api/docs/guides/tools-web-search)要求的引用。

## 模型

`models.json` 记录服务商地址、模型 ID、别名和各服务商的 `timeoutMs`。每个服务商须指定 `baseUrl`，默认超时 **5 分钟**。Node.js 使用所有服务商中最长的超时时间等待响应头和相邻响应数据块。测试时可用更大的 `--timeout` 临时延长等待。各请求仍有各自的截止时间，连接超时和微信传输设置彼此独立。

密钥按服务商名称保存在 macOS 钥匙串、Linux Secret Service（`secret-tool`）或 Windows 凭据管理器（需 PowerShell 模块 `CredentialManager`）中，不写入 `models.json`。新增模型时优先复用已有密钥。缺少密钥时依次读取 `--api-key`、`OPENAI_API_KEY` 或交互式隐藏输入。替换已有密钥须显式传入 `--api-key`。运行和测试时，`CHATSERVER_MODEL_API_KEY` 优先于已保存的密钥。

### 工具返回图片

只有模型端点支持在 `function_call_output` 中接收原生图片内容数组时，才在 `models` 数组的对应条目中启用 `supportsImageToolResults`。

```json
{
  "id": "gpt-6.1-sol",
  "name": "sol",
  "supportsImageToolResults": true
}
```

默认值为 `false`，最多四张新图片直接附在输入中，工具取回的旧图片会在下一轮单独附上。启用后，初始输入只包含图片 ID 和来源标签，模型按需调用 `read_image` 获取图片。请在 `messager.localTools` 中保留该工具。查询不可用时回退到直接附图。可选图片仍在下载时，不会阻止纯文字判断。查询优先使用缓存，也可重试拉取原图。过滤模型和回复模型分别读取各自配置，修改后重启。

### 模型管理命令

| 命令 | 用途 |
| --- | --- |
| `npm run model:add` | 通过向导添加服务商和模型，可自动发现或手动填写 ID。 |
| `npm run model:update` | 编辑服务商和模型，回车保留原值。 |
| `npm run model:list` | 列出模型和服务商，`--json` 输出配置。 |
| `npm run model:test` | 发送测试提示词。 |
| `npm run model:test-stt` | 转写本地音频文件。 |
| `npm run model:test-tts` | 合成 WAV 文件，使用与微信回复相同的首尾静音。 |
| `npm run model:test-music` | 使用 mlx-serve 生成音乐并将 WAV 文件保存到本地。 |
| `npm run model:test-image-gen` | 生成图片并保存到本地。 |
| `npm run model:test-image-edit` | 先生成再编辑，保存两张图片。 |
| `npm run model:remove` | 删除模型。删除某服务商的最后一个模型时同时移除服务商和密钥。 |

命令后加 `-- --config_dir ./chatserver-config` 即可使用入门示例的配置目录。所有命令都支持 `--help`，添加和更新还支持 `--interactive`（`-i`）。无终端时用参数指定所需值。

```bash
npm run model:add -- --config_dir ./chatserver-config --provider local --base-url http://llm-host.local:1234/v1 --model your-model-id
npm run model:test -- --config_dir ./chatserver-config --provider local --name your-model-id
npm run model:update -- --config_dir ./chatserver-config --provider local --timeout 300000
```

`--name` 选择别名，默认与模型 ID 一致。更新时，`--model` 修改 API 使用的 ID，`--new-name` 修改别名。修改 ID 后请同步更新 `config.json`。覆盖已有别名需要确认或指定 `--force`。

### 测试语音模型

```bash
npm run model:test-stt -- --config_dir ./chatserver-config --provider local --name your-stt-model --file ./voice.wav
npm run model:test-tts -- --config_dir ./chatserver-config --provider local --name your-tts-model --voice your-provider-voice --text "Hello!" --output ./reply.wav
```

语音识别支持 `--json` 和带有 `{input}`、`{output}` 的 `--audio-conversion-cmd`。合成语音时，`--options` 接受与 `tts.options` 相同的 JSON 对象，`--voice` 可覆盖其中的音色。默认输出 `tts-test.wav`，覆盖已有文件需用 `--force`。两条命令都支持 `--timeout`，文件路径相对于当前目录。测试不会发送微信消息。

### 测试图像模型

```bash
npm run model:test-image-gen -- --config_dir ./chatserver-config --provider art --name my-image-model --width 1536 --length 1024 --output ./sample.png
npm run model:test-image-edit -- --config_dir ./chatserver-config --provider art --name my-image-model --prompt "A red teapot" --edit-prompt "Make it blue" --output ./edited.png
```

默认尺寸为 2048 × 2048 像素，`--width` 指定宽度，`--length` 指定高度。生成和编辑使用同一尺寸，返回图片的宽高不能超出指定值，单张上限 5 MiB。

默认不发送种子。`--random-seed` 每次请求生成新种子，`--seed` 和 `--edit-seed` 分别固定生成和编辑阶段的种子，须为非负安全整数。固定值仅覆盖相应阶段的随机设置。发送种子时会打印其值。例如 `--seed 42 --random-seed` 固定原图种子并随机编辑，`--seed 42 --edit-seed 7` 则固定两者。

两条提示词均可省略。上例会先保存 `edited-source.png` 再上传编辑，将结果写入 `edited.png`。默认文件名分别为 `image-gen-test.png` 和 `image-edit-test.png`。输出扩展名 `.png`、`.jpg` 或 `.jpeg` 决定请求的格式偏好。指定 `--image-conversion-cmd` 时由服务商选择格式，原图在保存和上传前转换，编辑结果在保存前转换。以下示例适用于 Windows 命令提示符。

```bat
npm run model:test-image-edit -- --config_dir ./chatserver-config --provider art --name MiniMax-H3-Image --width 2560 --length 1440 --seed 42 --random-seed --output edited.jpg --image-conversion-cmd "powershell.exe -NoProfile -NonInteractive -Command $ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('{input}'); try { $img.Save('{output}', [System.Drawing.Imaging.ImageFormat]::Jpeg) } finally { $img.Dispose() }"
```

在 Windows PowerShell 中，将上例的 `npm run` 替换为 `npm.cmd --% run`，防止外层终端提前展开变量。

测试命令会根据实际格式调整扩展名并打印路径。`--force` 只覆盖原路径，不覆盖因调整扩展名产生的新路径。可用 `--timeout` 指定单次请求超时毫秒数。测试不会占用会话生图额度或发送微信消息。服务商可能对生成测试计费一次、对编辑测试计费两次。

## 多媒体消息

### 生成音乐

聊天模型通过 Responses API 调用本地函数 `music_generation`。工具向 [mlx-serve](https://mlxserve.com/api/) 的 `POST /v1/audio/music-generations` 接口发送 JSON 请求并接收二进制 WAV 文件。使用 `model:add` 注册音乐模型，服务商的基础地址可填 `http://localhost:11234/v1`，按需替换主机和端口。聊天配置中使用 `GET /v1/models` 返回的模型 ID。

在对应的 `chats` 条目中添加与 `messager` 同级的 `music`，保留已有的消息设置。显式指定 `localTools` 时须加入 `music_generation`，省略时默认启用已配置的音乐工具。省略 `audioConversionCmd` 时直接发送原始 WAV。

```json
{
  "messager": {
    "name": "wechat",
    "replier": "chat/your-chat-model-id",
    "localTools": ["music_generation"]
  },
  "music": {
    "type": "model",
    "model": "mlx/your-music-model-id",
    "maxEditRefs": 0,
    "randomSeed": false,
    "audioConversionCmd": "ffmpeg -y -i {input} -ac 1 -ar 24000 {output}"
  }
}
```

可以描述风格、氛围和乐器。工具还可发送 `lyrics`、`duration_seconds`、`vocal_language` 和 `seed`。ACE-Step 支持纯音乐，MiniMax Music 3 要求提供歌词。音乐接口仅接受文字输入，ChatServer 不会上传录音用于音乐生成。

收到明确的演唱请求时，回复模型会参考 `messager.persona` 描述情绪、措辞和演唱方式。提示词要求回复模型避免向音乐模型透露私人信息。用户明确指定的表演风格优先，实际音色由音乐模型决定。

演唱语言以用户明确指定的语言为先。若未指定，则保留用户提供的歌词原文，或使用请求或定时任务的语言创作新歌词。例如，“唱一小段”会请求一段简短的中文原创演唱，“用英语唱一小段”则会请求英文演唱。聊天工具要求歌词与演唱语言代码一起提供，纯音乐则两者都省略。

每条回复最多发起一次音乐请求。时长可设为 10 至 60 秒的整数，默认 60 秒。原始 WAV 和转换后的文件均不得超过 60 秒和 25 MiB。微信以语音消息发送音乐，无需 TTS。若服务商提供引用链接，微信会在音乐之后另发一条文字消息。文字记忆中仅记录已发送音乐的标记。请为聊天和音乐服务商都预留足够的模型加载与生成时间。

测试命令使用模型的命令行别名，根据服务商和实际模型 ID 匹配 `config.json` 中的 `music.audioConversionCmd`。转换命令在本机执行，请使用可信的配置目录。若多个匹配的聊天配置使用不同的转换设置，请用 `--audio-conversion-cmd` 指定命令，或用 `--no-audio-conversion` 保存原始 WAV。这两个参数均可覆盖聊天配置。测试命令会显示转换设置的来源及保存的 WAV 格式。歌词、语言和种子可用 `--lyrics`、`--vocal-language`、`--seed` 或 `--random-seed` 单独指定。

```sh
npm run model:test-music -- --config_dir ./chatserver-config --provider mlx --name my-music-model --prompt "Warm acoustic guitar, relaxed instrumental" --duration-seconds 30 --output ./music.wav
npm run model:test-music -- --config_dir ./chatserver-config --provider mlx --name my-music-model --audio-conversion-cmd "ffmpeg -nostdin -y -i {input} -ar 16000 -ac 1 -c:a pcm_s16le {output}" --output ./mono.wav
```

### 生成和编辑图片

#### 专用图像模型

先用 `model:add` 添加图像模型，再把 `imageGen` 放在对应的 `chats` 条目中，与 `messager` 同级。下面的例子允许每次编辑最多使用两张图片，每周最多生成或编辑 70 张。合并到现有配置时，请保留原来的 `messager.options`。

```json
{
  "messager": {
    "name": "wechat",
    "replier": "local/your-chat-model-id",
    "localTools": ["image_generation"],
    "weeklyImageGenLimit": 70
  },
  "imageGen": {
    "type": "model",
    "model": "art/your-image-model-id",
    "maxEditRefs": 2,
    "preferredFormat": "png"
  }
}
```

如果显式配置 `localTools`，请加入 `"image_generation"`。图像模型可来自其他服务商，须兼容 [OpenAI Images API](https://developers.openai.com/api/docs/guides/image-generation)，并在 `data[0].b64_json` 中返回一张 Base64 图片。

生成请求向 `POST <baseUrl>/images/generations` 发送 JSON。编辑时按当前会话的图片 ID 查找 PNG、JPEG 或 WebP 文件，按顺序上传到 `POST <baseUrl>/images/edits`。此前生成的图片也可使用。引用缺失或数量超限时，上传前就会停止。`maxEditRefs` 设为 0 时仍能生成和分析图片。

#### 托管图像工具

没有 `imageGen` 时，可在 `messager` 中指定服务商托管的 [image_generation 工具](https://developers.openai.com/api/docs/guides/tools-image-generation)。

```json
{
  "apiTools": ["image_generation"],
  "weeklyImageGenLimit": 70
}
```

使用对象形式可指定 `quality`、`model` 等参数。参考图数量由服务商限制。只有对方明确提出要求时才会生成或编辑图片。启用后，过滤模型也会识别这类请求。微信可只发送图片，也可另发文字说明。

#### 迁移旧配置

- 删除 `messager.imageGeneration`。原值为 `true` 时把 `"image_generation"` 加入 `apiTools`。原值为 `false` 时移除两种图像工具和 `imageGen`，或将日额度或周额度设为 0。
- 使用专用模型时，将 `messager.imageGenModel` 移到 `imageGen.model`，将 `messager.maxImageEditRefs` 移到 `imageGen.maxEditRefs`，并设置 `imageGen.type` 为 `"model"`。使用托管工具时直接删除旧字段即可。

#### 尺寸、格式与随机种子

`imageWidthLimit` 和 `imageHeightLimit` 分别接受 1 到 16384 的整数，未指定的维度使用当前模式的默认值。

| 模式 | 默认最大宽度 × 高度 |
| --- | ---: |
| `low` | 1920 × 1088 |
| `high`（默认） | 2560 × 1440 |
| `xhigh` | 3840 × 2160 |

例如 `high` 模式只设置 `"imageHeightLimit": 1024` 时，上限为 2560 × 1024。默认请求 `size: "auto"`，由模型在限制内选择适合内容的宽高比。`apiTools` 中显式指定且未超限的尺寸优先，超限时恢复为 `auto`。

- 专用模型的 `preferredFormat` 同时影响生成和编辑。`"jpeg"` 使用 `output_compression: 90`，`"png"` 不发送压缩参数。省略时不发送 `output_format` 和 `output_compression`。
- 对支持 `seed` 的服务商，可设置 `"randomSeed": true`。每次请求使用新的 32 位无符号整数，并在 `request=started` 日志中记录。服务商不支持时请保持关闭。
- 托管工具优先请求压缩参数为 90 的 JPEG。显式选择 PNG 或透明背景时使用 PNG。

#### 转换图片

以下配置使用 Windows PowerShell 和 `System.Drawing`，将专用模型的每张输出图片转换为 JPEG。

```json
{
  "type": "model",
  "model": "art/your-image-model-id",
  "imageConversionCmd": "powershell.exe -NoProfile -NonInteractive -Command \"$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('{input}'); try { $img.Save('{output}', [System.Drawing.Imaging.ImageFormat]::Jpeg) } finally { $img.Dispose() }\""
}
```

只运行可信的转换命令。ChatServer 为每张图创建临时目录，把 `{input}` 替换为 `input.png` 或 `input.jpg`，把 `{output}` 替换为 `output.jpg`，并根据实际字节识别格式。命令须在 30 秒内成功退出，结束后清理临时文件。转换失败时停止投递，不发送原图。

启用转换后，服务商单张输出最多 25 MiB。原图和转换结果均须符合尺寸限制，最终 JPEG 或 PNG 仍不得超过 5 MiB。只缓存和发送转换结果。该配置不影响托管生图和传入的编辑参考图。

#### 校验与缓存

ChatServer 校验实际格式、文件大小、尺寸和数据完整性。JPEG 需要帧头、非空扫描数据和结束标记。PNG 需要完整文件头、正确的块校验和、完整压缩像素流和结束标记，索引图还需要匹配位深的调色板。解压后的扫描行须与头部一致且不超过 128 MiB。

图片通过校验后立即缓存，早于后续模型调用、格式修复和发送。即使禁用了 `read_image` 也会缓存。后续模型请求失败时可复用已完成的图片。缓存写入失败会记录日志，仍会尝试发送。生成图从缓存起保留三天，与收到的图片共用每个会话 30 张、64 MiB 的限制。

生成图带有独立 ID、助手身份、`origin: "generated"` 和 `deliveryStatus`。状态为 `pending`、`sent` 或 `failed`，仅 `sent` 表示确认送达。状态更新不会延长保留时间。文字记忆只记录投递标记、说明和 `imageIds`。启用 `read_image` 后可按 ID 查询，包括重启或上传失败后的图片。缓存不会自动重发图片。

#### 额度

每个 `messager` 的所有会话和重试共用额度。默认**每周 70 张**，按服务器本地时间周一零点重置。使用 `dailyImageGenLimit` 时须省略 `weeklyImageGenLimit`，每天零点重置。即使其中一项为 0，也不能同时指定两项。

用量按天记录在配置目录的 `image-generation/<hash>.usage.json`。哈希包含适配器、服务地址、所选账号和会话 ID 集合。完全相同的配置按相对顺序编号。重启、调整 `chats` 顺序或切换日周额度都会保留用量。旧版按位置命名的文件缺少账号信息，会留在原处。

共享本地配置目录的进程更新用量时会锁定文件。退还额度写入失败时，下次更新会从备份重试。无法保存备份时，进程会暂存在内存中。无法保存预留记录时，会记录警告并继续文字回复。

本地工具在请求 Images API 前预留一次额度，每条回复至多发出一次图像请求。托管工具在每次可生成图片的请求前预留一次，并设置 `max_tool_calls: 1`，同时限制该次响应的其他托管调用。只有确认未调用图像工具时才释放预留额度。结果不明、图片未通过校验或发送失败时不退还。额度耗尽后仍可回复文字。

#### 微信图片投递

先将图片上传至 `POST /v1/accounts/{account}/uploads`，再以新的 `Idempotency-Key` 调用 `POST /sends`，设置 `kind: "image"` 和 `imageQuality: "original"`。agent-wechat 须支持[原图质量](https://thisnick.github.io/agent-wechat/use/quality/)。JPEG 保留原始字节，PNG 转为原分辨率 JPEG。图片说明随后作为独立文字消息发送。通过事件流的 `job.updated` 确认投递，状态不明时不自动重试。

#### 生图日志

在控制台或 `--verbose` 生成的 `chatserver-verbose.log` 中搜索 `image_generation`。每条回复从 1 开始编号，跨模型重试连续计数。日志不包含提示词、参考图 ID、图片内容、凭据和原始错误消息。

| 日志 | 含义 |
| --- | --- |
| `calls=0 request=none` | 回复模型未调用图像工具。 |
| `failed stage=… request=none` | 请求在本地停止，检查参数、参考图、额度或重复调用。 |
| `request=started` | 已发起请求，尚不能确认服务商是否收到。 |
| `failed stage=network` | 收到响应头前失败，可查看 `cause`。 |
| `failed stage=response-missing` | HTTP 状态成功但响应体为空。 |
| `failed stage=response-size` | 包含 Base64 图片和元数据的 JSON 响应过大。 |
| `failed stage=conversion` | 转换失败、超时，或输出文件缺失、为空、超限。 |
| `failed stage=converted-image-validation` | 转换后的图片校验失败。 |
| `failed stage=dimensions` | 尺寸无效或超限，比对 `size` 和请求开始时的 `limit`。 |
| `completed` | 图片通过校验，接下来才会缓存并投递。 |

### 接收语音

用 `model:add` 添加语音识别模型，再将 `stt` 放在 `messager` 和 `filters` 同级。

```json
{
  "messager": { "name": "wechat", "replier": "local/your-model-id" },
  "stt": {
    "type": "model",
    "model": "speech-provider/your-stt-model-id",
    "audioConversionCmd": "ffmpeg -nostdin -y -i {input} -ar 16000 -ac 1 -c:a pcm_s16le {output}"
  },
  "filters": []
}
```

服务商须支持[兼容 OpenAI 的音频转写接口](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create)。向 `POST <baseUrl>/audio/transcriptions` 提交包含 `file` 和 `model` 的多部分表单，读取返回 JSON 的 `text`。使用该服务商的密钥、超时和重试策略，无需支持 Responses API。请明确指定转写模型，并将旧版字符串配置改为上述对象。

仅接受 WAV 的引擎可配置 `audioConversionCmd`。省略时直接上传原音频。请在运行 ChatServer 的机器上安装转换器（示例使用 FFmpeg），加入 PATH 或使用绝对路径。命令在临时目录中运行，`{input}` 和 `{output}` 会替换为生成的文件名，须在 30 秒内输出 WAV。路径含空格时按终端规则加引号，在 JSON 中转义双引号。失败时本轮在转写请求前停止。

语音在回复等待和发言人过滤后、模型过滤和回复前按顺序转写。转写保留发言人、时间和消息 ID，可在后续轮次复用。原始音频不写入文字记忆。未配置 `stt` 时直接忽略语音，不下载音频。

音频按需下载。ChatServer 查询消息媒体列表，发起传输任务，等待素材从 `pending` 变为 `available` 后，通过当前账号的媒体接口下载。详见 [v2 媒体协议](https://github.com/thisnick/agent-wechat/blob/0f4ad16e4a245e3f8a57c0b8b800d304cb425c85/docs/src/content/docs/use/quality.mdx)。服务端解码的 WAV 可直接转写，原始 `audio/silk` 不受支持。音视频、转换后的音频、转写上传和语音合成输出均限制为 **25 MiB**。音频不可用、格式不支持或没有可识别语音时记录后跳过。转写请求失败则停止本轮。

### 语音回复

将下面的 `tts` 字段合并到会话配置，与 `messager`、`filters` 和可选的 `stt` 同级。

```json
{
  "tts": {
    "type": "model",
    "model": "local/your-tts-model-id",
    "options": {
      "voice": "your-provider-voice",
      "speed": 1
    }
  }
}
```

通过模型管理命令注册语音合成模型。服务商须提供兼容 OpenAI 的 `/audio/speech` 接口并返回未压缩 WAV。`options` 默认为 `{}`，可传入 `voice`、`speed`、`instructions` 等。ChatServer 负责设置 `model`、`input`、`response_format`（`wav`）和 `stream_format`（`audio`）。

只有对方明确要求语音回复时才会合成语音。单纯收到语音消息不会触发语音回复。文字长度限制与普通回复相同，首尾各加入随机 **0.5–2 秒**的静音，无需安装 FFmpeg。

语音遵循 30–120 秒的队列节奏。上传 WAV 后通过 `POST /sends` 发送语音，最多等待三分钟获取匹配的 `job.updated` 事件。失败或结果不明时记录日志，不重发或补发文字。失败或关机时会尝试取消未完成的任务。确认送达后只记住朗读文本，不保存音频。修改配置后重启。

### 接收视频

在运行 ChatServer 的机器上安装 `ffmpeg` 和 `ffprobe`，并加入 PATH。视频按需下载，使用 agent-wechat 的 `normal` 播放副本，上限 **25 MiB**。原始文件和缩略图不能代替播放副本。

在回复模型和每个过滤模型上分别设置 `maxVideoFramesPerMinute`，取值为正的安全整数。默认每分钟 **4 帧**，字符串形式的 `replier` 也使用这个默认值。

```json
{
  "chats": [{
    "messager": {
      "name": "wechat",
      "replier": { "model": "provider/reply-model", "maxVideoFramesPerMinute": 4 }
    },
    "filters": [{
      "type": "model",
      "model": "provider/filter-model",
      "maxVideoFramesPerMinute": 1
    }]
  }]
}
```

初始输入和 `read_video` 调用共用该模型的抽帧频率。默认在第 0、15、30、45 秒等位置取样，计划帧数为 `max(1, ceil(durationSeconds * rate / 60))`。帧带有视频 ID、来源消息、发言人和 `videoTimestampSeconds`。修改配置后重启即可。

系统为指令、工具、文字、记忆、转写和普通图片预留空间。如果剩余额度不足，会在抽帧前减少帧数，均匀分布在片段中并设置 `samplingTruncated: true`。先处理较新的视频，无法容纳任何帧时会标注省略。视频帧不占普通图片的四张限额。

默认直接附上视频帧。若模型设置 `supportsImageToolResults: true` 且可使用 `read_video`，初始输入只含视频 ID，调用工具时才下载和抽帧。省略 `timestampSeconds` 或设为 `null` 时按通常频率抽帧。指定从 0 开始且小于视频时长的秒数时，只提取该位置的一帧。

```json
{ "videoId": "video:...", "timestampSeconds": 12.5, "content": "frames", "cursor": null }
```

`durationSeconds` 包含画面结束后的音频时长。抽帧范围由 `visualStartSeconds` 和 `visualEndSeconds` 确定。`both` 请求超出画面范围时仍可返回附近的语音，图像状态为 `frameStatus: "unavailable"`。

#### 视频缓存与限制

启用视觉查询后，视频引用在重启后仍有效。`cachedVideos` 只列出部分标签，记忆中保留的其他视频 ID 也能使用。引用从原消息时间起保留三天，读取不会续期。每个会话最多保留 30 条视频引用，播放文件和转写合计最多 256 MiB，超限先移除最旧的内容。

保存引用不会触发下载。后续拉取时会核对原账号和登录用户名，且要求服务端仍有对应素材。下载后独立缓存播放副本，重启后可继续抽帧。视频字节和传输凭据不会传入模型的 JSON 或文字记忆。

已抽取的帧共用图片缓存，可按 ID 用 `read_image` 查询。帧已淘汰但播放副本仍在时，`read_video` 可以重新抽取。采样帧只能反映对应时刻的画面。视频标签额度与图片标签分开计算。

支持最长 30 分钟、每帧最多 16,777,216 像素的视频。输出帧最长边为 1,024 像素，单个视频的帧合计最多 20 MiB。探测和抽帧共用 60 秒，关机时可取消，结束后清理临时文件。等待下载的重试次数有限，最终仍不可用时可继续处理随附文字。

### 视频转写

配置 `stt` 即可同时启用视频转写。音频切成 **60 秒**一段的 16 kHz 单声道 PCM WAV，每段最多 25 MiB，依次转换和上传。提取音频共用 60 秒，每段可选的 `audioConversionCmd` 另有 30 秒。提取到音轨末尾或遇到空 PCM 数据时停止，保留已识别内容。没有音轨返回 `no_audio`，空音轨返回 `no_speech`。

`read_video.content` 可选 `"frames"`、`"transcript"` 或 `"both"`。省略或设为 `null` 时，已配置 `stt` 则默认两者都取，否则只取帧。仅请求转写时跳过抽帧，仅请求画面时跳过转写。

```json
{ "videoId": "video:...", "content": "transcript", "timestampSeconds": null, "cursor": null }
```

直接附图时，转写位于原消息的 `video.transcript` 中。工具模式下按需转写，返回结构化文本和独立的图片数据。过滤模型和回复模型共用成功结果。画面和音频共用一次下载。

结果包含 `status`、`durationSeconds` 和 `segments`。每段包含 `startSeconds`、`endSeconds`、`text` 和 `timing`。服务商在 `response_format: "json"` 下返回有效时间戳时，系统将其换算到视频时间轴（`segment`）。否则使用音频分块的大致边界（`chunk`），不会推算逐词时间或假定发视频的人就是讲话者。

指定 `timestampSeconds` 时取前后各 **15 秒**内有交集的语音。分块时间可能超出该窗口。每次工具结果或整个初始输入中的视频转写最多 **2,000 个 token**，新视频优先。若 `truncated: true`，继续使用相同视频和时间点，指定 `content: "transcript"`，将 `nextCursor` 作为 `cursor` 传入。初始输入被截断时也可如此续读。旧配置 `contextLimits.videoTranscriptTokens` 已停用。

完整转写、`no_audio` 和 `no_speech` 随视频缓存并沿用其过期规则。修改转写模型、转换命令或提取设置会使缓存失效。状态包括 `disabled`、`no_audio`、`no_speech`、`pending`、`failed` 和 `ready`。转写失败可重试，仍可使用视频帧。单份转写最多 256,000 个字符、4,000 段，保存的 JSON 文件最多 1 MiB。

## 运行机制

请避免多条配置同时监听同一会话，否则可能重复回复。回复间隔按进程控制，无法保证账号不会被封禁。

### 消息队列

每个会话的传入消息在先进先出队列中只占一个位置。每轮最多保留上次成功回复或决定保持沉默后的 30 条最新消息。过滤器拒绝的消息会进入 `ignoredMessages`，只能用来理解后续内容。只有 `messages` 中的请求可以触发回复或被原生引用。过滤期间到达的新消息留到下一轮。处理和发送按顺序执行，间隔为 30–120 秒。

### 事件流

启动时仅请求一次 `GET /v1/accounts/{account}/threads?limit=1`，取出 `asOfEventCursor`。接着使用具有 `read` 权限的令牌连接 `GET /v1/accounts/{account}/events/stream?after=<cursor>`。事件类型位于 SSE 的 JSON 数据中。收到 `message.committed` 后，按 `data.messageId` 读取 `GET /v1/accounts/{account}/messages/{id}`，并使用 `data.threadId` 识别会话。

游标按十进制字符串保存，避免超过 JavaScript 安全整数范围。消息读取并分发或明确跳过后才推进游标，无需向服务端确认。已删除的消息（404 或 410）记录后跳过。临时错误和授权错误保留重放机会。每 15 秒的心跳可维持空闲连接。默认 `message` 事件内未知的类型在安全处理后推进游标，其他命名事件通常忽略。`event: error` 会触发游标过期处理或重连。

### 实时消息

只接收启动后的新事件，不翻页拉取聊天记录。`createdAt` 早于启动时间或缺少时间的消息会跳过并记住其 ID。时间相同的消息仍分别处理。连续到达的消息可合并到同一轮上下文中。自己的消息只作为背景。在生成答案、排队等待发送或上传首个媒体文件期间手动回复，会使待发送的答案失效。

已处理的游标不会倒退，近期消息 ID 还会在内存中短暂保留。停止、重置或切换身份时清空。发生 `event_cursor_expired` 时重新查询最新游标，跳过过期期间的消息。普通重连从上次处理的位置恢复，并对重放事件去重。

### 接收媒体

支持文字、图片、视频帧和可选的语音转写。跳过表情包和文件。直接附图时每轮最多四张新图片，每张最多 5 MiB，优先保留较新的图片。模型须支持图片输入。媒体仍在准备时会有限次重试，不可用时明确标记。

启用 `read_image` 后，收到的图片可保存到会话记忆旁的 `<conversation-hash>.images.json`。本地图片编辑也会启用持久缓存。`cachedImages` 包含近期标签，记忆里保存的旧 ID 仍可用于查找。查询限于当前账号和会话，重启后仍有效。收到的图片从原消息时间起保留三天，读取不续期。启动时及之后每小时清理，过期后即使尚未清理也无法再读取。每个会话最多 30 张、64 MiB，超限先淘汰最早的图片。

### 回复和记忆

一般回复一两句，目标 150 个 token，硬上限 200 个 token。过长文字在本地截短，按要求保留引用。回复 JSON 或记忆更新格式有误时会完整记录，并在关闭工具的情况下尝试修复一次。再次失败则停止发送。

即使回复模型选择沉默，也会保存它提出的记忆更新。过滤器拒绝时不调用回复模型，也不更新记忆。图片数据单独缓存，不计入[文字记忆额度](#用量与会话记忆)。

### 默认工具

默认启用 `web_search`（DuckDuckGo）、`read_url`、`calculate`、`current_time`、`read_image` 和 `read_video`。配置专用图片或音乐模型后还会默认启用对应的 `image_generation` 或 `music_generation`。模型须支持 Responses API 函数调用。网页阅读支持公开 HTTP(S) 文本、HTML 和 JSON，不支持 PDF 和需登录的页面。托管工具默认关闭。

### 账号隔离

服务端账号 ID 和当前登录的 `ownUsername` 分别记录。回复和媒体加载均绑定发起时的两个值，每次请求后重新核对。切换账号后，不会继续投递旧账号的回复或载入其附件。队列、记忆和缓存按同一组身份信息隔离。旧版只有账号 ID 的缓存不会自动迁移到具名登录。

### 断线重连与状态查询

事件流关闭、空闲超时或失败时，从 `reconnectIntervalMs` 开始按指数退避重连，等待时间设有上限。收到心跳或数据块会重置空闲计时，成功处理事件后才重置退避时间。重试时会重新核对账号和登录用户名，身份变化后从新账号的最新游标开始。`/status` 可查看最近分发的事件、事件流活动、连续失败次数及最近错误。模型临时错误最多重试三次，间隔十秒。

`POST /sends` 若已返回最终结果，立即处理。否则文字等待 `send.updated`，媒体等待 `job.updated`。登记待确认消息后及每次重连时会查询一次 `GET /sends/{id}` 或 `GET /jobs/{id}`，无需定时轮询。文字和媒体分别确认。发送失败或结果不明时不会自动重发，以免重复投递。

### 排查消息延迟

```sh
npm start -- --verbose --config_dir ./chatserver-config
```

`--verbose` 会将 UTC 时间和处理决定追加到配置目录的 `chatserver-verbose.log`，控制台会显示完整路径。先找到对应时间附近的 `wechat message.committed`，按 `cursor` 找到 `reading`，再按 `message` 短标签跟踪 `received` 和 `processing`。`firstChar` 按顺序显示消息的第一个可见字符。过滤器按配置顺序从 1 开始编号。

| 日志 | 含义 |
| --- | --- |
| `sourceToEventMs` | 从消息保存到 agent-wechat 记录事件的时间。此阶段 ChatServer 尚未收到事件。 |
| `eventAgeMs` | ChatServer 处理时事件已存在的时间。检查重连、较早的慢请求和流缓冲。时钟偏差会影响前两项。 |
| `frames=0` | 收到心跳或部分数据，还没有完整事件。 |
| `checkpoint` | 已处理或跳过该事件，队列中可能仍有待处理任务。 |
| `waiting for reply slot` | 共享队列仍需等待 `waitMs`，前面也可能有其他会话。 |
| `outcome=denied` | 过滤器拒绝回复，消息仅作为后续上下文。 |
| `replier decision=silent` | 回复模型选择沉默，这批消息移出缓冲区。 |

详细日志包含首字符和活动时间，省略其余正文、显示名和令牌。会话及消息短标签在重启后改变。排查完毕后去掉 `--verbose` 并重启，停止追加日志。

## 开发

运行限制和默认值集中在 [src/limit.ts](https://github.com/xisui-PA/ChatServer/blob/main/src/limit.ts) 中。

```bash
npm run dev
npm run typecheck
npm run lint
npm test
npm run build
```

`.vscode/` 提供调试配置和构建任务。运行 `npm link` 后可直接使用 `chatserver` 和 `chatserver-models`。

主要入口包括[服务端](https://github.com/xisui-PA/ChatServer/blob/main/src/server.ts)、[配置](https://github.com/xisui-PA/ChatServer/blob/main/src/config.ts)、[消息适配器](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/interface.ts)、[过滤器](https://github.com/xisui-PA/ChatServer/blob/main/src/filters/interface.ts)、[回复器](https://github.com/xisui-PA/ChatServer/blob/main/src/repliers/interface.ts)和[工具](https://github.com/xisui-PA/ChatServer/blob/main/src/tools/interface.ts)。加载配置前，请在相应的注册表中注册自定义实现。
