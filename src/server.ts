import { ContextLimits, resolveContextLimits } from './context-limits';
import {
  COMMAND_DELAY_MS,
  COMMAND_ECHO_CLOCK_SKEW_MS,
  MAX_COMMAND_ECHOES,
  MAX_MESSAGES_PER_SNAPSHOT,
  MAX_PENDING_MEDIA_RETRIES,
  MAX_REPLY_DELAY_MS,
  MIN_MEMORY_TOKEN_LIMIT,
  MEMORY_RETENTION_MS,
  MIN_REPLY_DELAY_MS,
  PENDING_MEDIA_RETRY_DELAY_MS,
  SUMMARY_COOLDOWN_MS
} from './limit';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ChatServerOptions, MessagerTask, taskSchedule } from './config';
import { evaluateFilters, FilterAdapter, FilterOutcome } from './filters/interface';
import { redactIgnoredMetadata, redactIgnoredQuote } from './filters/ignore-sender';
import { createFilter } from './filters/registry';
import { ConversationMessage, ImageFile, IncomingMessage, MessagerAdapter, OutgoingMessage, snapshotSources, UnconfirmedDeliveryError } from './messagers/interface';
import { createMessager } from './messagers/registry';
import { ModelReplier } from './repliers/model';
import { ModelRegistry } from './models/runtime';
import { withImageEditAccess } from './models/conversation-input';
import { createTools } from './tools/registry';
import { enabledMusic, GenerateMusicTool } from './tools/generate-music';
import { GenerateImageTool } from './tools/generate-image';
import { ConversationMemoryStore, MemoryCompactor } from './conversations/memory-store';
import { summaryInstructions } from './conversations/memory-budget';
import { modelMemory } from './conversations/memory-format';
import { ConversationImageStore } from './conversations/image-store';
import { ConversationVideoStore } from './conversations/video-store';
import { limitReplyText } from './repliers/limits';
import { ResponsesApiError } from './models/responses-client';
import { PendingMediaError } from './models/pending-media';
import { VoiceTranscriber } from './models/voice-transcriber';
import { VideoTranscriber } from './models/video-transcriber';
import { MessagerContextFile } from './messagers/context-file';
import { VoiceSynthesizer } from './models/voice-synthesizer';
import { ImageGenerationPolicy, supportsImageGeneration } from './models/image-generation';
import { isString } from './type-guards';
import { createVerboseLog, Trace, traceId, traceMessages } from './verbose-log';

export * from './filters/interface';
export * from './filters/ignore-file';
export * from './filters/ignore-sender';
export * from './filters/registry';
export * from './filters/model';
export * from './messagers/interface';
export * from './messagers/wechat';
export * from './messagers/registry';
export * from './repliers/interface';
export * from './repliers/model';
export * from './tools/interface';
export * from './tools/registry';
export * from './conversations/interface';

/**
 * A chat after its adapters have been instantiated.
 */
interface ResolvedChat {
  name: string;
  tasks?: readonly MessagerTask[];
  trace?: Trace;
  mainAccount?: string;
  messager: MessagerAdapter;
  filters: readonly FilterAdapter[];
  replier: ModelReplier;
  replierModel: string;
  memoryTokenLimit: number;
  compactMemory?: MemoryCompactor;
  imageLookupEnabled?: boolean;
  imageEditEnabled?: boolean;
  stt?: VoiceTranscriber;
  videoStt?: VideoTranscriber;
  tts?: VoiceSynthesizer;
  contextFile?: MessagerContextFile;
}

/** Bounded context awaiting delivery or a replier decision to stay silent, plus scheduling state. */
interface ConversationState {
  chat: ResolvedChat;
  /** Scheduled turns read this conversation's buffer without consuming it. */
  task?: { spec: MessagerTask; sourceKey: string };
  memoryKey: string;
  latest: IncomingMessage;
  messages: { revision: number; message: ConversationMessage }[];
  revision: number;
  /** Last revision explicitly denied by a filter, still buffered as context. */
  ignoredThrough: number;
  processing: boolean;
  hasPendingMessages: boolean;
  selfRevision: number;
  retryAttempts: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

type CommandRequest = IncomingMessage & { command: NonNullable<IncomingMessage['command']>; channel: string };

interface CommandState {
  timer: ReturnType<typeof setTimeout>;
  expiresAt: number;
  running?: Promise<void>;
}

interface CommandEcho {
  fingerprint: string;
  startedAt: number;
  finishedAt?: number;
  match?: EchoTime;
  stopWatching?: () => void;
}

interface EchoTime {
  createdAt: number;
  receivedAt: number;
}

/** A manual/self reply arrived after the snapshot was taken. */
class SupersededTurnError extends Error {}

/** Signed-in WeChat identity carried by native adapter metadata. */
interface WechatIdentity {
  /** Daemon account profile ID; one profile can be signed in as different users. */
  account: string | null;
  /** Signed-in username, or null for legacy data recorded before it existed. */
  username: string | null;
}

/** Keeps one opaque identity field verbatim; absent, blank, and non-string values mean none. */
function identityField(value: unknown): string | null {
  // The adapter compares both identity fields by exact string equality; trimming or case
  // folding here could merge two distinct accounts into one scheduling and storage scope.
  const exact = isString(value) ? value : '';
  return exact === '' ? null : exact;
}

/**
 * Reads the signed-in identity that scopes one message's scheduling and stored context.
 *
 * A daemon account is a profile, not a user: the same account ID can sign in as a new
 * username, so context must be scoped by both fields, used exactly as reported. Messages
 * from transports without WeChat identity return undefined and keep their transport-neutral
 * keys, while a message without a username never shares a namespace with a named login.
 */
function wechatIdentity(message: IncomingMessage): WechatIdentity | undefined {
  const account = identityField(message.metadata?.wechatAccount);
  const username = identityField(message.metadata?.wechatUsername);
  return account === null && username === null ? undefined : { account, username };
}

function conversationKey(chat: ResolvedChat, thread: string, identity?: WechatIdentity): string {
  return JSON.stringify(identity === undefined
    ? [chat.name, null, thread]
    : [chat.name, identity.account, identity.username, thread]);
}

function conversationKeys(chat: ResolvedChat, message: IncomingMessage) {
  const identity = wechatIdentity(message);
  const thread = message.channel ?? message.senderId;
  const sourceKey = conversationKey(chat, thread, identity);
  const memoryKey = JSON.stringify(identity === undefined
    ? [chat.messager.name, chat.name, thread]
    : [chat.messager.name, identity.account, identity.username, thread]);
  return { sourceKey, memoryKey, thread };
}

function scopedDigest(memoryKey: string, value: string): string {
  return createHash('sha256').update(memoryKey).update('\0').update(value).digest('hex');
}

function commandFingerprint(memoryKey: string, text: string): string {
  return scopedDigest(memoryKey, text.trim().replace(/\r\n/g, '\n'));
}

function fitsCommandSend(send: CommandEcho, time: EchoTime): boolean {
  return send.startedAt <= time.receivedAt &&
    send.startedAt - time.createdAt <= COMMAND_ECHO_CLOCK_SKEW_MS &&
    time.createdAt - (send.finishedAt ?? time.receivedAt) <= COMMAND_ECHO_CLOCK_SKEW_MS;
}

/** Find a one-to-one assignment even when identical replies replay out of order. */
function matchCommandEcho(sends: CommandEcho[], incoming: EchoTime): boolean {
  // Each occupied send adds its previous echo to the search. Only move earlier
  // matches once we reach a free send, so a failed search changes nothing.
  const paths = new Map<EchoTime, { send: CommandEcho; time: EchoTime } | undefined>([[incoming, undefined]]);
  for (const time of paths.keys()) {
    for (const send of sends) {
      if (!fitsCommandSend(send, time)) {
        continue;
      }
      if (send.match) {
        if (!paths.has(send.match)) {
          paths.set(send.match, { send, time });
        }
        continue;
      }
      send.match = time;
      for (let move = paths.get(time); move; move = paths.get(move.time)) {
        move.send.match = move.time;
      }
      return true;
    }
  }
  return false;
}

function logTask(chat: ResolvedChat, task: MessagerTask, event: 'run' | 'skipped', reason?: string): void {
  const detail = reason ? ` (${reason})` : '';
  console.log(`[chat:${chat.name}] task ${event} ${JSON.stringify(task.name)} in ${task.chatId}${detail}`);
  chat.trace?.(`task ${event} name=${traceId(task.name)} thread=${traceId(task.chatId)}${detail}`);
}

/** Owns chat pipelines, message handling, and adapter startup/shutdown. */
export class ChatServer {
  private log?: ReturnType<typeof createVerboseLog>;
  private processing?: Promise<void>;
  private ingestion: Promise<void> = Promise.resolve();
  private readonly conversations = new Map<string, ConversationState>();
  private readonly lastActivity = new Map<string, number>();
  private readonly commands = new Map<string, CommandState>();
  private readonly commandEchoes = new Set<CommandEcho>();
  private readonly matchedCommandIds = new Set<string>();
  private readonly pending = new Map<string, ConversationState>();
  private readonly limits: ContextLimits;
  private readonly memory: ConversationMemoryStore;
  private readonly images: ConversationImageStore;
  private readonly videos: ConversationVideoStore;
  private replySlotReady = false;
  private readonly shutdown = new AbortController();
  private readonly started: ResolvedChat[] = [];
  private readonly schedules: ReturnType<typeof taskSchedule>[] = [];
  private startTask?: Promise<void>;
  private closeTask?: Promise<void>;
  private closed = false;
  private startedAt = 0;
  private deliveries = 0;
  private deliveryFailures = 0;
  private processingFailures = 0;
  private filterFailures = 0;
  private lastProcessingError?: string;
  private lastProcessingErrorAt?: string;
  private lastDeliveryAt?: string;

  /** Binds pipeline configuration to the directory selected at invocation. */
  public constructor(
    private readonly options: ChatServerOptions,
    private readonly configDir: string,
    private readonly verbose = false
  ) {
    this.limits = resolveContextLimits(options.tokenUsageMode, options.contextLimits);
    for (const { messager } of options.chats) {
      const limit = messager.memoryTokenLimit;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < MIN_MEMORY_TOKEN_LIMIT || limit > this.limits.maxMemoryTokenLimit)) {
        throw new Error(`messager.memoryTokenLimit must be between ${MIN_MEMORY_TOKEN_LIMIT} and ${this.limits.maxMemoryTokenLimit} for the configured input cap.`);
      }
    }
    this.memory = new ConversationMemoryStore(configDir, this.limits);
    this.images = new ConversationImageStore(configDir, this.limits);
    this.videos = new ConversationVideoStore(configDir, this.limits);
  }

  /** Starts the configured adapters once, cleaning up if startup fails. */
  public start(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('Cannot start a closed ChatServer.'));
    }
    this.startTask ??= this.startChats();
    return this.startTask;
  }

  /** Stops every started adapter, waiting for any pending startup to settle. */
  public close(): Promise<void> {
    this.closed = true;
    this.shutdown.abort();
    this.stopSchedules();
    for (const conversation of this.conversations.values()) {
      clearTimeout(conversation.retryTimer);
    }
    this.closeTask ??= this.closeChats();
    return this.closeTask;
  }

  /** Creates the messager and filter adapters for each configured chat. */
  private buildChats(models: ModelRegistry): ResolvedChat[] {
    const quotaScopes: (() => string)[] = [];
    return this.options.chats.map((definition, index) => {
      const name = `chat-${index + 1}`;
      const log = this.log;
      const trace: Trace | undefined = log && ((line) => log.write(`[${name}] ${line}`));
      const replier = typeof definition.messager.replier === 'string' ? { model: definition.messager.replier } : definition.messager.replier;
      const memoryTokenLimit = definition.messager.memoryTokenLimit ?? this.limits.memoryTokenLimit;
      const model = models.get(replier.model);
      const options = definition.messager.options ?? {};
      const messager = createMessager(definition.messager.name, options, {
        chatName: name, configDir: this.configDir, mainAccount: definition.messager.mainAccount, trace
      });
      const chatIds = Array.isArray(options.chatIds) ? [...new Set(options.chatIds)].sort() : undefined;
      const scope = () => JSON.stringify([definition.messager.name,
        messager.getAccountScope?.() ?? [options.baseUrl, options.accountId], chatIds]);
      quotaScopes.push(scope);
      const imageSettings = { ...definition.messager, imageGen: definition.imageGen };
      const imageGeneration = new ImageGenerationPolicy(imageSettings, definition.messager.apiTools, this.limits.mode, () => {
        // Only identical routes need an ordinal. Other pipelines can move without inheriting usage.
        const identity = scope();
        const ordinal = quotaScopes.slice(0, index).filter(previous => previous() === identity).length;
        const key = createHash('sha256').update(JSON.stringify([identity, ordinal])).digest('hex');
        return path.join(this.configDir, 'image-generation', `${key}.usage.json`);
      }, (line, failed) => {
        const entry = `image_generation ${line}`;
        trace?.(entry);
        const write = failed ? console.warn : console.log;
        write(`[chat:${name}] ${entry}`);
      });
      const imageTool = imageGeneration.enabled && imageGeneration.model
        ? new GenerateImageTool(models.getImageModel(imageGeneration.model), imageGeneration) : undefined;
      const selected = definition.messager.localTools?.filter(tool =>
        imageGeneration.enabled || (isString(tool) ? tool : tool.type) !== 'image_generation');
      const music = enabledMusic(definition);
      const musicTool = music && new GenerateMusicTool(models.getMusicModel(music.model), music);
      const localTools = createTools(selected, this.limits, imageTool, musicTool);
      const speech = definition.stt === undefined ? undefined : {
        ...definition.stt, transcriber: models.getTranscriber(definition.stt.model)
      };
      return {
        name, trace,
        tasks: definition.messager.tasks,
        mainAccount: definition.messager.mainAccount,
        replier: new ModelReplier(
          model, localTools, definition.messager.persona,
          memoryTokenLimit, definition.tts !== undefined, definition.messager.apiTools, imageGeneration, replier.maxVideoFramesPerMinute, this.limits
        ),
        replierModel: replier.model,
        compactMemory: this.limits.mode === 'low' ? undefined : (older, budget) => model.generate(
          JSON.stringify(modelMemory(older)), summaryInstructions(budget), this.shutdown.signal, { localTools: [], apiTools: [] }
        ),
        memoryTokenLimit,
        imageLookupEnabled: localTools.some((tool) => ['read_image', 'read_video'].includes(tool.definition.name)),
        imageEditEnabled: imageTool !== undefined && imageGeneration.maxEditRefs !== 0,
        contextFile: new MessagerContextFile(this.configDir, definition.messager.name),
        tts: definition.tts === undefined ? undefined : new VoiceSynthesizer(
          models.getSynthesizer(definition.tts.model), definition.tts.options
        ),
        stt: speech === undefined ? undefined : new VoiceTranscriber(
          speech.transcriber, speech.model, speech.audioConversionCmd
        ),
        videoStt: speech === undefined ? undefined : new VideoTranscriber(
          speech.transcriber, speech.model, speech.audioConversionCmd
        ),
        messager,
        filters: definition.filters.map((spec) =>
          createFilter(spec.type, spec.options ?? {}, {
            chatName: name,
            configDir: this.configDir,
            messagerType: definition.messager.name,
            model: spec.model === undefined ? undefined : models.get(spec.model),
            modelReference: spec.model,
            musicGenerationEnabled: music !== undefined,
            imageGenerationEnabled: imageGeneration.enabled,
            maxImageEditRefs: imageGeneration.maxEditRefs,
            maxVideoFramesPerMinute: spec.maxVideoFramesPerMinute,
            signal: this.shutdown.signal
          })
        )
      };
    });
  }

  private async startChats(): Promise<void> {
    try {
      this.startedAt = Date.now();
      if (this.verbose) {
        this.log = createVerboseLog(this.configDir);
        this.log.write(`starting pipelines=${this.options.chats.length} replyDelayMs=${MIN_REPLY_DELAY_MS}..${MAX_REPLY_DELAY_MS}`);
      }
      await this.memory.start();
      await this.images.start();
      await this.videos.start();
      const references = this.options.chats.flatMap((chat) => [
        typeof chat.messager.replier === 'string' ? chat.messager.replier : chat.messager.replier.model,
        ...(chat.music && enabledMusic(chat) ? [chat.music.model] : []),
        ...(chat.imageGen && supportsImageGeneration({ ...chat.messager, imageGen: chat.imageGen }) ? [chat.imageGen.model] : []),
        ...(chat.stt === undefined ? [] : [chat.stt.model]),
        ...(chat.tts === undefined ? [] : [chat.tts.model]),
        ...chat.filters.flatMap((filter) => filter.model === undefined ? [] : [filter.model])
      ]);
      const models = await ModelRegistry.load(this.configDir, references, this.limits);
      if (this.closed) {
        return;
      }
      const chats = this.buildChats(models);
      for (const chat of chats) {
        if (this.closed) {
          break;
        }
        this.started.push(chat);
        await chat.messager.start((message) => {
          // Keep asynchronous source selection in transport order, before the snapshot message cap.
          this.ingestion = this.ingestion.then(() => this.receiveMessage(chat, message)).catch((error: unknown) => {
            chat.trace?.('ingestion failed, see console');
            console.error(`[chat:${chat.name}] failed to receive message:`, error);
          });
        });
      }
      if (!this.closed) {
        for (const chat of chats) {
          this.scheduleTasks(chat);
        }
      }
    } catch (error) {
      this.log?.write('startup failed, see console');
      this.closed = true;
      this.shutdown.abort();
      this.stopSchedules();
      await this.ingestion;
      await this.processing;
      await this.stopChats().catch((cleanupError: unknown) => {
        console.error('[chat] failed to clean up after startup:', cleanupError);
      });
      throw error;
    }
  }

  private scheduleTasks(chat: ResolvedChat): void {
    chat.tasks?.forEach((task, index) => {
      const job = taskSchedule(task.cron);
      this.schedules.push(job);
      const key = JSON.stringify([chat.name, index]);
      let nextRun = job.nextRun();
      job.schedule(async () => {
        if (this.closed) {
          return;
        }
        // Croner reports the callback start time. Keep the planned instant even if the timer fires late.
        const startedAt = job.currentRun() ?? new Date();
        const scheduledAt = nextRun && nextRun <= startedAt ? nextRun : startedAt;
        nextRun = job.nextRun();
        if (this.conversations.has(key)) {
          logTask(chat, task, 'skipped', 'already queued or running');
          return;
        }
        try {
          const message: IncomingMessage = {
            channel: task.chatId, senderId: task.chatId, text: task.prompt,
            timestamp: scheduledAt.toISOString(),
            metadata: chat.messager.getTaskMetadata?.()
          };
          // Reserve the task before awaiting the adapter so concurrent ticks cannot overlap.
          const { conversation, sourceKey } = this.getConversation(chat, message, { key, spec: task });
          const hours = task.silentChatOnly ?? 0;
          if (hours > 0) {
            const cutoff = scheduledAt.getTime() - hours * 3_600_000;
            const recentlyActive = () => {
              const observed = this.lastActivity.get(sourceKey);
              return observed !== undefined && observed >= cutoff;
            };
            const latest = recentlyActive() ? null : await chat.messager.getLastMessageTime?.(message, this.shutdown.signal);
            if (this.closed) {
              return;
            }
            // The stream can deliver a newer message while the thread preview is in flight.
            if (recentlyActive() || (typeof latest === 'number' && latest >= cutoff)) {
              this.conversations.delete(key);
              logTask(chat, task, 'skipped', `chat active within ${hours}h`);
              return;
            }
            if (latest !== null && !Number.isFinite(latest)) {
              this.conversations.delete(key);
              logTask(chat, task, 'skipped', 'unable to verify silence');
              return;
            }
          }
          this.pending.set(key, conversation);
          this.startProcessing();
        } catch (error) {
          this.conversations.delete(key);
          if (!this.closed) {
            logTask(chat, task, 'skipped', 'unable to verify chat');
            console.error(`[chat:${chat.name}] failed to queue task "${task.name}":`, error);
          }
        }
      });
    });
  }

  private stopSchedules(): void {
    for (const job of this.schedules.splice(0)) {
      job.stop();
    }
  }

  private async closeChats(): Promise<void> {
    // Startup already reports its error and cleans up partially started adapters.
    await this.startTask?.catch(() => {});
    await this.ingestion;
    await this.processing;
    await this.stopChats();
  }

  private async stopChats(): Promise<void> {
    const running: Promise<void>[] = [];
    for (const command of this.commands.values()) {
      clearTimeout(command.timer);
      if (command.running) {
        running.push(command.running);
      }
    }
    await Promise.all(running);
    this.commands.clear();
    this.matchedCommandIds.clear();
    for (const echo of this.commandEchoes) {
      this.forgetCommandEcho(echo);
    }
    for (const conversation of this.conversations.values()) {
      clearTimeout(conversation.retryTimer);
    }
    this.pending.clear();
    this.conversations.clear();
    this.lastActivity.clear();
    const stopping = this.started.splice(0);
    const results = await Promise.allSettled([this.memory.close(), this.images.close(), this.videos.close(), ...stopping.map(async (chat) => {
      await chat.messager.stop?.();
    })]);
    this.log?.write('stopped');
    await this.log?.close();
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') {
      throw failure.reason;
    }
  }

  /** Keep only timestamps for task targets, independent of sender filters and buffer eviction. */
  private recordActivity(chat: ResolvedChat, message: IncomingMessage, thread: string, time: number): void {
    if (!chat.tasks?.some(task => task.chatId === thread && (task.silentChatOnly ?? 0) > 0)) {
      return;
    }
    const key = conversationKey(chat, thread, wechatIdentity(message));
    this.lastActivity.set(key, Math.max(this.lastActivity.get(key) ?? time, time));
  }

  /** Discard ignored traffic before it can evict useful messages from the buffer. */
  private async receiveMessage(chat: ResolvedChat, message: IncomingMessage): Promise<void> {
    if (this.closed) {
      return;
    }
    const sources = message.messages?.length ? message.messages : [message];
    if (chat.tasks?.length) {
      const now = Date.now();
      for (const source of sources) {
        const time = Date.parse(source.timestamp ?? message.timestamp ?? '');
        this.recordActivity(chat, message, message.channel ?? message.senderId, Number.isFinite(time) ? Math.min(now, time) : now);
      }
    }
    const { thread, memoryKey } = conversationKeys(chat, message);
    chat.trace?.(`received thread=${traceId(thread)} ${traceMessages(sources)}`);
    // Commands and their echoes stay out of reply decisions and the pending turn.
    let selected: ConversationMessage[] = [];
    for (const source of sources) {
      const isSelf = source.isSelf ?? message.isSelf;
      if (isSelf && this.consumeCommandEcho(memoryKey, source, message.timestamp)) {
        continue;
      }
      const command = source.text.trim();
      if (command !== '/status' && command !== '/sum') {
        selected.push(source);
        continue;
      }
      const allowed = command === '/sum'
        ? !isSelf && source.senderId !== message.metadata?.wechatUsername &&
          await this.canRequestSummary(chat, source, thread)
        : !isSelf && chat.mainAccount !== undefined && source.senderId === chat.mainAccount &&
          message.channel === chat.mainAccount;
      if (this.closed) {
        return;
      }
      const outcome = allowed ? this.scheduleCommand(chat, {
        command, channel: thread, senderId: source.senderId, text: '', metadata: message.metadata
      }, memoryKey) : 'ignored';
      console.log(`[chat:${chat.name}] command ${command} from ${source.senderId} in ${thread} (${outcome})`);
    }
    if (!selected.length) {
      return;
    }
    try {
      selected = await this.selectMessages(chat, selected, thread);
    } catch {
      chat.trace?.('initial sender selection failed, retrying in worker');
      this.enqueueMessage(chat, { ...message, messages: selected });
      return;
    }
    if (chat.stt === undefined) {
      const count = selected.filter((source) => source.audio !== undefined).length;
      if (count > 0) {
        chat.trace?.(`skipped voice count=${count} reason=no STT model`);
        console.log(`[chat:${chat.name}] skipped ${count} voice message(s) in ${message.channel ?? message.senderId}: no STT model configured`);
        selected = selected.filter((source) => source.audio === undefined);
      }
    }
    if (selected.length > 0) {
      this.enqueueMessage(chat, { ...message, messages: selected });
    }
  }

  /** Check sender exclusions only. A failed check must not route the command to the ordinary worker. */
  private async canRequestSummary(chat: ResolvedChat, source: ConversationMessage, thread: string): Promise<boolean> {
    try {
      return (await this.selectMessages(chat, [source], thread)).includes(source);
    } catch {
      chat.trace?.('ignored /sum because sender selection failed');
      return false;
    }
  }

  /** Logs exclusions at ingestion and when a changed ignore list prunes queued context. */
  private async selectMessages(
    chat: ResolvedChat,
    messages: readonly ConversationMessage[],
    conversationId: string,
    ignoredSenderIds?: Set<string>
  ): Promise<ConversationMessage[]> {
    let selected = [...messages];
    for (const filter of chat.filters) {
      if (filter.selectMessages === undefined) {
        continue;
      }
      const next = [...await filter.selectMessages(selected, ignoredSenderIds)];
      const retained = new Set(next);
      const excluded = selected.filter((source) => !retained.has(source));
      if (excluded.length > 0) {
        chat.trace?.(`excluded by sender selection messages=${excluded.map(source => traceId(source.id))}`);
        const senders = [...new Set(excluded.map((source) => source.senderId))].join(', ');
        console.log(`[chat:${chat.name}] dropped ${excluded.length} message(s) in ${conversationId} from ${senders} by filter "${filter.name}"`);
      }
      selected = next;
    }
    return selected;
  }

  /** Scheduled and inbound turns must agree on both the login and the destination. */
  private getConversation(chat: ResolvedChat, message: IncomingMessage, task?: { key: string; spec: MessagerTask }) {
    const { sourceKey, memoryKey } = conversationKeys(chat, message);
    const key = task?.key ?? sourceKey;
    const existing = this.conversations.get(key);
    if (existing) {
      return { key, sourceKey, conversation: existing };
    }
    const conversation: ConversationState = {
      task: task && { spec: task.spec, sourceKey },
      chat, memoryKey, latest: message, messages: [], revision: 0, ignoredThrough: 0,
      processing: false, hasPendingMessages: false, selfRevision: 0, retryAttempts: 0
    };
    this.conversations.set(key, conversation);
    return { key, sourceKey, conversation };
  }

  /** Updates bounded context without adding duplicate conversation entries. */
  private enqueueMessage(chat: ResolvedChat, message: IncomingMessage): void {
    if (this.closed) {
      return;
    }
    const regularMessages = message.messages ?? [message];
    const thread = message.channel ?? message.senderId;
    const { key, conversation } = this.getConversation(chat, message);
    conversation.latest = message;
    if (regularMessages.some((source) => !source.isSelf)) {
      conversation.hasPendingMessages = true;
      conversation.retryAttempts = 0;
      clearTimeout(conversation.retryTimer);
      conversation.retryTimer = undefined;
    }
    for (const source of regularMessages) {
      conversation.messages.push({
        revision: ++conversation.revision,
        message: {
          id: source.id ?? `message:${randomUUID()}`,
          text: source.text,
          quote: source.quote,
          quoteTarget: source.quoteTarget,
          senderId: source.senderId,
          senderName: source.senderName,
          isSelf: source.isSelf === true,
          images: source.images,
          audio: source.audio,
          video: source.video,
          timestamp: source.timestamp && Number.isFinite(Date.parse(source.timestamp))
            ? new Date(Math.min(Date.now(), Date.parse(source.timestamp))).toISOString()
            : new Date().toISOString()
        }
      });
      if (source.isSelf) {
        conversation.selfRevision = conversation.revision;
        // Invalidate a response being generated from context preceding a manual reply.
        if (conversation.processing && conversation.messages.some((entry) => !entry.message.isSelf)) {
          conversation.hasPendingMessages = true;
        }
      }
    }
    conversation.messages = conversation.messages.slice(-MAX_MESSAGES_PER_SNAPSHOT);
    chat.trace?.(`buffered thread=${traceId(thread)} count=${conversation.messages.length} revision=${conversation.revision} ` +
      `pending=${conversation.hasPendingMessages} processing=${conversation.processing}`);
    if (!conversation.processing && conversation.hasPendingMessages) {
      // Updating an existing Map entry preserves its FIFO position.
      this.pending.set(key, conversation);
    }
    if (this.pending.size > 0) {
      this.startProcessing();
    }
  }

  /** Runs a single worker; polling can keep updating context while it waits. */
  private startProcessing(): void {
    if (this.closed || this.processing !== undefined) {
      return;
    }
    this.processing = Promise.resolve().then(() => this.processConversations()).catch((error: unknown) => {
      if (!this.closed) {
        console.error('[chat] conversation queue failed:', error);
      }
    }).finally(() => {
      this.processing = undefined;
      if (!this.closed && this.pending.size > 0) {
        this.startProcessing();
      }
    });
  }

  /** Takes the oldest pending conversation after the send slot becomes ready. */
  private async processConversations(): Promise<void> {
    while (!this.closed && this.pending.size > 0) {
      if (!this.replySlotReady) {
        const wait = randomInt(MIN_REPLY_DELAY_MS, MAX_REPLY_DELAY_MS + 1);
        this.log?.write(`waiting for reply slot waitMs=${wait} queued=${this.pending.size}`);
        await delay(wait, undefined, { signal: this.shutdown.signal });
        this.replySlotReady = true;
      }
      if (this.closed) {
        return;
      }
      const next = this.pending.entries().next();
      if (next.done) {
        break;
      }
      const [key, conversation] = next.value;
      this.pending.delete(key);
      conversation.processing = true;
      const revision = conversation.revision;
      const { trace } = conversation.chat;
      trace?.(`turn started thread=${traceId(conversation.latest.channel ?? conversation.latest.senderId)} revision=${revision} queuedBehind=${this.pending.size}`);
      try {
        conversation.hasPendingMessages = false;
        const selfRevision = conversation.selfRevision;
        const { task, chat } = conversation;
        if (task) {
          try {
            await chat.messager.verifyTaskIdentity?.(conversation.latest, this.shutdown.signal);
          } catch (error) {
            logTask(chat, task.spec, 'skipped', 'unable to verify login');
            throw error;
          }
          if (conversation.retryAttempts === 0) {
            logTask(chat, task.spec, 'run');
          }
        }
        const context = task ? this.conversations.get(task.sourceKey) : conversation;
        const buffer = context?.messages ?? [];
        const ignored = new Set(buffer.filter(entry => entry.revision <= (context?.ignoredThrough ?? 0))
          .map(entry => entry.message));
        let selected = buffer.map(entry => entry.message);
        const ignoredSenderIds = new Set<string>();
        // Exclusions apply before all decision filters, regardless of their order.
        try {
          selected = await this.selectMessages(conversation.chat, selected,
            conversation.latest.channel ?? conversation.latest.senderId, ignoredSenderIds);
        } catch (error) {
          this.filterFailures += 1;
          throw error;
        }
        const retained = new Set(selected);
        conversation.messages = conversation.messages.filter((entry) => entry.revision > revision || retained.has(entry.message));
        // Split before redaction or transcription can replace or drop a source.
        const prepare = async (sources: ConversationMessage[]) => {
          if (ignoredSenderIds.size) {
            sources = sources.map(message => redactIgnoredQuote(message, ignoredSenderIds));
          }
          if (conversation.chat.stt !== undefined) {
            trace?.('checking voice input');
            return conversation.chat.stt.transcribe(sources, this.shutdown.signal);
          }
          return sources.filter(source => source.audio === undefined);
        };
        const messages = await prepare(selected.filter(source => !ignored.has(source)));
        const latestIncoming = task ? conversation.latest : [...messages].reverse().find((source) => !source.isSelf);
        if (latestIncoming === undefined) {
          trace?.('no incoming messages after selection');
          continue;
        }
        const taskPrompt = task?.spec.prompt;
        const snapshot: IncomingMessage = {
          ...conversation.latest,
          ...latestIncoming,
          taskPrompt,
          metadata: redactIgnoredMetadata(conversation.latest.metadata, ignoredSenderIds, conversation.latest.senderId),
          text: taskPrompt ?? messages.map((message) =>
            `${message.timestamp ?? ''} ${message.senderId}: ${message.text}`.trim()).join('\n'),
          messages,
          ignoredMessages: ignored.size ? await prepare(selected.filter(source => ignored.has(source))) : undefined
        };
        if (await this.handleMessage(conversation, snapshot, selfRevision, ignoredSenderIds, revision)) {
          // Preserve arrivals during generation/delivery for the next turn.
          conversation.messages = conversation.messages.filter((entry) => entry.revision > revision);
        }
        conversation.retryAttempts = 0;
      } catch (error) {
        if (error instanceof SupersededTurnError) {
          trace?.('turn superseded by self message');
        }
        if (!this.closed && !(error instanceof SupersededTurnError)) {
          this.processingFailures += 1;
          this.lastProcessingError = error instanceof PendingMediaError ? 'media pending' :
            error instanceof ResponsesApiError ? `model request failed${error.status === undefined ? '' : ` (HTTP ${error.status})`}` :
              'processing/filter error (see server log)';
          this.lastProcessingErrorAt = new Date().toISOString();
          trace?.(`turn failed reason=${this.lastProcessingError}`);
          console.error(`[chat:${conversation.chat.name}] failed to process conversation:`, error);
          if (error instanceof PendingMediaError && !conversation.hasPendingMessages) {
            this.scheduleRetry(key, conversation);
          }
        }
      } finally {
        conversation.processing = false;
        // Tasks borrow another conversation's buffer. Their own empty buffer cannot cancel a retry.
        if (conversation.task === undefined &&
          !conversation.messages.some(entry => entry.revision > conversation.ignoredThrough && !entry.message.isSelf)) {
          conversation.hasPendingMessages = false;
          clearTimeout(conversation.retryTimer);
          conversation.retryTimer = undefined;
        }
        if (conversation.messages.length === 0 && conversation.retryTimer === undefined) {
          this.conversations.delete(key);
        } else if (!this.closed && conversation.hasPendingMessages) {
          // New arrivals and bounded pre-delivery retries return at the FIFO tail.
          this.pending.set(key, conversation);
        }
        trace?.(`turn finished retained=${conversation.messages.length} requeued=${this.pending.has(key)} retry=${conversation.retryTimer !== undefined}`);
      }
    }
    this.replySlotReady = false;
  }

  /** Retries pending media; model generations manage their own retry policy. */
  private scheduleRetry(key: string, conversation: ConversationState): void {
    if (conversation.retryAttempts >= MAX_PENDING_MEDIA_RETRIES || this.closed) {
      return;
    }
    conversation.retryAttempts += 1;
    const wait = PENDING_MEDIA_RETRY_DELAY_MS * 2 ** (conversation.retryAttempts - 1);
    conversation.chat.trace?.(`media retry scheduled attempt=${conversation.retryAttempts} waitMs=${wait}`);
    conversation.retryTimer = setTimeout(() => {
      conversation.retryTimer = undefined;
      if (!this.closed && this.conversations.get(key) === conversation) {
        conversation.hasPendingMessages = true;
        if (!conversation.processing) {
          this.pending.set(key, conversation);
        }
        this.startProcessing();
      }
    }, wait);
  }

  /** Returns true when a snapshot is consumed by successful delivery or replier silence. */
  private async handleMessage(conversation: ConversationState, message: IncomingMessage, selfRevision: number,
    ignoredSenderIds: ReadonlySet<string> = new Set(), revision = conversation.revision): Promise<boolean> {
    const { chat, memoryKey } = conversation;
    if (this.closed) {
      return false;
    }
    console.log(`[chat:${chat.name}] processing ${message.messages?.length ?? 1} message(s) in ${message.channel ?? message.senderId}`);
    chat.trace?.(`processing ${traceMessages(snapshotSources(message))}`);
    // Loading, updating notes and recording delivery share a single compaction attempt per turn.
    const { compactMemory } = chat;
    let compact: MemoryCompactor | undefined = compactMemory && ((older, budget) => {
      compact = undefined;
      return compactMemory(older, budget);
    });
    const generatedImages = new Map<ImageFile, string | undefined>();
    const cacheGeneratedImages = async (images: readonly ImageFile[]): Promise<void> => {
      const uncached = images.filter((image) => !generatedImages.has(image));
      if (uncached.length === 0) {
        return;
      }
      // Remember attempts too: a cache error must not cause duplicate writes later in this turn.
      uncached.forEach((image) => generatedImages.set(image, undefined));
      try {
        const ids = await this.images.saveGenerated(memoryKey, uncached);
        uncached.forEach((image, index) => generatedImages.set(image, ids[index]));
      } catch (error) {
        console.warn(`[chat:${chat.name}] unable to cache generated images:`, error);
      }
    };
    const canRead = ignoredSenderIds.size ? (senderId: string) => !ignoredSenderIds.has(senderId) : undefined;
    message = {
      ...message, contextLimits: this.limits, additionalContext: await chat.contextFile?.load(),
      imageAccess: chat.imageLookupEnabled ? this.images.forConversation(memoryKey, canRead) : undefined,
      videoAccess: chat.imageLookupEnabled ? this.videos.forConversation(memoryKey,
        (source) => chat.messager.restoreVideo?.(source), canRead) : undefined,
      videoTranscription: chat.videoStt,
      onGeneratedImages: cacheGeneratedImages
    };
    if (message.videoAccess) {
      for (const source of snapshotSources(message)) {
        if (source.video) {
          try {
            await message.videoAccess.remember(source);
          } catch (error) {
            console.warn('[videos] unable to retain video source:', error);
          }
        }
      }
    }
    try {
      message = { ...message, memory: await this.memory.load(memoryKey, chat.memoryTokenLimit, compact) };
    } catch (error) {
      console.error(`[chat:${chat.name}] failed to load conversation memory:`, error);
      message = { ...message, memory: { notes: [], replies: [] } };
    }
    if (this.closed) {
      return false;
    }

    let outcome = conversation.task !== undefined ? FilterOutcome.Allowed : FilterOutcome.Optional;
    if (outcome === FilterOutcome.Optional && chat.filters.length > 0) {
      const evaluation = await evaluateFilters(chat.filters, message, chat.trace);
      if ('error' in evaluation) {
        if (!(evaluation.error instanceof PendingMediaError)) {
          this.filterFailures += 1;
        }
        throw evaluation.error;
      }
      if (evaluation.outcome === FilterOutcome.Denied) {
        // Arrivals while this snapshot was being evaluated belong to the next decision.
        conversation.ignoredThrough = revision;
        chat.trace?.('filter denied reply, retaining context for the next turn');
        const reason = evaluation.decidedBy ? ` by filter "${evaluation.decidedBy}"` : '';
        console.log(`[chat:${chat.name}] reply denied${reason} in ${message.channel ?? message.senderId}, keeping ${message.messages?.length ?? 1} message(s) for context`);
        return false;
      }
      outcome = evaluation.outcome;
    }
    if (this.closed) {
      return false;
    }

    if (conversation.selfRevision !== selfRevision) {
      throw new SupersededTurnError();
    }
    chat.trace?.(`replier started filterOutcome=${outcome}`);
    if (chat.imageEditEnabled && !message.imageAccess) {
      message = withImageEditAccess(message, this.images.forConversation(memoryKey, canRead));
    }
    const result = await chat.replier.replyTo(message, outcome, this.shutdown.signal);
    chat.trace?.(`replier decision=${result.reply ? 'reply' : 'silent'}`);
    // Custom repliers may return image bytes without invoking the immediate artifact sink.
    await cacheGeneratedImages(result.reply?.images ?? []);
    const generatedImageIds = (result.reply?.images ?? []).map((image) => generatedImages.get(image))
      .filter((id): id is string => id !== undefined);
    if (conversation.selfRevision !== selfRevision) {
      throw new SupersededTurnError();
    }
    if (this.closed) {
      return false;
    }
    try {
      const sources = [...snapshotSources(message)];
      // Retrieved images retain their original provenance when generating new notes.
      try {
        for (const image of await message.imageAccess?.list() ?? []) {
          if (!sources.some((source) => source.id === image.messageId)) {
            sources.push({ id: image.messageId, text: '', senderId: image.senderId, timestamp: image.timestamp });
          }
        }
      } catch (error) {
        console.warn('[images] unable to load image sources for memory:', error);
      }
      try {
        for (const video of await message.videoAccess?.list() ?? []) {
          if (!sources.some((source) => source.id === video.messageId)) {
            sources.push({ id: video.messageId, text: '', senderId: video.senderId, timestamp: video.timestamp });
          }
        }
      } catch (error) {
        console.warn('[videos] unable to load video sources for memory:', error);
      }
      await this.memory.update(memoryKey, result.memoryUpdates, sources, chat.memoryTokenLimit, compact);
    } catch (error) {
      console.error(`[chat:${chat.name}] failed to save conversation notes:`, error);
    }
    let reply = result.reply;
    if (reply !== undefined && generatedImageIds.length > 0) {
      reply = { ...reply, imageIds: generatedImageIds };
    }
    if (conversation.selfRevision !== selfRevision) {
      throw new SupersededTurnError();
    }
    if (this.closed) {
      return false;
    }
    if (reply === undefined) {
      console.log(`[chat:${chat.name}] skipped reply to ${message.messages?.length ?? 1} message(s) in ${message.channel ?? message.senderId}: replier "${chat.replierModel}" chose not to reply`);
      return true;
    }
    if (reply.voice) {
      if (chat.tts === undefined) {
        throw new Error('Voice reply requested without a configured TTS model.');
      }
      reply = { ...reply, audio: await chat.tts.synthesize(reply.text, this.shutdown.signal) };
      if (conversation.selfRevision !== selfRevision) {
        throw new SupersededTurnError();
      }
      if (this.closed) {
        return false;
      }
    }
    const delivered = await this.deliverReply(chat, message, reply, () => {
      // A command can hold the adapter's delivery queue after generation finishes.
      if (conversation.selfRevision !== selfRevision) {
        throw new SupersededTurnError();
      }
    });
    if (generatedImageIds.length > 0) {
      try {
        await this.images.recordGeneratedDelivery(memoryKey, generatedImageIds, delivered);
      } catch (error) {
        console.warn(`[chat:${chat.name}] unable to record generated image delivery:`, error);
      }
    }
    if (delivered) {
      // A persistence failure must not turn confirmed delivery into a retry.
      try {
        await this.memory.recordReply(memoryKey, reply, chat.memoryTokenLimit, compact);
      } catch (error) {
        console.error(`[chat:${chat.name}] failed to record delivered reply:`, error);
      }
      return true;
    }
    return false;
  }

  /** Schedule commands independently of the conversation worker and its random delay. */
  private scheduleCommand(chat: ResolvedChat, request: CommandRequest, memoryKey: string): string {
    const key = request.command + memoryKey;
    const previous = this.commands.get(key);
    const now = Date.now();
    if (previous && request.command === '/status') {
      return 'skipped: already queued or running';
    }
    if (previous && (previous.running || previous.expiresAt > now)) {
      return 'skipped: cooldown';
    }
    clearTimeout(previous?.timer);
    const state: CommandState = {
      expiresAt: now + (request.command === '/sum' ? SUMMARY_COOLDOWN_MS : 0),
      timer: setTimeout(() => {
        if (this.closed) {
          return;
        }
        const run = request.command === '/status'
          ? this.handleStatus(chat, request)
          : this.handleSummary(chat, request, memoryKey);
        state.running = run.catch((error: unknown) => {
          if (!this.closed) {
            this.processingFailures += 1;
            this.lastProcessingError = `${request.command} failed (see server log)`;
            this.lastProcessingErrorAt = new Date().toISOString();
            console.error(`[chat:${chat.name}] command ${request.command} failed in ${request.channel}:`, error);
          }
        }).finally(() => {
          state.running = undefined;
          const remaining = state.expiresAt - Date.now();
          if (this.closed || remaining <= 0) {
            this.commands.delete(key);
          } else {
            state.timer = setTimeout(() => this.commands.delete(key), remaining);
            state.timer.unref();
          }
        });
      }, COMMAND_DELAY_MS)
    };
    this.commands.set(key, state);
    return 'queued';
  }

  /** Read saved context only. Pending messages belong exclusively to the ordinary turn. */
  private async handleSummary(chat: ResolvedChat, request: CommandRequest, memoryKey: string): Promise<void> {
    const { signal } = this.shutdown;
    await chat.messager.verifyTaskIdentity?.(request, signal);
    signal.throwIfAborted();
    const [memory, context] = await Promise.all([
      this.memory.snapshot(memoryKey, chat.memoryTokenLimit), chat.contextFile?.load()
    ]);
    signal.throwIfAborted();
    const text = await chat.replier.summarize(request.channel, memory, context, signal);
    signal.throwIfAborted();
    await this.deliverReply(chat, request, { text, channel: request.channel });
  }

  /** Uses only local observations and always replies directly to the controller. */
  private async handleStatus(chat: ResolvedChat, message: IncomingMessage): Promise<void> {
    if (chat.mainAccount === undefined || message.senderId !== chat.mainAccount ||
      message.channel !== chat.mainAccount || this.closed) {
      return;
    }
    const health = chat.messager.getStatus?.();
    const minutes = Math.floor((Date.now() - this.startedAt) / 60000);
    const queued = [...this.conversations.values()].filter((item) => item.hasPendingMessages);
    const buffered = queued.reduce((total, item) => total + item.messages.length, 0);
    const age = (value: string | undefined) => value === undefined ? 'none' :
      `${Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60_000))}m ago`;
    const text = [
      `ChatServer running; uptime ${Math.floor(minutes / 60)}h ${minutes % 60}m; pipelines ${this.started.length}/${this.options.chats.length}`,
      `Queue: ${queued.length} conversations, ${buffered} messages; retries ${[...this.conversations.values()].filter((item) => item.retryTimer !== undefined).length}`,
      `Processing errors: ${this.processingFailures} (filters ${this.filterFailures})`,
      `Last processing error: ${this.lastProcessingError ?? 'none'} (${age(this.lastProcessingErrorAt)})`,
      `Deliveries: ${this.deliveries}; failures ${this.deliveryFailures}; last ${age(this.lastDeliveryAt)}`,
      `Adapter: ${chat.messager.name}${health === undefined ? '' : health.active ? ' active' : ' stopped'}; stream failures ${health?.consecutiveFailures ?? 0}`,
      `Last event: ${age(health?.lastEventAt)}; stream activity: ${age(health?.lastStreamActivityAt)}; last error: ${health?.lastError ?? 'none'} (${age(health?.lastErrorAt)})`,
      `Delay: ${MIN_REPLY_DELAY_MS / 60_000}–${MAX_REPLY_DELAY_MS / 60_000}m; memory: ${this.limits.mode === 'low' ? `${MEMORY_RETENTION_MS / 86_400_000} days` : 'no expiry'}/${chat.memoryTokenLimit} tokens`
    ].join('\n');
    await this.deliverReply(chat, message, { text: limitReplyText(text), direct: true });
  }

  /** Match the original message time, since stream replay can arrive long after the send. */
  private consumeCommandEcho(memoryKey: string, source: ConversationMessage, timestamp?: string): boolean {
    // Multiple pipelines can receive the same native message. Never spend a
    // second send's fingerprint on another copy of an already matched echo.
    const id = source.id && scopedDigest(memoryKey, source.id);
    if (id && this.matchedCommandIds.has(id)) {
      return true;
    }
    if (!this.commandEchoes.size) {
      return false;
    }
    const fingerprint = commandFingerprint(memoryKey, source.text);
    const now = Date.now();
    const parsed = Date.parse(source.timestamp ?? timestamp ?? '');
    if (!this.matchEchoTime(fingerprint, { createdAt: Number.isFinite(parsed) ? parsed : now, receivedAt: now })) {
      return false;
    }
    if (id) {
      this.matchedCommandIds.add(id);
      if (this.matchedCommandIds.size > MAX_COMMAND_ECHOES) {
        const oldest = this.matchedCommandIds.values().next();
        if (!oldest.done) {
          this.matchedCommandIds.delete(oldest.value);
        }
      }
    }
    return true;
  }

  private matchEchoTime(fingerprint: string, incoming: EchoTime): boolean {
    const sends = [...this.commandEchoes].filter(echo => echo.fingerprint === fingerprint);
    const candidates = sends.filter(send => fitsCommandSend(send, incoming));
    if (!candidates.length || !matchCommandEcho(sends, incoming)) {
      return false;
    }
    // A unique match is final. Keep ambiguous matches only while another
    // identical reply is outstanding.
    if (sends.every(send => send.match)) {
      for (const send of sends) {
        this.forgetCommandEcho(send);
      }
    } else if (candidates.length === 1) {
      this.forgetCommandEcho(candidates[0]);
    }
    return true;
  }

  private forgetCommandEcho(echo: CommandEcho): void {
    this.commandEchoes.delete(echo);
    echo.stopWatching?.();
  }

  private rejectCommandEcho(echo: CommandEcho): void {
    if (!this.commandEchoes.has(echo)) {
      return;
    }
    this.forgetCommandEcho(echo);
    // A provisional match must now belong to another identical send, if one fits.
    if (echo.match) {
      this.matchEchoTime(echo.fingerprint, echo.match);
    }
  }

  private watchCommandFailure(echo: CommandEcho, watch: NonNullable<UnconfirmedDeliveryError['lateFailure']>): void {
    // An early echo or cache eviction may already have released this send.
    if (!this.commandEchoes.has(echo)) {
      watch.dispose();
      return;
    }
    const reject = () => this.rejectCommandEcho(echo);
    echo.stopWatching = () => {
      watch.signal.removeEventListener('abort', reject);
      watch.dispose();
    };
    if (watch.signal.aborted) {
      reject();
    } else {
      watch.signal.addEventListener('abort', reject, { once: true });
    }
  }

  /** Start matching just before submission, since an echo can precede confirmation. */
  private trackCommandEcho(chat: ResolvedChat, message: IncomingMessage, text: string): CommandEcho {
    const fingerprint = commandFingerprint(conversationKeys(chat, message).memoryKey, text);
    const echo = { fingerprint, startedAt: Date.now() };
    this.commandEchoes.add(echo);
    if (this.commandEchoes.size > MAX_COMMAND_ECHOES) {
      const oldest = this.commandEchoes.values().next();
      if (!oldest.done) {
        this.forgetCommandEcho(oldest.value);
      }
    }
    return echo;
  }

  /** Commands have already waited their own fixed delay. */
  private async deliverReply(chat: ResolvedChat, message: IncomingMessage, reply: OutgoingMessage,
    beforeSend?: () => void): Promise<boolean> {
    if (this.closed) {
      return false;
    }
    let echo: CommandEcho | undefined;
    if (message.command === undefined) {
      this.replySlotReady = false;
    } else if (chat.messager.signalsCommandSubmission) {
      beforeSend = () => {
        echo ??= this.trackCommandEcho(chat, message, reply.text);
      };
    } else {
      // Legacy adapters can echo synchronously from reply() without a callback.
      echo = this.trackCommandEcho(chat, message, reply.text);
    }
    try {
      chat.trace?.('delivery started');
      await chat.messager.reply(message, reply, this.shutdown.signal, beforeSend);
      const destination = reply.direct ? message.senderId : reply.channel ?? message.channel ?? message.senderId;
      this.recordActivity(chat, message, destination, Date.now());
      chat.trace?.('delivery confirmed');
      this.deliveries += 1;
      this.lastDeliveryAt = new Date().toISOString();
      return true;
    } catch (error) {
      if (error instanceof SupersededTurnError) {
        this.replySlotReady = true;
        throw error;
      }
      if (error instanceof UnconfirmedDeliveryError) {
        if (echo && error.lateFailure) {
          this.watchCommandFailure(echo, error.lateFailure);
        } else {
          error.lateFailure?.dispose();
        }
      } else if (echo) {
        this.rejectCommandEcho(echo);
      }
      this.deliveryFailures += 1;
      chat.trace?.('delivery failed, see console');
      console.error(
        `[chat:${chat.name}] failed to send reply via "${chat.messager.name}": ` +
          `${(error as Error).message}`
      );
      return false;
    } finally {
      if (echo) {
        echo.finishedAt = Date.now();
      }
    }
  }
}
