<h1 align="center">
  <img src="docs/chatserver.png" width="96" height="96" alt="">
  <br>
  ChatServer
</h1>

<p align="center">
  <strong>A bridge between chat apps and large language models.</strong>
</p>

<p align="center">
  <a href="https://github.com/xisui-PA/ChatServer/actions/workflows/build.yml"><img alt="Build" src="https://github.com/xisui-PA/ChatServer/actions/workflows/build.yml/badge.svg?branch=main"></a>
  <a href="package.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-16835d"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
  <br>
  <a href="#quick-start">WeChat quick start</a> · <a href="docs/reference.md">Reference</a> · <a href="#troubleshooting">Troubleshooting</a> · <a href="#development">Development</a>
</p>

ChatServer is designed to connect any chat app to a large language model (LLM)
through an adapter. Each adapter handles sending and receiving messages for one
platform. ChatServer handles filtering, conversation memory, and reply generation.

**WeChat is currently the only supported chat app.** Its adapter supports direct
messages and group chats through [agent-wechat](https://github.com/thisnick/agent-wechat/tree/v2.1.0).
It uses outbound connections only, so ChatServer needs no listening port.

| What you can do | How it works |
| --- | --- |
| [Choose when to reply](docs/reference.md#filters) | Limit the bot to specific chats, ignore senders, or let a model decide which messages need an answer. |
| [Personalize conversations](docs/reference.md#persona) | Set a tone, add background about people and groups, and choose how long to keep [memory](docs/reference.md#token-usage-and-conversation-memory). |
| [Work with media](docs/reference.md#media) | Inspect photos, sample video frames, transcribe speech, or send a voice reply on request. |
| [Generate music](docs/reference.md#music-generation) | Configure and test an mlx-serve music model. |
| [Generate and edit images](docs/reference.md#image-generation-and-editing) | Use a dedicated image model or a hosted tool, with a daily or weekly allowance. |
| [Connect tools](docs/reference.md#tools) | Enable web search, page reading, calculations, time lookups, or tools hosted by your provider. |

## Quick start

This guide connects one WeChat conversation to a model of your choice.

### 1. Check prerequisites

- **Node.js** 22.22.2 or later in the 22.x series, or 24.15.0 and above.
- **agent-wechat 2.1.0+** running with WeChat signed in and a bearer token with
  `read`, `send`, and `media` permissions for the account.
- **A chat model** with a Responses API endpoint and its own API key. ChatServer
  stores the key in macOS Keychain, Linux Secret Service (`secret-tool`), or
  Windows Credential Manager (PowerShell module `CredentialManager`).

### 2. Install and add a model

```bash
git clone https://github.com/xisui-PA/ChatServer.git
cd ChatServer
npm ci
npm run model:add -- --config_dir ./chatserver-config
```

`npm ci` builds both command-line tools automatically. In the setup wizard,
choose a provider, enter its API base URL and key, then select or enter the model
ID. Copy the **Config reference** printed at the end, such as `local/your-model-id`.

For a local model server, try a full hostname such as `http://llm-host.local:1234/v1`.
If it ignores API keys, enter a nonempty placeholder such as `local`.

### 3. Choose one conversation

Create `chatserver-config/config.json` in the directory the wizard created.
This example limits replies to one conversation and disables tools.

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

| Replace | Where to find the value |
| --- | --- |
| `local/your-model-id` | The wizard's config reference, using the model ID. |
| `http://127.0.0.1:6174` | Your agent-wechat server address. A trailing `/v1` is optional. |
| `your-account-id` | The account ID from `GET /v1/accounts` on agent-wechat. Omit `accountId` if the token sees only one signed-in account. |
| `wxid_example` | A thread ID from `GET /v1/accounts/{account}/threads`. Use a contact username or a group ID ending in `@chatroom`. |

> [!IMPORTANT]
> Omitting `chatIds` monitors **all chats**. Keep the list explicit while testing.
> Keep `chatserver-config/` out of version control. It can contain private messages and media.

### 4. Check the configuration and start

Preview the resolved settings without connecting to WeChat.

```bash
npm start -- --config_dir ./chatserver-config --print-config
```

Set the **agent-wechat bearer token** in the same terminal you use to start the server.
Keep the model API key separate.

**macOS and Linux**

```bash
export AGENT_WECHAT_TOKEN='your-agent-wechat-token'
npm start -- --config_dir ./chatserver-config
```

**Windows PowerShell**

```powershell
$env:AGENT_WECHAT_TOKEN = 'your-agent-wechat-token'
npm start -- --config_dir ./chatserver-config
```

Send a **new message from another account** in the selected chat. Try asking
“What is the capital of France?” ChatServer skips messages from before startup.
It waits **30–120 seconds** before processing the first reply and works through
the queue one conversation at a time. With `filters: []`, the model can choose
to stay silent. Press `Ctrl+C` to stop.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| No reply | Confirm the account and thread IDs, then [trace the message](docs/reference.md#diagnosing-delayed-wechat-messages) with `--verbose`. |
| Model missing or unreachable | Use [the model CLI](docs/reference.md#model-commands) with the same `--config_dir`. Config files use the model ID, while `--name` selects its CLI alias. |
| Tools unavailable | The example sets `localTools` and `apiTools` to `[]`. Omit `localTools` to enable the built-ins. Hosted tools require explicit selection. |
| Duplicate replies | Check for overlapping `chats` entries or multiple processes watching the same conversation. |

[Configuration reference](docs/reference.md#configuration) · [WeChat options](docs/reference.md#wechat-options) · [Runtime behavior](docs/reference.md#runtime-behavior) · [Config schema](schemas/config.schema.json) · [Models schema](schemas/models.schema.json)

## Development

To add support for another chat app, implement the TypeScript
[`MessagerAdapter` interface](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/interface.ts) and register the adapter
with [`registerMessager`](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/registry.ts). See the
[WeChat adapter](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/wechat.ts) for an example.

```bash
npm run dev
npm run typecheck
npm run lint
npm test
npm run build
```

`npm run dev` reloads on changes. `npm run build` bundles the server and model CLI
into `dist/`. Run `npm link` to use `chatserver` and `chatserver-models` directly.

See the [server](https://github.com/xisui-PA/ChatServer/blob/main/src/server.ts), [runtime limits](https://github.com/xisui-PA/ChatServer/blob/main/src/limit.ts), and
[extension points](docs/reference.md#development). Released under the [MIT License](LICENSE).
