# ChatServer reference

[← Quick start](../README.md#quick-start) · **English** · [简体中文](reference.zh-CN.md)

| Topic | Jump to |
| --- | --- |
| [Configuration](#configuration) | [Chat settings](#chat-settings) · [Scheduled tasks](#scheduled-tasks) · [WeChat options](#wechat-options) · [Filters](#filters) · [Quotes](#wechat-quoted-replies) |
| [Conversation](#persona) | [Background context](#background-context) · [Memory](#token-usage-and-conversation-memory) · [Tools](#tools) |
| [Models](#models) | [Commands](#model-commands) · [Speech tests](#test-speech-models) · [Image tests](#test-image-models) |
| [Media](#media) | [Music](#music-generation) · [Images](#image-generation-and-editing) · [Voice input](#incoming-voice) · [Voice replies](#voice-replies-tts) · [Video](#incoming-videos) · [Transcription](#video-transcription) |
| [Runtime](#runtime-behavior) | [Message delays](#diagnosing-delayed-wechat-messages) · [Reconnects](#reconnect-and-status) · [Development](#development) |

## Configuration

Use the same config directory for the server and model commands. Select it with
`--config_dir <directory>` (`-c`) or `CHATSERVER_CONFIG_DIR`. An explicitly selected
directory must contain `config.json` before starting the server. Without an
explicit directory, the server creates a default `{ "chats": [] }` on first run.

| Platform | Default directory |
| --- | --- |
| macOS | `~/Library/Application Support/chatserver` |
| Linux | `$XDG_CONFIG_HOME/chatserver` or `~/.config/chatserver` |
| Windows | `%APPDATA%\chatserver` |

The directory contains `config.json`, `models.json`, optional ignore/token files,
optional `<messager_name>_context` files, and automatically managed `conversations/`
memory and image-cache files. An empty `chats` array
runs no adapters.

For editor completion and validation, add `$schema` pointing to
[schemas/config.schema.json](../schemas/config.schema.json) or
[schemas/models.schema.json](../schemas/models.schema.json) in the corresponding
file. For example: `"$schema": "file:///absolute/path/to/ChatServer/schemas/config.schema.json"`.
Encode spaces in file URLs as `%20`.

Inspect configuration without starting adapters:

```bash
npm start -- --config_dir ./chatserver-config --print-config
```

### Chat settings

Each entry in `chats` requires `messager`. The other fields are optional.

| Field | Meaning |
| --- | --- |
| `messager.name` | Adapter name; currently `wechat` |
| `messager.replier` | `<provider>/<model id>` from `models.json`, or `{ "model": "provider/model-id", "maxVideoFramesPerMinute": 4 }`; use the actual model ID, not its CLI alias |
| `messager.memoryTokenLimit` | Exact per-conversation budget for notes and confirmed replies, overriding the startup preset |
| `messager.persona` | Optional replier identity, tone, and conversational style |
| `messager.mainAccount` | Optional exact sender ID allowed to query `/status` in a direct chat |
| `messager.tasks` | Optional [scheduled prompts](#scheduled-tasks) for individual chats. Omit or use `[]` to disable. |
| `messager.localTools` | Local tool names or `{ "type": "name" }` objects. Omit for the default tools, including `image_generation` and `music_generation` when their respective models are configured. Use `[]` to disable local tools. |
| `messager.apiTools` | Hosted tool type strings or definition objects; omitted or `[]` enables none |
| `messager.imageWidthLimit` | Maximum generated image width in pixels, defaulting to 1920 / 2560 / 3840 for low / high / xhigh |
| `messager.imageHeightLimit` | Maximum generated image height in pixels, defaulting to 1088 / 1440 / 2160 for low / high / xhigh |
| `messager.weeklyImageGenLimit` | Weekly image generation allowance shared across conversations. Defaults to `70` when neither limit is set. Set to `0` to disable generation. |
| `messager.dailyImageGenLimit` | Daily allowance in place of the weekly limit. Set to `0` to disable generation. |
| `messager.options` | Adapter settings below |
| `filters` | Ordered filters; omitted or `[]` skips filtering |
| `stt` | Optional object with `type: "model"`, required `model`, and optional `audioConversionCmd`; omitted disables voice input and video transcription |
| `tts` | Optional `{ "type": "model", "model": "provider/model-id", "options": { ... } }` for explicitly requested voice replies |
| `music` | Optional dedicated model for the local [music_generation](#music-generation) tool. Requires `type: "model"` and a `model` reference from `models.json`. |
| `music.maxEditRefs` | Reserved for reference audio. ChatServer accepts nonnegative integers and silently ignores this setting with mlx-serve. |
| `music.randomSeed` | Set to `true` to send a fresh random seed for each request. Defaults to `false`, which omits `seed`. |
| `music.audioConversionCmd` | Optional trusted command to convert the returned audio to WAV before delivery. Requires `{input}` and `{output}`. |
| `imageGen` | Optional dedicated model for the local `image_generation` tool. Requires `type: "model"` and a `model` reference from `models.json`. Takes precedence over hosted generation. |
| `imageGen.maxEditRefs` | Maximum number of reference images per local edit, including the image being edited. Set to `0` for generation only. Omit for no application limit. |
| `imageGen.preferredFormat` | Optional `"png"` or `"jpeg"` preference for dedicated generation and editing. Omit to use the provider's default. |
| `imageGen.randomSeed` | Set to `true` to send an independent random seed for each generation and edit. Defaults to `false`, which omits `seed`. |
| `imageGen.imageConversionCmd` | Optional local command that converts every result from the dedicated model before caching or delivery. Requires `{input}` and `{output}`. |

### Scheduled tasks

Add `tasks` inside `messager` and restart ChatServer. This example checks the
chat daily at 21:00 server time and queues a summary if the chat has been
quiet for more than three hours.

```json
{
  "name": "wechat",
  "replier": "provider/model-id",
  "options": { "chatIds": ["12345@chatroom"] },
  "tasks": [
    {
      "name": "Daily summary",
      "chatId": "12345@chatroom",
      "prompt": "Summarize today's decisions and open questions. Stay silent if there is nothing to report.",
      "cron": "0 21 * * *",
      "silentChatOnly": 3
    }
  ]
}
```

Each task requires `name`, `chatId`, `prompt` and `cron`. `name` identifies
the task in logs. `chatId` is the exact destination thread ID. If you
restrict incoming messages with
`options.chatIds`, include that ID to collect context. A task can still send to
its configured destination even when the thread is not monitored.

`silentChatOnly` is optional. Omit it or set it to `0` to run regardless of
activity. A positive number sets the required hours of silence, so `0.5` means
30 minutes. In the example, a message at 18:00 or later skips that evening's
run. ChatServer measures silence from the scheduled time even if the cron
callback runs late. It checks before queuing the task for delivery. A skipped
task waits until its next scheduled time.

Incoming and outgoing messages count, including ignored senders, manual
messages and confirmed bot replies. For a positive threshold, if recent
activity is not already known, ChatServer checks the
[WeChat thread preview](https://thisnick.github.io/agent-wechat/reference/http/threads/)
for activity before startup or outside the monitored chats. An empty chat
qualifies. If the adapter lacks `getLastMessageTime` or cannot verify silence,
ChatServer skips the task. The console logs each run or skip with its task name, chat ID
and the reason for any skip.

The replier follows `prompt` using that chat's available memory and recent
buffered messages. It cannot retrieve a full day's transcript. Sender
exclusions still apply. Tasks skip inbound reply decisions and leave pending
messages for normal processing.

`cron` uses minute, hour, day of month, month and day of week, with optional
seconds first. Schedules use the server's local timezone. The model receives
the original local run time and timezone so that “today” still means the
scheduled day if processing crosses midnight. The `current_time` tool also
defaults to server-local time. It accepts an explicit timezone such as `UTC`.

ChatServer uses the timezone of the operating system or container where it
runs. This can differ from the timezone on your WeChat device. For example,
on a server set to UTC, `0 21 * * *` runs at 21:00 UTC. To keep the same local
schedule across deployments, set the `TZ` environment variable before starting
ChatServer, for example `TZ=America/Los_Angeles`. The same timezone applies to
chat and memory timestamps shown to the model.

Tasks use the normal delivery queue and 30–120 second pacing. Pending media
can defer a task for up to two retries, queued after 30 and 60 seconds.
Overlapping triggers and runs missed while offline are skipped. WeChat checks
the queued login against the daemon before reading chat context and before
sending. If the login has changed or cannot be verified, the run stops.

### WeChat options

| Option | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:6174` | agent-wechat server root; a trailing `/v1` is also accepted |
| `accountId` | single authenticated account | Daemon account ID from `GET /v1/accounts` (not a WeChat username); omit only when exactly one authenticated account is visible |
| `tokenEnv` | `AGENT_WECHAT_TOKEN` | Environment variable containing the bearer token |
| `tokenFile` | unset | Token file used when the environment token is absent; relative to the config directory |
| `chatIds` | all chats | Exact conversation IDs to monitor; `[]` monitors none except `mainAccount`, if configured |
| `reconnectIntervalMs` | `60000` | Base delay before reconnecting the event stream; consecutive failures back off exponentially up to a bounded cap |
| `timeoutMs` | `30000` | Per-request API timeout, and the deadline for opening the event stream or waiting on its next chunk or heartbeat |

Tokens are read at startup and need the `read`, `send`, and `media` scopes for the
selected account. Group IDs typically end in `@chatroom`.
`mainAccount`, when set, is monitored even if omitted from `chatIds`.

### Chat commands

Send a command as a message on its own. Both commands wait five seconds before
processing, independently of the normal reply queue. Generation and delivery
take additional time. The console logs the command, sender, chat and whether
the request was queued, ignored or skipped.

- `/sum` asks the reply model to summarize the two most recent topics in the
  same chat. Requests from ignored senders and the signed-in account receive
  no reply and leave the cooldown unchanged. The first accepted request starts
  a ten-minute cooldown shared by everyone in that chat. Further requests
  during that time receive no reply. Restarting the server resets the cooldown.
- `/status` returns local queue, delivery, event-stream and error information
  only to `mainAccount` in a direct chat. It makes no model call and has no
  ten-minute cooldown. Other senders and group status requests are ignored.

Summaries use saved notes and confirmed replies from the chat, with the
configured background context for interpretation. Pending messages are
excluded, so very recent topics may be missing. Commands and their replies
stay out of the conversation buffer, notes and reply history. If someone
sends `/sum` between two pending messages, the next ordinary turn still
receives those two messages together.

ChatServer starts matching WeChat command replies when it submits the send
request, after waiting for earlier deliveries and verifying the login.
It keeps up to 2,000 reply fingerprints and 2,000 matched message ID hashes
in memory. If several pipelines receive the same message in the same chat
and login, each skips it. For a new message ID, ChatServer compares the
chat, login, text and original message time, allowing ten minutes of clock skew.
If identical replies fit multiple sends, the server can revise earlier
matches as more replies arrive. Each send can suppress only one reply.
If the original message time is missing or invalid, it uses the time of receipt.
An uncertain send keeps its fingerprint because the reply may still arrive.
If WeChat supplied a send ID, a matching cancellation or failure event
removes the fingerprint even after a timeout. A manual message with
identical text in that time window can be mistaken for an outstanding reply.

### Filters

Use this array as the value of `filters` in the [quick start](../README.md#quick-start).

```json
[
  { "type": "ignore" },
  {
    "type": "model",
    "model": "local/your-model-id",
    "options": { "instructions": "Choose allowed for questions, denied for advertisements, and optional otherwise." }
  }
]
```

`ignore` (alias `ignore-sender`) reads `wechat_ignore` in the config directory:
one sender ID per line or comma-separated, with `#` comments. Changes reload
without restarting. Use `options.file` for a different file or `options.senderIds`
for an inline list. Ignored messages are removed before models see them.
When a reply quotes an ignored sender, ChatServer keeps the new comment and
removes the quoted excerpt and image, including copies in adapter metadata,
if the quoted sender ID is available. Cache lookups check exact sender IDs
before shortening labels for the model. Ignoring either the person who posted
a quote or its original author hides the quoted image. These checks also apply
to cached video, frames and transcripts. While an ignore list is active,
legacy images missing the posting identity and videos with truncated sender
IDs stay hidden until the original message restores the missing information.
Filtering does not delete cached media or extend its lifetime.

Use `options.instructions` for decision criteria only. ChatServer asks for one
lowercase word. `allowed` requires a reply, `denied` blocks it, and `optional`
passes the decision to the next filter or the replier. Invalid output fails
closed. Filter models have
thinking disabled (`reasoning.effort: none`); choose a provider that supports that
setting. With visual lookup enabled for the pipeline, model filters can use
`read_image` and, for retained videos, `read_video`; they receive no other local or hosted tools.

### WeChat quoted replies

ChatServer passes [incoming quotes](https://thisnick.github.io/agent-wechat/how-it-works/message-types/#quotes)
to model filters and the replier as a separate `quote` object alongside the
sender's comment. It includes the quoted author, message type and availability.
Embedded text, link details and readable summary fields share one excerpt
budget. When space is tight, ChatServer shortens excerpts before dropping
earlier comments and gives newer excerpts priority. Quoted images use the
reply's own media route and the usual image
limits. If the quoted sender ID is missing, the image label uses `unknown`
and keeps any supplied display name. Missing or recalled content stays hidden.
ChatServer does not fetch older messages to reconstruct a quote.

The replier can set `quoteMessageId` to one visible message ID marked
`canQuote: true`. The adapter resolves that ID to the original WeChat message
and server IDs for a [native quoted reply](https://thisnick.github.io/agent-wechat/use/send/#quote-a-message)
in the same chat. Invalid selections are ignored. Quotes apply to text and
separately sent image captions. Voice and image-only sends remain unchanged.
If the daemon rejects a quoted send, ChatServer logs the failure without
automatically resending the message.

### Persona

The `messager.persona` setting accepts a nonempty string with one or more sentences.
For example: `"You are a warm, lightly humorous friend. Give practical photography advice. Keep your tone relaxed."`
Use `\n` within the JSON string to separate paragraphs; sentence breaks and newlines
are preserved in the prompt.
Omitting it keeps the default helpful assistant. It affects only the replier;
reply-length, citation, tool, JSON, and memory rules still apply. Restart the server
after changing this setting.

### Background context

Optionally create `<config_dir>/<messager_name>_context` yourself, for example
`chatserver-config/wechat_context`. Use plain UTF-8 text describing friends or
channels, with their IDs to identify which background applies:

```text
Friend wxid_alice: Alice is learning photography and prefers brief, practical tips.
Channel 123456@chatroom: A photography club discussing weekend outings.
```

Model inputs include a sender's WeChat display name when available, preferring a
group member's chatroom nickname, then the friend remark or contact name, then the
WeChat-wide nickname. Replies prefer that name when referring to a person. Stable
wxids still identify speakers and control `mainAccount`, ignore rules, and
delivery; names are never used for those checks. Names may change or be shared;
use wxids in background entries to keep them unambiguous.

The background is included in model filter and replier inputs. It is shared by
pipelines with the same messager name and re-read for each processed turn, so
edits apply without restarting. Up to 2,000 / 4,000 / 8,000 tokens (low / high / xhigh) are included separately from
the message snapshot budget. ChatServer marks longer context as truncated. Missing or empty
files add no context, and ChatServer never creates them. Read failures log a warning
and continue without background. Context is not sent to the STT model or saved as
conversation memory.

### Token usage and conversation memory

Set `tokenUsageMode` at the top level of `config.json`. If you omit it, ChatServer
uses **high** even for existing configs. Restart ChatServer to apply changes.
Use `--print-config` to inspect the resolved sizes without starting the server.

| Mode | Recent snapshot | Context file | Default memory | Combined text |
| --- | ---: | ---: | ---: | ---: |
| `low` | 8,000 | 2,000 | 1,000 | 11,000 |
| `high` | 16,000 | 4,000 | 180,000 | 200,000 |
| `xhigh` | 32,000 | 8,000 | 760,000 | 800,000 |

Memory gets 90% of the combined text allowance in `high` and 95% in `xhigh`.
The snapshot includes metadata and cached media labels. ChatServer sends only
the memory that exists, so short conversations use less than the allowance.
Message and image counts, video sampling rates, the 2,048-token estimate per
image and reply lengths stay fixed.

| Additional limits in tokens | Low | High | Xhigh |
| --- | ---: | ---: | ---: |
| Single typed message | 2,000 | 4,000 | 8,000 |
| Voice transcript per message | 2,000 | 2,000 | 2,000 |
| Single proposed memory note | 300 | 1,000 | 2,000 |
| Single local tool result | 8,000 | 12,000 | 16,000 |
| Video transcripts per initial input or tool response | 2,000 | 2,000 | 2,000 |
| Cached labels for each media type | 1,000 | 2,000 | 4,000 |

**All modes share the same ceilings.** Each field in `contextLimits` accepts
overrides up to its `xhigh` value. The full request ceiling is 1,000,000 tokens
across all modes. When `xhigh` uses its entire 800,000-token text allowance,
200,000 tokens remain for instructions, tool definitions and history, video
transcripts, images and JSON overhead. Your provider may enforce a smaller
context window. Set `contextLimits.modelInputTokens` to match that limit.

At startup ChatServer subtracts the snapshot and messager context budgets,
2,000 tokens for video transcripts and 4,096 tokens for instructions, tool
definitions and JSON wrapping from the input cap. The remaining space limits
memory. For example, a 64,000-token input cap in high mode reduces the default
memory budget to 37,904 tokens. Explicit memory budgets that exceed the
available space fail validation at startup.

ChatServer also checks the actual request size. For local tools it reserves up to
one eighth of the input cap for a call and its result, limited to the tool result
budget plus 256 tokens. The newest message can use that reserve if needed.
Video frame selection uses the space left after measuring the actual snapshot,
transcripts, memory, images, instructions and tools. Sender ID and name limits
also apply to media labels. The request uses the newest images and memory entries
that fit. This leaves saved history intact. When a smaller cap takes effect
after a restart, older history can be summarized in batches over successive
turns. If one entry exceeds the compaction window, ChatServer summarizes a
prefix and keeps the remaining text on disk.

See [the schema](../schemas/config.schema.json) for field limits.
Each pipeline's `messager.memoryTokenLimit` overrides the global memory default.
The range is 100 to 760,000 tokens in every mode. A lower
`contextLimits.maxMemoryTokenLimit` reduces the preset memory default when needed.
Explicit memory budgets must fit the configured maximum.
This example keeps the high preset with a smaller input cap and custom memory.

```json
{
  "tokenUsageMode": "high",
  "contextLimits": { "modelInputTokens": 256000 },
  "chats": [{
    "messager": { "name": "wechat", "replier": "provider/model-id", "memoryTokenLimit": 150000 }
  }]
}
```

#### Memory storage and expiry

Notes and confirmed replies share one JSON file per conversation. Before starting
chat adapters, ChatServer automatically migrates version 1 files to version 2
using atomic replacement. It logs and skips invalid files. Version 2 stores
compact rows with millisecond timestamps and records the expiry policy and any
common reply channel once per file. Media caches are separate.

The memory budget counts the compact JSON supplied to the model, including
metadata. The model sees server-local times to the second with the UTC offset
at each event. This distinguishes repeated times when daylight saving ends,
such as `01:30:00-07:00` and `01:30:00-08:00`. Notes and replies use short IDs
for the current request. ChatServer maps those IDs back to the stored entries
when applying updates. Only visible note IDs can be forgotten. A note can cite
visible memory entries, messages in the fitted snapshot, and source messages
for accessible cached media. Successful image and video lookups also make the
returned message IDs available for citation in that generation. Invalid
citations discard just that proposed note.
The replier sends only new notes in `memoryUpdates.notes`. In high and xhigh
modes it can omit `memoryUpdates.forget` unless a note was explicitly retracted
or contradicted. Low mode requires both arrays, even when empty.

- **Low** expires text after three days and removes the oldest entries when over budget.
- **High and xhigh** keep text without time expiry. On startup, ChatServer discards
  expired low-mode entries and makes the remaining text permanent, including in
  idle conversations. At 95% of the effective memory budget, ChatServer asks the
  reply model to summarize older entries without tools.
  This can incur an extra model request. Recent entries keep roughly half the budget.
  The summary can use up to 8,000 tokens in high or 16,000 in xhigh, subject
  to the available space and a quarter of the effective memory budget.
  ChatServer attempts compaction at most once per conversation turn. If the
  summary is empty, exceeds its budget or fails to generate, the original
  entries stay on disk. Only the portion that fits is supplied to the model.
  The next eligible turn can retry after one minute. Summaries can lose detail.
- Images and videos still expire after three days in every mode. Switching back
  to low reapplies the original time and size limits to existing memory.

### Tools

The former `messager.tools` field has been replaced by `messager.localTools`;
rename it in existing configurations. The old field is rejected with a migration
error so that a previous `tools: []` cannot silently enable the default tools.

Local and provider-hosted tools can be used together. For example, this enables
local arithmetic and time plus the provider's hosted web search:

```json
{
  "localTools": ["calculate", { "type": "current_time" }],
  "apiTools": [
    { "type": "web_search", "search_context_size": "low" }
  ]
}
```

Put these fields inside `messager`. Both arrays accept strings, objects, or a mix.
For example, `"apiTools": ["web_search"]` is equivalent to
`"apiTools": [{ "type": "web_search" }]`. Local objects contain only `type`,
which must name a registered local tool; duplicate names are deduplicated across
both forms. Hosted strings expand to `{ "type": "..." }`; hosted objects require
a nonempty `type` and preserve their provider-specific options. The resulting
objects are sent in the Responses API `tools` array alongside local function
declarations. Use the selected provider/model's
documented tool configuration; hosted tools are not discovered automatically.
The provider validates support and tool-specific options, and unsupported requests
fail rather than silently falling back to local tools. `function` and `custom`
definitions are rejected here: register application-executed functions as local
tools instead. Hosted tools must finish at the provider; text and generated image
results are supported. Client execution, approval exchanges, and other generated
artifacts are not implemented. Filters and formatting repairs receive no hosted
tools. Set both `localTools` and `apiTools` to `[]` to disable all tool calling.

Each generation attempt allows up to eight local calls and eight hosted calls
across its model rounds, under the provider's existing timeout. Hosted requests
send `max_tool_calls` with the remaining hosted budget; providers must support
this Responses API parameter to enforce the cap during a response. All output
items, including hosted calls and reasoning, are replayed when local calls need
another round. Full-generation retries can repeat hosted calls and their charges;
completed image artifacts are preserved and reused across these retries.

Provider URL citations are preserved as complete source links in outgoing text,
including after a formatting repair. Text is shortened to reserve room for links;
if the citations alone cannot fit the reply budget, delivery fails. Required hosted
citations are included even when the sender did not ask for sources, as required
by [OpenAI's hosted web search](https://developers.openai.com/api/docs/guides/tools-web-search).

## Models

Provider URLs, model IDs/aliases, and provider-specific `timeoutMs` live in
`models.json`. Each provider requires an explicit `baseUrl`; requests default to a
**5-minute** timeout. Node's HTTP client uses the longest provider timeout in
`models.json` for both response headers and gaps between response body chunks.
A longer `--timeout` on a model test raises both limits for that run. Each
request still has its own provider or CLI deadline. Connection timeouts and
WeChat transport settings are independent.

API keys are stored separately under the provider name:
macOS Keychain, Linux Secret Service (`secret-tool`), or Windows Credential Manager
(requires the `CredentialManager` PowerShell module).

Existing provider keys are reused. For missing keys, add reads `--api-key`, then
`OPENAI_API_KEY`, then a hidden prompt. Replace a saved key explicitly with
`--api-key`; `OPENAI_API_KEY` does not overwrite it. At runtime and in model tests,
`CHATSERVER_MODEL_API_KEY` overrides the saved key. Keys never go in `models.json`.

### Image tool results

Each entry in a provider's `models` array can set `supportsImageToolResults`.
It defaults to `false`; enable it only when that model endpoint accepts native
image content arrays in `function_call_output`:

```json
{
  "id": "gpt-6.1-sol",
  "name": "sol",
  "supportsImageToolResults": true
}
```

When enabled, the initial chat input contains image IDs and source labels without
image bytes. The model can call `read_image` when visual inspection is needed;
the image is returned directly inside that function's result. Keep `read_image`
enabled in `messager.localTools` for this mode. If image lookup is unavailable,
filters and repliers fall back to direct attachments. Pending optional images do
not defer a text-only decision; `read_image` can retry their source media if the
model asks to inspect them. Existing cached bytes are reused before fetching
source media again. With the default `false`, up to
four new images attach directly and older tool-retrieved images attach as a
separate image message on the next model round. Filter and replier models each
use their own setting, even when they share a chat snapshot. Restart the server
after changing model settings.

### Model commands

| Command | Purpose |
| --- | --- |
| `npm run model:add` | Guided provider/model setup; discovers advertised IDs or accepts manual input |
| `npm run model:update` | Guided provider/model editor; Enter keeps current values |
| `npm run model:list` | List configured providers and models; `--json` prints the configuration |
| `npm run model:test` | Send a test prompt to a configured model |
| `npm run model:test-stt` | Transcribe a local audio file with a configured STT model |
| `npm run model:test-tts` | Synthesize speech and save a WAV with the same padding as WeChat replies |
| `npm run model:test-music` | Generate music with mlx-serve and save a WAV file locally |
| `npm run model:test-image-gen` | Generate a test image and save it locally |
| `npm run model:test-image-edit` | Run the generation test first, then edit that image and save both files |
| `npm run model:remove` | Remove a model and its provider/key if no models remain |

Append `-- --config_dir ./chatserver-config` to select the quick start directory.
All commands support `--help`; add/update also support `--interactive` (`-i`).
Flags remain available for scripts:

```bash
npm run model:add -- --config_dir ./chatserver-config --provider local --base-url http://llm-host.local:1234/v1 --model your-model-id
npm run model:test -- --config_dir ./chatserver-config --provider local --name your-model-id
npm run model:update -- --config_dir ./chatserver-config --provider local --timeout 300000
```

`--name` selects a model's CLI alias (defaults to its ID). Update accepts `--model`
to change its API ID and `--new-name` to rename its alias. If the API ID changes,
update corresponding `config.json` references. Add requires overwrite confirmation
or `--force` for an existing alias. Commands without a terminal require flags.

### Test speech models

Test speech models without sending any WeChat messages:

```bash
npm run model:test-stt -- --config_dir ./chatserver-config --provider local --name your-stt-model --file ./voice.wav
npm run model:test-tts -- --config_dir ./chatserver-config --provider local --name your-tts-model --voice your-provider-voice --text "Hello!" --output ./reply.wav
```

STT supports `--json` for a JSON transcript and `--audio-conversion-cmd` with
`{input}`/`{output}` for WAV-only engines, using the same conversion as chat input.
TTS accepts `--options` with a JSON object matching `tts.options`; `--voice` overrides
its voice setting. Output defaults to `tts-test.wav`; use `--force` to overwrite.
Both commands accept `--timeout`, `--config_dir`, and the same provider keys as
`model:test`. File paths resolve from the current directory.

### Test image models

Test the Images API using the configured provider and image model alias.

```bash
npm run model:test-image-gen -- --config_dir ./chatserver-config --provider art --name my-image-model --width 1536 --length 1024 --output ./sample.png
npm run model:test-image-edit -- --config_dir ./chatserver-config --provider art --name my-image-model --prompt "A red teapot" --edit-prompt "Make it blue" --output ./edited.png
```

Both commands default to 2048 × 2048 pixels. Set `--width` and `--length`
(height) independently to request a size supported by your provider. The edit
tester uses the same size for generation and editing. Both commands reject
results that exceed either requested dimension and enforce the same 5 MiB
per-image limit as chat.

The testers omit seeds by default. Pass `--random-seed` to draw a fresh seed
per request, `--seed` to fix the generation seed, or `--edit-seed` to fix the
edit seed. Fixed values must be nonnegative safe integers and override
`--random-seed` for their own stage only. Each request prints its seed when
one is sent. For example, use `--seed 42 --random-seed` to hold the source
seed constant while varying the edit. Use `--seed 42 --edit-seed 7` to fix both.

Both prompts are optional. The edit example saves `edited-source.png` before
uploading it and writes the result to `edited.png`. With no `--output`, the
commands use `image-gen-test.png` and `image-edit-test.png` respectively.
By default, the testers use the output extension as the provider preference
for both generation and editing. Choose `.png` for PNG or `.jpg` or `.jpeg` for JPEG.
With `--image-conversion-cmd`, both testers let the provider choose its format.
The edit tester converts the source before saving and uploading it, then
converts the edit before saving. The same conversion and size checks apply as
in chat. For example, run this in Windows Command Prompt with your provider name.

```bat
npm run model:test-image-edit -- --config_dir ./chatserver-config --provider art --name MiniMax-H3-Image --width 2560 --length 1440 --seed 42 --random-seed --output edited.jpg --image-conversion-cmd "powershell.exe -NoProfile -NonInteractive -Command $ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('{input}'); try { $img.Save('{output}', [System.Drawing.Imaging.ImageFormat]::Jpeg) } finally { $img.Dispose() }"
```

In Windows PowerShell, replace `npm run` with `npm.cmd --% run` in that
one-line example to keep the converter variables intact.

Both commands accept PNG and JPEG and print
the saved paths. If the returned format differs, the tester adjusts the
extension to `.png` or `.jpg`. `--force` only overwrites files at the original
paths, never at a path chosen by changing the extension.
Both commands accept `--config_dir` and a per-request `--timeout` in milliseconds.
These tests bypass messager quotas and send no chat messages. The provider may
bill one request for generation and two for the edit test.

## Media

### Music generation

The chat model calls the local `music_generation` function through Responses.
The tool sends JSON to [mlx-serve](https://mlxserve.com/api/) at
`POST /v1/audio/music-generations` and receives a binary WAV file.
Use `model:add` to register your music model with the provider base URL
`http://localhost:11234/v1` (replace the host and port as needed). Use the
model ID reported by `GET /v1/models` for the chat configuration.

Add `music` beside `messager`. Keep existing messager options. If you list local
tools explicitly, include `music_generation`. Omitting `localTools` enables the
default tools and the configured music tool. Omit `audioConversionCmd` to send
the original WAV.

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

Describe the style, mood and instrumentation. The tool can also send `lyrics`,
`duration_seconds`, `vocal_language` and `seed`. ACE-Step supports instrumentals.
MiniMax Music 3 requires lyrics. The endpoint takes text only. ChatServer
never uploads recordings for music generation.

For an explicit singing request, the replier uses relevant traits from
`messager.persona` to describe mood, phrasing and vocal delivery. It is
instructed to keep private details out of the music prompt. A requested
performance style takes priority. The music model determines the actual voice.

An explicit language choice takes priority for vocals. Otherwise the replier
keeps the language of supplied lyrics or writes new lyrics in the language of
the request or scheduled task. For example, “唱一小段” requests a short original
performance in Chinese, while “用英语唱一小段” asks for English vocals. The chat
tool requires a language code with lyrics and omits both for instrumentals.

Each reply allows one music submission. Set the duration to 10–60 whole seconds
(default 60). Both the returned WAV and any converted file must fit within
60 seconds and 25 MiB. WeChat sends the recording as a voice message without
TTS, followed by a separate text message if the provider supplied citation links.
Text memory stores a marker for the delivered track. Allow enough time for
model loading and generation in both the music and chat provider timeouts.

Test with the model's CLI alias. The tester resolves it to the provider and model
ID, then runs the matching `music.audioConversionCmd` from `config.json` if set.
Use a trusted config directory because this command runs locally. If matching
chats disagree about conversion, choose `--audio-conversion-cmd` to specify a
command or `--no-audio-conversion` to save the original WAV. Either flag
overrides the chat settings. The tester reports the conversion source and the
saved WAV format. Set lyrics, language and seed separately with `--lyrics`,
`--vocal-language`, `--seed` or `--random-seed`.

```sh
npm run model:test-music -- --config_dir ./chatserver-config --provider mlx --name my-music-model --prompt "Warm acoustic guitar, relaxed instrumental" --duration-seconds 30 --output ./music.wav
npm run model:test-music -- --config_dir ./chatserver-config --provider mlx --name my-music-model --audio-conversion-cmd "ffmpeg -nostdin -y -i {input} -ar 16000 -ac 1 -c:a pcm_s16le {output}" --output ./mono.wav
```

### Image generation and editing

#### Dedicated image model

To use a dedicated image model, add it with `model:add` and put `imageGen`
alongside `messager`, `stt` and `tts` in the relevant `chats` entry. This example
permits two images per edit and up to 70 generated or edited images per week.
Keep your existing `messager.options` when merging this example.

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

The replier calls the local `image_generation` function. If you set `localTools`
explicitly, include `"image_generation"` in that list. The image provider can be
different from the replier's provider. It must support the
[OpenAI Images API](https://developers.openai.com/api/docs/guides/image-generation)
and return one base64 image in `data[0].b64_json`. ChatServer sends a JSON
request to `POST <baseUrl>/images/generations` for new images. For edits it
resolves the requested image IDs within the conversation and uploads the
selected PNG, JPEG or WebP files to `POST <baseUrl>/images/edits` in order.
This also works with previously generated images. Missing or excess references
stop the edit before upload. Provider limits still apply when `imageGen.maxEditRefs`
is omitted. Setting it to zero leaves generation and image analysis available.

#### Hosted image tool

Without `imageGen`, the replier can use the provider-hosted
[`image_generation` Responses tool](https://developers.openai.com/api/docs/guides/tools-image-generation).
To enable it, put these settings inside `messager`.

```json
{
  "apiTools": ["image_generation"],
  "weeklyImageGenLimit": 70
}
```

An `image_generation` definition object in `apiTools` can
specify provider options such as `quality` or the hosted image `model`. The provider
controls edit reference limits for hosted generation. The reply model generates
or edits images only for explicit requests. Model filters recognize these requests
when generation is enabled, and WeChat sends returned bytes as image messages,
with an optional caption. Image-only responses are supported.

#### Migrating older configurations

Remove `messager.imageGeneration` from existing configs before
startup. If you used `true` for hosted generation, include `"image_generation"`
in `apiTools`. If you used `false`, remove both image tool selections and
`imageGen`, or set the configured daily or weekly image limit to `0`.
For a dedicated model, move `messager.imageGenModel` to `imageGen.model` and
`messager.maxImageEditRefs` to `imageGen.maxEditRefs`, and set `imageGen.type`
to `"model"`. For hosted generation, remove the old fields without adding `imageGen`.

#### Dimensions, formats and seeds

`imageWidthLimit` and `imageHeightLimit` are independent integer pixel limits from
1 to 16384. Each omitted dimension uses the startup `tokenUsageMode` default.

| Mode | Maximum generated image dimensions by default |
| --- | ---: |
| `low` | 1920 × 1088 |
| `high` (default) | 2560 × 1440 |
| `xhigh` | 3840 × 2160 |

For example, setting only `"imageHeightLimit": 1024` in high mode allows
images up to 2560 × 1024. ChatServer requests `size: "auto"` and tells the
model to choose dimensions that suit the content and aspect ratio within
both limits. Smaller images are welcome. A concrete `size` in `apiTools`
takes precedence if it fits within both limits. Oversized settings fall
back to `auto`.

For a dedicated model, `imageGen.preferredFormat` applies to both generation
and editing. With `"jpeg"`, ChatServer requests JPEG with `output_compression`
set to 90. With `"png"`, it requests PNG and omits compression. If you omit
the setting, ChatServer leaves both `output_format` and `output_compression`
out of the request.

For dedicated providers that accept `seed`, such as mlx-serve, set
`"randomSeed": true` inside `imageGen` to vary results for the same prompt.
ChatServer draws a fresh unsigned 32-bit integer for each request and logs
the value on the `request=started` line. Leave this setting disabled for
providers that reject the field.

Hosted generation still prefers JPEG with compression 90. An explicit PNG
format or transparent background in the hosted tool requests PNG instead.

#### Image conversion

To convert every dedicated model result to JPEG on Windows, add this
property inside `imageGen`. It uses Windows PowerShell and `System.Drawing`.

```json
{
  "type": "model",
  "model": "art/your-image-model-id",
  "imageConversionCmd": "powershell.exe -NoProfile -NonInteractive -Command \"$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('{input}'); try { $img.Save('{output}', [System.Drawing.Imaging.ImageFormat]::Jpeg) } finally { $img.Dispose() }\""
}
```

Only use a trusted command. ChatServer runs it once for every generated or
edited image, including small files, in a fresh temporary directory. The shell
receives `input.png` or `input.jpg` for `{input}` and `output.jpg` for `{output}`.
The actual output bytes determine the saved format. The converter has 30
seconds to exit successfully. ChatServer removes the temporary files after
each run. A failed conversion stops delivery and never falls back to the original.

With conversion enabled, the provider may return up to 25 MiB per image.
Both the original and converted images must fit the configured dimensions.
The final JPEG or PNG must fit the same 5 MiB limit as an unconverted result.
Only the converted image goes to the cache and messager. Hosted generation
and incoming edit references are unchanged.

#### Validation and caching

ChatServer accepts JPEG and PNG results and checks the actual bytes against
both dimension limits and the 5 MiB limit per image. JPEGs must include a
frame header, nonempty scan data and an end marker. PNGs must have a complete
header, valid chunk checksums, a complete compressed pixel stream and a final
end marker. Indexed PNGs must include a palette sized for their bit depth
before the image data. Decompressed PNG scanlines must match the header and fit within
128 MiB, even when custom dimension limits allow larger images.
Image bytes stay outside reply JSON and conversation memory.
Confirmed memory records an image-delivery marker, any caption, and `imageIds`
linking the reply to its generated cache entries. These IDs count toward the
memory budget and allow `read_image` lookup after older labels leave `cachedImages`.

Generated images are saved in the conversation's existing image store as soon as
their provider output is validated, before later model rounds, formatting repair,
or delivery, including when `read_image` is disabled. If later model work fails,
the artifact remains cached; retries reuse the completed image without another
image generation call. They share the received-image
limits: three days from caching, at most 30 images, and 64 MiB of cache JSON per
conversation. Entries have their own generated-image IDs, assistant attribution,
`origin: "generated"`, and a `deliveryStatus` of `pending`, `sent`, or `failed`.
Only `sent` confirms delivery; failed or interrupted sends may remain unconfirmed.
Updating delivery status never extends retention. Cache write failures are logged
and do not block sending.

When `read_image` is enabled, generated image references appear in `cachedImages`
and their bytes can be inspected in later turns, including after a restart or
failed upload. Caching does not resend images, and no resend tool is provided.

#### Quotas

Each configured messager shares its allowance across conversations and retries.
The default is **70 images per calendar week**, resetting Monday at midnight
in the server's local time. To use a daily allowance, set `dailyImageGenLimit`
and omit `weeklyImageGenLimit`. Daily usage resets at local midnight. Setting
both limits is a configuration error, even when one is zero.

Usage survives restarts and changes to the order of `chats`. ChatServer stores
the current week's daily counts in `image-generation/<hash>.usage.json` under
the configuration directory. The hash identifies the messager, service URL,
selected account and configured set of chat IDs. Identical routes are numbered
in their relative order. Switching between daily and weekly limits preserves
usage. Old position-based files lack account identifiers and are left untouched.

Processes sharing a local configuration directory lock each usage file during
updates. If a refund cannot replace the file, the next update retries it from
a saved copy. If storage cannot accept a copy, the running server keeps the
correction in memory for retry. When a reservation cannot be saved, ChatServer
logs a warning and continues with text replies.

The local tool reserves one slot immediately before calling the Images API.
It makes at most one provider request per reply, including retries of the chat model.
For hosted generation, ChatServer reserves one slot before each image-capable
request and sets `max_tool_calls: 1` (also limiting other hosted calls
in that response). An unused slot is released when a response confirms no image
call occurred. Ambiguous provider failures retain their reservation; failed
delivery or rejected image bytes do not refund generation charges. Once an image
is generated, further local-tool rounds and model retries cannot generate another
for that reply. When quota is exhausted, the hosted tool is removed and the local
tool reports that generation is unavailable. Text replies remain available.

#### WeChat image delivery

WeChat image delivery stages the JPEG or PNG with
`POST /v1/accounts/{account}/uploads`, then sends
`{ "kind": "image", "threadId": ..., "sourceId": ..., "imageQuality": "original" }`
to `POST /sends` with a fresh `Idempotency-Key`. Every image send requires an
agent-wechat version that supports [original image quality](https://thisnick.github.io/agent-wechat/use/quality/).
Recipients can open the full-resolution image. The daemon preserves JPEG bytes
and converts PNGs to full-resolution JPEGs.
The v2 API has no combined image/text send, so a caption is delivered as its own
text message after the images. Delivery is confirmed by the media job's `job.updated`
event over the adapter's existing event stream; an uncertain send is never
automatically retried.

#### Image generation logs

For a dedicated image model, look for `image_generation` in the server console
or, with `--verbose`, in `chatserver-verbose.log`. Call numbers start at 1 for
each reply and continue across model retries. These entries omit prompts,
reference IDs, image contents, credentials and raw error messages.

| Log entry | Meaning |
| --- | --- |
| `calls=0 request=none` | The replier finished without calling the image tool. |
| `failed stage=… request=none` | ChatServer stopped this call locally. Check the stage for invalid arguments, unavailable references, quota or a repeat attempt. |
| `request=started` | ChatServer initiated an Images API request. This alone does not confirm that the provider received it. |
| `failed stage=network` | The request failed before response headers arrived. Check `cause` for a network error code when available. |
| `failed stage=response-missing` | The provider returned a successful HTTP status with no response body. |
| `failed stage=response-size` | The JSON response exceeded the byte limit for a base64 image and response metadata. |
| `failed stage=conversion` | The converter failed, timed out, or produced a missing, empty or oversized file. |
| `failed stage=converted-image-validation` | The converter output failed image validation. |
| `failed stage=dimensions` | The returned image exceeded the configured dimensions or had an invalid size. Compare `size` with the starting line's `limit`. |
| `completed` | The image passed validation. Caching and chat delivery happen afterward. |

### Incoming voice

Add a speech-to-text model using `model:add`, then set `stt` alongside `messager`
and `filters` in the chat definition:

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

The STT provider must implement the [OpenAI-compatible transcription endpoint](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create)
(`POST <baseUrl>/audio/transcriptions`, multipart `file`/`model`, JSON `text`). It
uses that provider's saved key, timeout, and normal model retries; it does not need
to support the Responses API. `model:test` sends chat prompts, not audio.

`type` is currently `"model"`. An explicit `model` is required and must support
transcription; it does not default to `messager.replier`. Replace
old string settings such as `"stt": "speech/model"` with the object above.

`audioConversionCmd` is optional. Set it for WAV-only engines such as speech.cpp;
omit it to upload the original audio. Install the converter (FFmpeg in this example)
on the **ChatServer machine**, available on PATH or specified by an absolute path.
The command runs in a temporary directory with `{input}` and `{output}` replaced
by generated filenames; it must write WAV to `{output}`. Quote executable paths
containing spaces using your operating system's shell syntax (escape double quotes
in JSON). Conversion has a 30-second deadline, supports shutdown cancellation, and
removes temporary files afterwards. Conversion errors stop the turn before any
STT request; cached successful transcripts do not repeat conversion.

Voice messages are transcribed sequentially after the reply delay and sender
exclusions, before model filters and the replier. Transcripts retain the original
sender, timestamp, and message ID and are reused across retained snapshots. Raw
audio is not saved in conversation memory. Configure `tts` separately for voice replies.

Voice media stays lazy: receiving events never downloads audio. When a turn needs the
recording, ChatServer lists `GET /v1/accounts/{account}/messages/{id}/media`, picks
the best copy, and asks for it with
`POST /messages/{id}/media-transfers` (`{ "messageId": ..., "assetId": ... }`). While
the download job runs the asset reports `pending`, and the existing bounded retries
defer the turn. Once an asset is `available`, its bytes are streamed from
`GET /v1/accounts/{account}/media/{assetId}/content`; the account-scoped route is
built locally rather than taken from the response. See the
[v2 incoming media contract](https://github.com/thisnick/agent-wechat/blob/0f4ad16e4a245e3f8a57c0b8b800d304cb425c85/docs/src/content/docs/use/quality.mdx).
The daemon's decoded voice copy is WAV, so STT models receive it directly; raw
`audio/silk` is rejected. Audio and video share the **25 MiB** `MAX_MEDIA_BYTES`
limit, also applied to converted audio, STT uploads, and TTS output. Unavailable or
unsupported media and recordings with no recognized speech are skipped with a log.
STT request failures stop the turn rather than generating a reply from missing
audio. Without `stt`, voice messages are ignored without downloads or model
requests.

### Voice replies (TTS)

Add `tts` to the chat entry, alongside `messager`, `filters`, and optional `stt`:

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

Register the TTS model in `models.json` using the model CLI. Its provider must
support an OpenAI-compatible `/audio/speech` endpoint returning uncompressed WAV.
`options` passes speech settings supported by that provider, such as `voice`,
`speed`, or `instructions`; it defaults to `{}`. ChatServer controls `model`,
`input`, `response_format` (`wav`), and `stream_format` (`audio`). Provider keys,
timeouts, and model-request retries work as for other models.

The replier selects voice only when the message being answered explicitly asks
for a voice reply. An incoming voice message alone does not select voice output.
The same short-reply limits apply to the spoken text. ChatServer adds independent
random **0.5–2 second** silences before and after the audio, without requiring
FFmpeg on the ChatServer machine.

Voice replies use the normal serial queue and 30–120 second pacing. The adapter stages
the padded WAV with `POST /uploads`, sends
`{ "kind": "voice", "threadId": ..., "sourceId": ... }` to `POST /sends` with a
fresh `Idempotency-Key`, and waits up to three minutes for the matching
`job.updated` event on the adapter's event stream; this requires agent-wechat
v2.1.0 or newer. Failure or uncertain delivery is logged without resending or
sending an extra text reply.
Unfinished jobs receive a best-effort `POST /jobs/{id}/cancel` on failure or
shutdown. Memory records the spoken text only after confirmed delivery; audio is
not saved.
Omitting `tts` keeps replies in text. Restart after configuration changes.

### Incoming videos

WeChat video messages are received as lazy `video` attachments. Install both
`ffmpeg` and `ffprobe` on the **ChatServer machine**, available on PATH. ChatServer
uses the daemon's `normal` playback copy, capped at **25 MiB**; original sources
and thumbnails are not substituted for playback. Downloads use the same
account-scoped media routes and bounded pending-media retries as images and voice.

Configure `maxVideoFramesPerMinute` independently on the model replier and each
model filter in `config.json`. It must be a positive safe integer and defaults
to **4**. Existing replier strings remain supported and use that default:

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

The setting applies to both initial attachments and `read_video` calls made by
that model. At rate 4, nominal samples occur at 0, 15, 30, 45 seconds, and so on.
The nominal count is `max(1, ceil(durationSeconds * rate / 60))`, so a short clip
receives at least one frame when the input budget allows. Frames retain the
video ID, source message, sender, and `videoTimestampSeconds`. Restart the server
after editing configuration; rebuilding is unnecessary.

Frame selection reserves room for the model's instructions, tools, text, memory,
transcripts, and ordinary images. If nominal sampling exceeds the available
budget, fewer samples are spread across the clip **before extraction**, with
`samplingTruncated: true`. Initial inputs prioritize newer videos. A video with
no remaining frame headroom is explicitly labeled omitted rather than failing
the whole turn. `read_video` uses the current tool-round headroom and supports
timestamp-specific follow-ups to inspect an unsampled moment.

With `supportsImageToolResults: false` (the default), sampled frames attach to
the initial model input. The four-image snapshot limit applies to ordinary
images, separately from the video sampling rate. With the setting `true` and
visual lookup available, the initial input contains only video IDs; neither the
video nor its frames are fetched until the model calls `read_video` with
`{ "videoId": "video:...", "timestampSeconds": null, "content": null, "cursor": null }`. Keep `read_video` in `messager.localTools` for
replier tool mode. Without that tool or lookup access, direct frame attachments
are used. Filters and repliers each use their own model's setting.

Omit `timestampSeconds` (or pass `null`) to return the
usual frames sampled across the clip. Pass a finite, nonnegative time in seconds
strictly less than the clip's duration to extract **one frame** at that position:

```json
{ "videoId": "video:...", "timestampSeconds": 12.5, "content": "frames", "cursor": null }
```

`durationSeconds` describes the full clip, including audio beyond the visual
track. Frames are sampled within `visualStartSeconds` and `visualEndSeconds`.
A `both` request outside those visual bounds can still return nearby speech,
with `frameStatus: "unavailable"`. Frame budgets reserve the actual transcript
and metadata size, leaving room for timestamp-specific follow-ups.

#### Video cache and limits

With visual lookup enabled, video references survive consumed snapshots and
server restarts. Older source labels appear in `cachedVideos`; video IDs saved
in memory remain usable even after their labels leave that bounded list.
As with images, videos expire **three days after the original source timestamp**;
reading them never refreshes expiry, and startup/hourly cleanup removes expired
files. Each conversation retains at most **30 video references** and **256 MiB of
playback and transcript files**, evicting the oldest sources when either limit is exceeded.

Remembering a reference does not download video media. Uninspected WeChat videos
can be fetched later through their saved source reference, fenced to the original
account and signed-in username; retrieval still depends on the daemon having the
media available. Once downloaded, playback is cached separately in the conversation
directory so new timestamps can be extracted after restart without downloading again.
Transport references and video bytes never enter the model's JSON or text memory.

Successful frame extraction is reused. Frames share the existing image cache and
its expiry, byte, and entry limits; `read_image` can inspect individual cached
frame IDs. If frames have been evicted but playback is retained, `read_video`
extracts them again. Frames are sparse observations and do not establish what
happens between samples. `cachedVideos` has a separate label allowance of 1,000 / 2,000 / 4,000 tokens (low / high / xhigh).
Source labels and list entries alone do not establish visual inspection or a new request.

Processing accepts clips up to 30 minutes and 16,777,216 pixels per input frame.
Frames have a maximum 1,024-pixel longest edge and a combined 20 MiB image-byte
limit per video. Probing and extraction share a 60-second deadline, honor shutdown
cancellation, and remove temporary files afterward. Full model input token limits
still apply to attached and tool-returned frames; sampling automatically reduces
to fit the remaining frame headroom. Pending downloads exhaust their bounded
attempts across rebuilt snapshots, allowing accompanying text to proceed when a
video remains unavailable. Raw video bytes are not saved in conversation memory.

### Video transcription

The same optional `stt` configuration used for voice messages enables video
transcription. No additional model is required. Video audio is extracted as
16 kHz mono PCM WAV in **60-second chunks**, each bounded by the shared 25 MiB
media limit, and uploaded sequentially. The optional `audioConversionCmd` is also
applied before each chunk's STT request. Audio extraction shares a 60-second decoder
budget; extraction stops at the selected audio track's end, or at empty PCM data
when its duration is unknown, so a silent video tail is never uploaded as an
empty WAV. Earlier recognized speech is preserved. An empty advertised track
reports `no_speech`, while an absent audio track reports `no_audio`.
The optional conversion command keeps its existing 30-second per-chunk
deadline. Provider waits use the configured STT model's deadlines and retries.

`read_video.content` selects `"frames"`, `"transcript"`, or `"both"`. Null or
omitted defaults to `"both"` with STT configured and `"frames"` otherwise.
Transcript-only calls skip frame extraction; frames-only calls skip STT:

```json
{ "videoId": "video:...", "content": "transcript", "timestampSeconds": null, "cursor": null }
```

In direct attachment mode, transcript text appears under the original source
message's `video.transcript`, alongside its frame references. In tool mode,
transcription stays lazy and text is returned as structured tool-result data,
separately from native image bytes. Mixed filter/replier models share successful
work, and inspecting a video for both modalities shares the playback download.

Transcripts contain `status`, `durationSeconds`, and `segments` with
`startSeconds`, `endSeconds`, `text`, and `timing`. Compatible endpoints that
include validated `segments` in their JSON response preserve those timestamps,
offset into the video timeline (`timing: "segment"`). The endpoint is still
requested with `response_format: "json"`; providers requiring a different format
to emit timestamps fall back to text with approximate audio-chunk boundaries
(`timing: "chunk"`). Sentence or word timing is never inferred from plain text.
Speech is quoted media content; the WeChat sender is not assumed to be its speaker.

`timestampSeconds` selects speech overlapping a **15-second window on either
side** of that point, in addition to selecting a frame when requested. Approximate
chunks can extend beyond the requested window. Transcript delivery is bounded to
**2,000 tokens in every mode** per tool response and shared across the current videos in an
initial input, with newer videos taking priority. A long transcript reports
`truncated: true` and `nextCursor`. Continue with `content: "transcript"`, the
same video and timestamp, and that cursor. Cursors also work for transcripts
truncated in direct input and preserve text within an oversized segment. Older
videos omitted by the initial transcript budget can be retrieved through the tool.
Voice transcripts also use the low limit of 2,000 tokens per message. The
server ignores the retired `contextLimits.videoTranscriptTokens` setting.

Full successful transcripts, `no_audio`, and `no_speech` results are cached outside
conversation text memory, with the video's original expiry and eviction rules.
The cache is keyed by the configured STT model, conversion command, and extraction
settings. It survives restart; changing these settings invalidates the stored
transcript. Statuses distinguish `disabled`, `no_audio`, `no_speech`, `pending`,
`failed`, and `ready`. A transcription failure keeps usable frames and remains
retryable; it is never presented as silence. Transcripts are bounded to 256,000
characters, 4,000 segments, and 1 MiB per persisted JSON file.

## Runtime behavior

Avoid overlapping pipelines for the same conversations, which can produce duplicate
replies. Reply pacing is per process and does not guarantee protection from account
bans.

### Queue

Inbound traffic uses one FIFO entry per conversation. Each turn uses messages since the last
successful reply or replier decision to stay silent, capped at the latest 30 source
messages. After a filter denies a snapshot, later prompts show those messages
separately in `ignoredMessages`. Filters and the replier can use them to understand
follow-ups, but only requests in `messages` are eligible for a reply or native
quote. Messages arriving during filtering stay eligible for the next turn.
Processing and sending are sequential, paced at 30–120 seconds.

### Event stream

`start` performs one
`GET /v1/accounts/{account}/threads?limit=1` lookup and keeps only its
`asOfEventCursor`; the returned threads are not paged and no message history is
fetched. It then opens
`GET /v1/accounts/{account}/events/stream?after=<cursor>` with a `read`-scoped
bearer token. Event kinds are inside the JSON payload (`message.committed`,
`account.updated`, `send.updated`, `job.updated`, ...);
`message.committed` supplies `data.messageId` and `data.threadId`, and the full
message is read with `GET /v1/accounts/{account}/messages/{id}`. Each decimal cursor
is kept as a string (it may exceed JavaScript's safe integer range) and
checkpointed after the message is read and dispatched, or after an intentional
filter/skip decision. The daemon needs no consumer acknowledgement. Processing is
sequential; a failed message read does not advance the checkpoint, so reconnecting
replays that event. A committed event whose message row the daemon has already
deleted (`GET` answers 404 or 410) is logged as an intentional skip and remembered
by message ID, so the checkpoint advances and later events in the same stream are
still handled; transient or authorization failures stay replayable. Heartbeat
comments every 15 seconds keep the idle deadline open. Frames use the default SSE
message event as the daemon sends them, with the kind inside the JSON payload:
unknown payload kinds need no read and are checkpointed after safe handling. A named
SSE event other than `message` is ignored without being checkpointed, except
`event: error`, which is decoded for `event_cursor_expired` and otherwise fails the
stream for a reconnect.

### Live messages

Only events after startup are delivered, and only that exact
message route is read — never a message listing. A `message.committed` event is
handed off as its own turn; the server queue then aggregates each conversation's
buffered messages into one snapshot per turn, so a burst still arrives as bounded
context even though every event was delivered individually. The cutoff is the
message's saved `createdAt`: a message whose source time precedes startup, or that
the daemon reports without a time, is skipped and remembered so a replay never
delivers it. Equal source times are never merged or dropped. Self messages provide
context without triggering replies. A manual reply during generation, while
waiting for another delivery or during the first media upload invalidates
the pending answer. A replayed cursor at or below the checkpoint is
compared as an integer string (never as a float) and skipped, so the checkpoint never
regresses. Recently handled message IDs are kept in a bounded in-memory cache — the
cursor checkpoint is the primary de-duplication — and the cache is cleared on stop,
reset, or an identity switch.
The daemon account ID and the signed-in `ownUsername` are captured around every
awaited event and status read; an identity change stops that reader and
tail-bootstraps the new login instead of checkpointing or delivering the previous
login's events, and it settles that login's pending sends.
If the daemon reports `event_cursor_expired` (HTTP before headers or an in-stream
`event:error`), the adapter performs one more `threads?limit=1` lookup, rebases the
checkpoint on that current tail and deliberately skips the missed window rather than
backfilling history; it never resets to cursor zero. The capped reconnect backoff
still applies, so repeated expiry against an unchanged tail cannot spin. A reconnect
that is not an expiry resumes from the last processed cursor, so events the daemon
still retains replay and are de-duplicated. Startup and expiry bootstrap the stream;
ChatServer never pages `/threads/{thread}/messages` for history and never backfills.

### Incoming media

Text, images, sampled video frames, and optional STT voice input are supported;
stickers and files are skipped. Up to four new images per snapshot, each at most 5 MiB, are attached directly.
When the input budget is tight, newer images take priority and the snapshot marks omitted images.
Video frames use a separate per-minute sampling rate (see Incoming videos).
Models receiving them must support image input. Pending media gets bounded
retries; unavailable images are labeled rather than guessed.
With `read_image` enabled, images in retained snapshot messages are also downloaded
into `<conversation-hash>.images.json` beside the conversation memory file.
Older images are represented by source labels in `cachedImages`; the tool attaches
a requested image as native image input on the next model round. Models with
`supportsImageToolResults: true` receive image IDs only in the initial input and
receive requested images directly in tool results. Both repliers
and model filters can use it. Lookups are restricted to the current account and
conversation and work after restart. Images expire three days after the original
source timestamp; lookup never refreshes expiry. Cleanup runs at startup and
hourly, and expired entries cannot be retrieved between cleanups. Each conversation
keeps at most 30 images and 64 MiB of cache JSON, evicting the oldest first.
Recent cached-image labels have a 1,000 / 2,000 / 4,000 token allowance (low / high / xhigh). IDs retained in
memory can still retrieve images omitted from that list. Without either visual lookup tool,
received images are attached directly. Local image editing also enables persistent
image caching so `image_generation` can resolve references by ID.
Generated images are always cached before delivery; `read_image` is required
for model inspection of these cached artifacts.

### Replies

Normally 1–2 short sentences, with a 150-token target and 200-token
hard cap. Citations are included when explicitly requested or required by hosted tools. Oversized text
is truncated locally. Malformed reply JSON or memory updates are logged in
full and receive one formatting-only repair request without tools; a second
invalid result stops delivery.

### Memory

ChatServer stores compact notes and confirmed replies according to the [token usage mode](#token-usage-and-conversation-memory). Replier memory updates are saved even when it chooses not to reply;
filter denials skip the replier and its memory updates. Image bytes live in the
separate image cache and do not count toward the text memory budget.

### Default tools

`web_search` (DuckDuckGo), `read_url`, `calculate`, `current_time`, `read_image`, and `read_video`
are enabled by default. Configuring `imageGen` or `music` also enables the
corresponding local generation tool. Models need Responses API function calling to use them.
Page reading supports public HTTP(S) text/HTML/JSON, not PDFs or authenticated
pages. Set `messager.localTools` to select a subset or disable local tools.
`messager.apiTools` separately enables provider-hosted tools; its default is empty.

### Identity

The daemon account ID and the signed-in WeChat username are tracked
separately. Every reply and lazy media load is fenced to both values captured when
it originated, re-checked after each request, so a re-login on the same daemon
profile cannot deliver someone else's queued reply or fetch their attachments.
Conversation queues, memory files, and image caches are scoped by that same pair, so
a cache written under an account-only identity is never adopted by a named login;
this is a security fix with no migration of existing account-only caches.

### Reconnect and status

A closed, idle, or failed event stream reconnects with
capped exponential backoff starting at `reconnectIntervalMs`. Heartbeat comments and
received chunks reset the idle deadline; the backoff resets only after an event is
handled, so a stream that connects but keeps failing to read a message backs off
further. Every retry after the first re-reads the account and revalidates both the
daemon account ID and `ownUsername`; a switch or re-login clears cursors, resets
the startup cutoff, and re-bootstraps the stream from the new login's current tail.
`/status` reports the last dispatched event, last stream activity, consecutive
stream failures, and the last stream error. Transient model errors retry the full
generation up to three times, ten seconds apart.
Outbound confirmation arrives over the same event stream: a nonterminal
`POST /sends` is settled by the matching `send.updated` (text) or `job.updated`
(media) payload, with one `GET /sends/{id}` or `GET /jobs/{id}` read after
registration and after each reconnect to reconcile a submission response or a
confirmation that arrived while detached. There is no interval polling. A
submission response that is already terminal is accepted or rejected immediately.
IDs are opaque strings under `/v1/accounts/{account}/...`, text and media
confirmations can never settle each other, and failed or uncertain sends are never
automatically retried because delivery may already have succeeded remotely.

### Diagnosing delayed WeChat messages

Start ChatServer with `--verbose` to append UTC timestamps and processing decisions
to `chatserver-verbose.log` in the selected config directory. For example, run

```sh
npm start -- --verbose --config_dir ./chatserver-config
```

The console prints the full log path. Find `wechat message.committed` near the time
of the delay. Follow its `cursor` to the `reading` line, then follow the short
`message` label through `received` and `processing`. These lines show the first
visible character of each message in the same order as the labels, for example
`firstChar="你","👩🏽‍💻"`. Filter numbers start at 1 in configuration order.

| Log entry | How to interpret it |
| --- | --- |
| `sourceToEventMs` | Time from the saved message timestamp to agent-wechat recording the event. A large gap occurred before ChatServer could read the event. |
| `eventAgeMs` | Age of the daemon event when ChatServer handled its frame. Check for reconnects, earlier slow reads or stream buffering. Clock differences can affect both measurements. |
| `frames=0` | Stream traffic with no complete event, such as a heartbeat or part of a frame. |
| `checkpoint` | The adapter finished handling or skipping this event. Queued work can still be pending. |
| `waiting for reply slot` | The shared worker is waiting the indicated `waitMs`. Other conversations can also be ahead in the queue. |
| `outcome=denied` | The filter declined a reply. Later turns can use these messages as context only. |
| `replier decision=silent` | The replier processed the snapshot and chose to stay silent. Those messages leave the buffer. |

The file includes these one-character previews and activity timestamps. It omits
the rest of the text, display names and tokens. Thread and message labels change on restart.
Restart without `--verbose` after reproducing the issue to stop appending to the file.

## Development

Runtime limits and defaults are grouped and documented in [src/limit.ts](https://github.com/xisui-PA/ChatServer/blob/main/src/limit.ts).

```bash
npm run dev        # Auto-reload
npm run build      # Bundle server and model CLI into dist/
npm run typecheck
npm run lint
```

VS Code debug configurations and build tasks are in `.vscode/`. To use the built
executables directly, run `npm link`, then `chatserver` or `chatserver-models`.

Implementation entry points:
[server](https://github.com/xisui-PA/ChatServer/blob/main/src/server.ts), [config](https://github.com/xisui-PA/ChatServer/blob/main/src/config.ts),
[messagers](https://github.com/xisui-PA/ChatServer/blob/main/src/messagers/interface.ts), [filters](https://github.com/xisui-PA/ChatServer/blob/main/src/filters/interface.ts),
[repliers](https://github.com/xisui-PA/ChatServer/blob/main/src/repliers/interface.ts), and [tools](https://github.com/xisui-PA/ChatServer/blob/main/src/tools/interface.ts).
Register custom implementations in the corresponding registry before loading config.
