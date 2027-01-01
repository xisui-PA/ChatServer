<h1 align="center">
  <img src="docs/chatserver.png" width="96" height="96" alt="">
  <br>
  ChatServer
</h1>

<p align="center">
  <strong>连接聊天应用与大语言模型的通用桥梁。</strong>
</p>

<p align="center">
  <a href="https://github.com/xisui-PA/ChatServer/actions/workflows/build.yml"><img alt="Build" src="https://github.com/xisui-PA/ChatServer/actions/workflows/build.yml/badge.svg?branch=main"></a>
  <a href="package.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-16835d"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
  <br>
  <a href="#快速上手">微信接入指南</a> · <a href="docs/reference.zh-CN.md">使用手册</a> · <a href="#常见问题">常见问题</a> · <a href="#开发">开发</a>
</p>

ChatServer 旨在通过适配器将任意聊天应用接入大语言模型（LLM）。各平台的适配器负责收发消息，ChatServer 统一负责过滤消息、管理会话记忆和生成回复。

**目前仅支持微信。** 微信适配器通过 [agent-wechat](https://github.com/thisnick/agent-wechat/tree/v2.1.0) 支持私聊和群聊。所有连接均由适配器主动发起，ChatServer 无需开放监听端口。

| 功能 | 用法 |
| --- | --- |
| [控制回复时机](docs/reference.zh-CN.md#过滤器) | 指定要监听的会话、忽略特定发言人，或让模型判断哪些消息需要回复。 |
| [定制回复风格](docs/reference.zh-CN.md#角色设定) | 设置语气，补充好友和群聊的背景信息，选择[记忆保留方式](docs/reference.zh-CN.md#用量与会话记忆)。 |
| [处理多媒体消息](docs/reference.zh-CN.md#多媒体消息) | 查看图片、抽取视频帧、转写语音，或按对方要求发送语音回复。 |
| [生成音乐](docs/reference.zh-CN.md#生成音乐) | 配置并测试 mlx-serve 音乐模型。 |
| [生成和编辑图片](docs/reference.zh-CN.md#生成和编辑图片) | 选用专门的图像模型或服务商托管的工具，设置每日或每周额度。 |
| [调用工具](docs/reference.zh-CN.md#工具) | 启用网页搜索、网页阅读、计算、时间查询或服务商托管的工具。 |

## 快速上手

下面以微信为例，将一个会话接入你选择的模型。

### 1. 准备运行环境

- **Node.js** 22.x 系列需 22.22.2 及以上，也可用 24.15.0 或更高版本。
- **agent-wechat 2.1.0 或更高版本**。先启动服务并登录微信，为该账号创建具有 `read`、`send` 和 `media` 权限的 Bearer 令牌。
- **兼容 Responses API 的对话模型**及其 API 密钥。ChatServer 使用 macOS 钥匙串、Linux Secret Service（`secret-tool`）或 Windows 凭据管理器（需安装 PowerShell 模块 `CredentialManager`）保存密钥。

### 2. 安装并添加模型

```bash
git clone https://github.com/xisui-PA/ChatServer.git
cd ChatServer
npm ci
npm run model:add -- --config_dir ./chatserver-config
```

`npm ci` 会自动构建两个命令行工具。按向导提示选择服务商，输入 API 基础地址和密钥，再选择或输入模型 ID。复制最后输出的 **Config reference**，例如 `local/your-model-id`。

如果使用局域网内的模型服务，建议填写完整主机名，例如 `http://llm-host.local:1234/v1`。如果服务不校验密钥，可填入 `local` 等非空字符串。

### 3. 选择一个会话

在向导创建的目录下新建 `chatserver-config/config.json`。这个示例只监听一个会话，并关闭所有工具。

```json
{
  "chats": [
    {
      "messager": {
        "name": "wechat",
        "replier": "local/your-model-id",
        "localTools": [],
        "apiTools": [],
        "options": {
          "baseUrl": "http://127.0.0.1:6174",
          "accountId": "your-account-id",
          "chatIds": ["wxid_example"]
        }
      },
      "filters": []
    }
  ]
}
```

| 要替换的值 | 获取方式 |
| --- | --- |
| `local/your-model-id` | 填写向导输出的模型引用，其中包含模型 ID。 |
| `http://127.0.0.1:6174` | 填写 agent-wechat 服务地址，末尾的 `/v1` 可省略。 |
| `your-account-id` | 调用 agent-wechat 的 `GET /v1/accounts` 获取账号 ID。如果令牌只能访问一个已登录的账号，可省略 `accountId`。 |
| `wxid_example` | 调用 `GET /v1/accounts/{account}/threads` 获取会话 ID。私聊使用联系人用户名，群聊使用以 `@chatroom` 结尾的群 ID。 |

> [!IMPORTANT]
> 省略 `chatIds` 会监听**所有会话**。测试时建议明确列出会话 ID。
> `chatserver-config/` 可能包含私人消息和媒体文件，请勿将其提交到版本库。

### 4. 检查配置并启动

先查看解析后的配置。此命令不会连接微信。

```bash
npm start -- --config_dir ./chatserver-config --print-config
```

在启动服务的终端里设置 **agent-wechat 的 Bearer 令牌**。模型服务的 API 密钥需要单独配置。

**macOS 和 Linux**

```bash
export AGENT_WECHAT_TOKEN='your-agent-wechat-token'
npm start -- --config_dir ./chatserver-config
```

**Windows PowerShell**

```powershell
$env:AGENT_WECHAT_TOKEN = 'your-agent-wechat-token'
npm start -- --config_dir ./chatserver-config
```

用**另一个微信账号**在指定会话中发一条新消息，例如“法国的首都是哪里？”。ChatServer 会跳过启动前的消息，首次回复前也会随机等待 **30–120 秒**，然后按队列顺序逐个处理会话。使用 `filters: []` 时，模型可以选择不回复。按 `Ctrl+C` 停止服务。

## 常见问题

| 现象 | 排查方法 |
| --- | --- |
| 没有回复 | 核对账号和会话 ID，再用 `--verbose` [跟踪消息处理过程](docs/reference.zh-CN.md#排查消息延迟)。 |
| 找不到模型或连接失败 | 使用[模型管理命令](docs/reference.zh-CN.md#模型管理命令)，确保 `--config_dir` 指向同一目录。配置文件使用模型 ID，命令行的 `--name` 使用别名。 |
| 模型无法调用工具 | 示例将 `localTools` 和 `apiTools` 都设为 `[]`。省略 `localTools` 即可启用内置工具，托管工具需显式指定。 |
| 收到重复回复 | 检查多个 `chats` 配置项或多个进程是否同时监听了同一个会话。 |

[配置说明](docs/reference.zh-CN.md#配置) · [微信选项](docs/reference.zh-CN.md#微信选项) · [运行机制](docs/reference.zh-CN.md#运行机制) · [配置文件 Schema](schemas/config.schema.json) · [模型文件 Schema](schemas/models.schema.json)

## 开发

要支持其他聊天应用，请实现 TypeScript 接口 [`MessagerAdapter`](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/interface.ts)，再用 [`registerMessager`](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/registry.ts) 注册适配器。具体实现可参考[微信适配器](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/wechat.ts)。

```bash
npm run dev
npm run typecheck
npm run lint
npm test
npm run build
```

`npm run dev` 会在代码变更后自动重启。`npm run build` 将服务端和模型管理工具打包到 `dist/`。运行 `npm link` 后即可直接使用 `chatserver` 和 `chatserver-models`。

参见[服务端入口](https://github.com/xisui-PA/ChatServer/blob/main/src/server.ts)、[运行限制](https://github.com/xisui-PA/ChatServer/blob/main/src/limit.ts)和[扩展接口](docs/reference.zh-CN.md#开发)。项目采用 [MIT 许可证](LICENSE)。
