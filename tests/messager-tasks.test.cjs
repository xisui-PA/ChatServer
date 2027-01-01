const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ConfigError, loadConfig } = require('../src/config');
const { ChatServer, WechatMessagerAdapter, IgnoreSenderFilter, FilterOutcome } = require('../src/server');
const { ModelRegistry } = require('../src/models/runtime');
const { VoiceTranscriber } = require('../src/models/voice-transcriber');
const { PENDING_MEDIA_RETRY_DELAY_MS } = require('../src/limit');
const { CurrentTimeTool } = require('../src/tools/current-time');
const { pngFixture } = require('./png-fixture.cjs');

const task = { name: 'evening', chatId: 'team@chatroom', prompt: 'Summarize today’s decisions.', cron: '0 21 * * *' };

async function configFixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-tasks-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const load = async tasks => {
    const messager = { name: 'wechat', replier: 'test/model', tasks, localTools: [],
      options: { tokenEnv: 'CHATSERVER_FIXTURE_TOKEN', tokenFile: 'token' } };
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({ chats: [{ messager }] }));
    return (await loadConfig(directory)).values;
  };
  return { directory, load };
}

test('tasks are optional and validated with a path to the offending field', async t => {
  const { load } = await configFixture(t);
  assert.equal((await load()).chats[0].messager.tasks, undefined);
  assert.deepEqual((await load([])).chats[0].messager.tasks, []);
  const tasks = [task, { ...task, chatId: 'wxid_me', cron: '*/15 9-17 * * MON-FRI', silentChatOnly: 0.5 },
    { ...task, silentChatOnly: 0 }];
  assert.deepEqual((await load(tasks)).chats[0].messager.tasks, tasks);
  for (const silentChatOnly of [-0.1, '3', null, false, {}, []]) {
    await assert.rejects(load([task, { ...task, silentChatOnly }]), error =>
      error instanceof ConfigError && error.message.includes('messager.tasks[1].silentChatOnly'));
  }
  for (const invalid of [null, {}, 'daily', [null], [1]]) {
    await assert.rejects(load(invalid), ConfigError);
  }
  for (const key of Object.keys(task)) {
    for (const value of [undefined, '  ', 7, ...(key === 'cron' ?
      ['tomorrow', '0 25 * * *', '0 0 31 2 *', '2099-01-01T00:00:00Z'] : [])]) {
      await assert.rejects(load([task, { ...task, [key]: value }]), error =>
        error instanceof ConfigError && error.message.includes(`messager.tasks[1].${key}`));
    }
  }
});

async function fixture(t, tasks = [task]) {
  const { directory, load } = await configFixture(t);
  await fs.writeFile(path.join(directory, 'token'), 'test-token');
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  const turns = [];
  const sent = [];
  const daemon = { id: 'profile', ownUsername: 'login', authenticated: true };
  const thread = { accountId: daemon.id, id: task.chatId, lastMessage: null };
  const lookups = [];
  const model = { generate: async (input, instructions) => {
    turns.push({ input: JSON.parse(input), instructions });
    return JSON.stringify({ reply: true, text: 'Meeting on Friday.', memoryUpdates: { notes: [], forget: [] } });
  } };
  t.mock.method(ModelRegistry, 'load', async () => ({ get: () => model }));
  t.mock.method(WechatMessagerAdapter.prototype, 'start', function(handler) {
    this.handler = handler;
    this.adoptAccount(daemon);
  });
  t.mock.method(WechatMessagerAdapter.prototype, 'request', async (url, body) => {
    if (url === '/v1/accounts') return { items: [{ ...daemon }] };
    if (url === '/v1/accounts/profile/threads/team%40chatroom') {
      lookups.push(url);
      return thread;
    }
    assert.equal(url, '/v1/accounts/profile/sends');
    sent.push({ destination: body.threadId, text: body.text });
    return { id: 'send', accountId: daemon.id, destination: body.threadId, state: 'accepted' };
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 0, 5, 20, 59, 59).getTime() });
  const server = new ChatServer(await load(tasks), directory);
  t.after(() => server.close());
  server.startProcessing = () => {};
  await server.start();
  const chat = server.started[0];
  const process = async () => {
    server.replySlotReady = true;
    await server.processConversations();
  };
  return { server, chat, process, turns, sent, daemon, thread, lookups, logs };
}

test('a positive silence threshold uses the last WeChat message at the tick, including before startup', async t => {
  const { server, thread, process, turns, logs } = await fixture(t, [{ ...task, silentChatOnly: 3 }]);
  const [job] = server.schedules;
  const cutoff = Date.now() - 3 * 3_600_000;
  for (const time of [cutoff + 1, cutoff]) {
    thread.lastMessage = { createdAt: new Date(time).toISOString() };
    await job.trigger();
    assert.equal(server.pending.size, 0);
    assert.equal(server.conversations.size, 0);
  }
  assert.equal(turns.length, 0);
  assert.equal(logs.filter(line => line.includes('task skipped "evening" in team@chatroom (chat active within 3h)')).length, 2);
  thread.lastMessage = { createdAt: new Date(cutoff - 1).toISOString() };
  await job.trigger();
  assert.equal(server.pending.size, 1);
  await job.trigger();
  assert.ok(logs.some(line => line.includes('already queued or running')));
  await process();
  assert.equal(turns.length, 1);
  assert.equal(logs.filter(line => line.includes('task run "evening" in team@chatroom')).length, 1);
});

test('a late cron callback keeps the exact silence cutoff', async t => {
  const { server, thread, logs } = await fixture(t, [{ ...task, silentChatOnly: 3 }]);
  thread.lastMessage = { createdAt: new Date(2026, 0, 5, 18).toISOString() };
  t.mock.timers.tick(1010);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
  assert.ok(logs.some(line => line.includes('chat active within 3h')));
});

test('a cron callback delayed past midnight gives the model the scheduled day', async t => {
  const { process, turns } = await fixture(t, [{ ...task, cron: '59 59 23 * * *' }]);
  t.mock.timers.tick(3 * 3_600_000 + 1100);
  await process();
  assert.match(turns[0].instructions, /Scheduled for 2026-01-05T23:59:59/);
  assert.match(turns[0].input.currentTimestamp, /^2026-01-06T00:00:00/);
});

test('an event received during a stale thread lookup can still disqualify the task', async t => {
  const { server, chat, logs } = await fixture(t, [{ ...task, silentChatOnly: 3 }]);
  chat.filters = [new IgnoreSenderFilter(['bob'])];
  const lookup = Promise.withResolvers();
  t.mock.method(chat.messager, 'getLastMessageTime', () => lookup.promise);
  const run = server.schedules[0].trigger();
  await server.receiveMessage(chat, { channel: task.chatId, senderId: 'bob', text: 'Recent',
    timestamp: new Date(Date.now() - 2000).toISOString(), metadata: chat.messager.getTaskMetadata() });
  lookup.resolve(Date.now() - 4 * 3_600_000);
  await run;
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
  assert.ok(logs.some(line => line.includes('chat active within 3h')));
});

test('adapters without message history skip only tasks that require silence', async t => {
  const { server, chat, logs } = await fixture(t, [{ ...task, silentChatOnly: 3 }, { ...task, silentChatOnly: 0 }]);
  chat.messager = { name: 'fixture', reply: async () => {} };
  await server.schedules[0].trigger();
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
  assert.ok(logs.some(line => line.includes('task skipped') && line.includes('unable to verify silence')));
  await server.schedules[1].trigger();
  assert.equal(server.pending.size, 1);
});

test('zero and omitted silence thresholds run even after recent messages without a thread lookup', async t => {
  const { server, process, turns, lookups, chat } = await fixture(t, [task, { ...task, silentChatOnly: 0 }]);
  await server.receiveMessage(chat, { channel: task.chatId, senderId: 'login', isSelf: true,
    text: 'Just now', metadata: chat.messager.getTaskMetadata() });
  for (const job of server.schedules) {
    await job.trigger();
    await process();
  }
  assert.equal(lookups.length, 0);
  assert.equal(turns.length, 2);
});

test('fractional hours count filtered, out-of-order and outgoing messages after the buffer is cleared', async t => {
  const { server, chat, process, turns, lookups } = await fixture(t, [{ ...task, silentChatOnly: 0.5 }]);
  const [job] = server.schedules;
  chat.filters = [new IgnoreSenderFilter(['bob'])];
  const message = { channel: task.chatId, senderId: 'bob', text: 'Ignored', metadata: chat.messager.getTaskMetadata() };
  await server.receiveMessage(chat, { ...message, messages: [message,
    { ...message, timestamp: new Date(Date.now() - 3_600_000).toISOString() }] });
  assert.equal(server.conversations.size, 0);
  t.mock.timers.tick(1000);
  assert.equal(server.pending.size, 0);
  assert.equal(lookups.length, 0);
  t.mock.timers.tick(30 * 60_000);
  await job.trigger();
  await process();
  assert.equal(turns.length, 1);
  assert.equal(server.conversations.size, 0);
  await job.trigger();
  assert.equal(server.pending.size, 0, 'confirmed scheduled replies count as activity');
  assert.equal(lookups.length, 1);
});

test('task activity is isolated by chat and login and a queued decision survives later traffic', async t => {
  const { server, chat, daemon, process, turns, thread } = await fixture(t, [{ ...task, silentChatOnly: 3 }]);
  const receive = channel => server.receiveMessage(chat, { channel, senderId: daemon.ownUsername, isSelf: true,
    text: 'Recent', metadata: chat.messager.getTaskMetadata() });
  await receive(task.chatId);
  await server.schedules[0].trigger();
  assert.equal(server.pending.size, 0);
  daemon.ownUsername = 'another-login';
  chat.messager.adoptAccount(daemon);
  await receive('other@chatroom');
  await server.schedules[0].trigger();
  assert.equal(server.pending.size, 1, 'an empty thread is silent');
  await receive(task.chatId);
  thread.lastMessage = { createdAt: new Date().toISOString() };
  await process();
  assert.equal(turns.length, 1);
});

test('an unknown last message time or mismatched thread skips the task and releases its slot', async t => {
  const { server, thread, logs } = await fixture(t, [{ ...task, silentChatOnly: 3 }]);
  t.mock.method(console, 'error', () => {});
  for (const lastMessage of [undefined, { createdAt: null }, { createdAt: 'invalid' }]) {
    thread.lastMessage = lastMessage;
    await server.schedules[0].trigger();
  }
  thread.lastMessage = null;
  thread.id = 'different';
  await server.schedules[0].trigger();
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
  assert.equal(logs.filter(line => line.includes('task skipped') && line.includes('unable to verify chat')).length, 4);
  assert.ok(logs.every(line => !line.includes(task.prompt)));
});

test('a pending activity check blocks overlapping ticks and cannot queue work after shutdown', async t => {
  const { server, chat, logs } = await fixture(t, [{ ...task, silentChatOnly: 3 }]);
  const [job] = server.schedules;
  const lookup = Promise.withResolvers();
  const check = t.mock.method(chat.messager, 'getLastMessageTime', () => lookup.promise);
  const first = job.trigger();
  await job.trigger();
  assert.equal(check.mock.callCount(), 1);
  assert.ok(logs.some(line => line.includes('already queued or running')));
  await server.close();
  assert.ok(check.mock.calls[0].arguments[1].aborted);
  lookup.resolve(null);
  await first;
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
});

test('server-local cron runs in a quiet chat, coalesces repeats and stops on close', async t => {
  const { server, process, turns, sent } = await fixture(t);
  await server.start();
  assert.equal(server.schedules.length, 1);
  const [job] = server.schedules;
  assert.equal(server.pending.size, 0);
  t.mock.timers.tick(1000);
  assert.equal(server.pending.size, 1);
  await job.trigger();
  await process();
  assert.equal(turns.length, 1);
  assert.ok(turns[0].instructions.includes(task.prompt));
  assert.deepEqual(turns[0].input.messages, []);
  assert.equal(turns[0].input.channel, task.chatId);
  assert.deepEqual(sent, [{ destination: task.chatId, text: 'Meeting on Friday.' }]);
  assert.equal(server.conversations.size, 0);
  await job.trigger();
  await process();
  assert.equal(turns[1].input.memory.replies[0][2], sent[0].text);
  await server.close();
  assert.ok(job.isStopped());
});

test('scheduled turns share only the target chat’s context and preserve the inbound buffer', async t => {
  const { server, chat, process, turns, sent } = await fixture(t);
  const metadata = chat.messager.getTaskMetadata();
  const receive = (text, senderId, channel = task.chatId) =>
    server.receiveMessage(chat, { senderId, channel, text, metadata });
  await receive('When do we meet?', 'alice');
  await process();
  const denied = t.mock.fn(() => FilterOutcome.Denied);
  const ignored = new Set();
  chat.filters = [new IgnoreSenderFilter({ getSenderIds: () => ignored }), { name: 'deny', shouldReply: denied }];
  await receive('Bring slides.', 'alice');
  await receive('Excluded.', 'bob');
  await receive('Other thread.', 'alice', 'different');
  await process();
  ignored.add('bob');
  await server.schedules[0].trigger();
  await process();
  assert.equal(denied.mock.callCount(), 2);
  assert.equal(turns.length, 2);
  const { input } = turns[1];
  assert.equal(input.memory.replies[0][2], sent[0].text);
  assert.deepEqual(input.ignoredMessages.map(item => item.text), ['Bring slides.']);
  assert.deepEqual(input.messages, []);
  assert.equal(sent[1].destination, task.chatId);
  chat.filters.pop();
  await receive('New question.', 'alice');
  await process();
  assert.deepEqual(turns[2].input.ignoredMessages, input.ignoredMessages);
  assert.equal(turns[2].input.messages[0].text, 'New question.');
  assert.ok(!turns[2].instructions.includes(task.prompt));
});

test('a stale stream login cannot read task context or deliver until the adapter catches up', async t => {
  const { server, chat, process, sent, turns, daemon } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const loads = t.mock.method(server.memory, 'load');
  await server.schedules[0].trigger();
  daemon.ownUsername = 'other';
  await process();
  assert.equal(loads.mock.callCount(), 0);
  assert.equal(turns.length, 0);
  assert.equal(sent.length, 0);
  chat.messager.adoptAccount(daemon);
  await server.schedules[0].trigger();
  await process();
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(loads.mock.calls[0].arguments[0])[2], 'other');
});

test('a daemon login change during generation blocks the scheduled send even without a stream event', async t => {
  const { server, chat, process, sent, daemon } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const reply = chat.replier.replyTo.bind(chat.replier);
  chat.replier.replyTo = async (...args) => {
    const result = await reply(...args);
    daemon.ownUsername = 'other';
    return result;
  };
  await server.schedules[0].trigger();
  await process();
  assert.equal(server.deliveryFailures, 1);
  assert.equal(sent.length, 0);
  assert.equal(server.pending.size, 0);
});

test('a scheduled attachment checks the login before upload and again before sending', async t => {
  const { chat, daemon, sent } = await fixture(t);
  const message = { channel: task.chatId, senderId: task.chatId, text: task.prompt,
    taskPrompt: task.prompt, metadata: chat.messager.getTaskMetadata() };
  const image = { data: pngFixture(), filename: 'image.png', mimeType: 'image/png' };
  const upload = t.mock.method(chat.messager, 'upload', async () => {
    daemon.ownUsername = 'other';
    return 'upload-id';
  });
  const send = () => chat.messager.reply(message, { text: '', images: [image] });
  await assert.rejects(send(), /originating account has changed/);
  assert.equal(upload.mock.callCount(), 1);
  await assert.rejects(send(), /originating account has changed/);
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(sent.length, 0);
});

test('a pending voice message retries the same task and keeps the original scheduled day', async t => {
  const { server, chat, process, sent, turns } = await fixture(t, [{ ...task, cron: '59 59 23 * * *' }]);
  t.mock.method(console, 'error', () => {});
  t.mock.timers.tick(3 * 60 * 60 * 1000);
  let attempts = 0;
  chat.stt = new VoiceTranscriber({ transcribe: async () => 'Bring slides.' }, 'test/model');
  await server.receiveMessage(chat, { senderId: 'login', channel: task.chatId, isSelf: true,
    text: 'voice', metadata: chat.messager.getTaskMetadata(), audio: {
      id: 'clip', load: async () => ++attempts === 1 ? { status: 'pending' } : { status: 'ready', audio: {} }
    } });
  await process();
  assert.equal(attempts, 1);
  assert.equal(sent.length, 0);
  await server.schedules[0].trigger();
  assert.equal(server.pending.size, 0, 'a second trigger must not replace the retry');
  t.mock.timers.tick(PENDING_MEDIA_RETRY_DELAY_MS);
  await process();
  assert.equal(attempts, 2);
  assert.equal(sent.length, 1);
  assert.match(turns[0].instructions, /Scheduled for 2026-01-05T23:59:59/);
  assert.ok(turns[0].instructions.includes(Intl.DateTimeFormat().resolvedOptions().timeZone));
  assert.match(turns[0].input.currentTimestamp, /^2026-01-06T00:00:29/);
  assert.match(turns[0].input.messages[0].timestamp, /^2026-01-05T23:59:59/);
  assert.match(turns[0].input.messages[0].text, /Bring slides/);
  assert.equal(server.pending.size, 0);
});

test('pending task images use bounded retries and then allow the summary without the image', async t => {
  const { server, chat, process, sent } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const load = t.mock.fn(async () => ({ status: 'pending' }));
  await server.receiveMessage(chat, { senderId: 'login', channel: task.chatId, isSelf: true,
    text: 'photo', metadata: chat.messager.getTaskMetadata(), images: [{ id: 'image:1', load }] });
  t.mock.timers.tick(1000);
  await process();
  for (const delay of [PENDING_MEDIA_RETRY_DELAY_MS, 2 * PENDING_MEDIA_RETRY_DELAY_MS]) {
    assert.equal(sent.length, 0);
    t.mock.timers.tick(delay);
    await process();
  }
  assert.equal(load.mock.callCount(), 3);
  assert.equal(sent.length, 1);
  assert.equal(server.conversations.size, 1, 'only the original chat buffer remains');
});

test('a scheduled retry cannot switch logins with the event stream', async t => {
  const { server, chat, daemon, process, turns, sent } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const load = t.mock.fn(async () => ({ status: 'pending' }));
  await server.receiveMessage(chat, { senderId: 'login', channel: task.chatId, isSelf: true,
    text: 'photo', metadata: chat.messager.getTaskMetadata(), images: [{ id: 'image:1', load }] });
  t.mock.timers.tick(1000);
  await process();
  daemon.ownUsername = 'other';
  chat.messager.adoptAccount(daemon);
  t.mock.timers.tick(PENDING_MEDIA_RETRY_DELAY_MS);
  await process();
  assert.equal(load.mock.callCount(), 1);
  assert.equal(turns.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(server.conversations.size, 1);
});

test('model memory and current_time default to the local clock', async t => {
  const { server, process, turns } = await fixture(t);
  t.mock.timers.tick(1000);
  await process();
  await server.schedules[0].trigger();
  await process();
  const sentAt = turns[1].input.memory.replies[0][1];
  assert.match(sentAt, /^2026-01-05 21:00:00[+-]\d{2}:\d{2}$/);
  assert.equal(Date.parse(sentAt.replace(' ', 'T')), new Date(2026, 0, 5, 21).getTime());
  const tool = new CurrentTimeTool();
  assert.equal((await tool.execute({ timezone: null })).timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal((await tool.execute({ timezone: 'UTC' })).timezone, 'UTC');
});

test('simultaneous tasks stay separate from each other and from a new inbound turn', async t => {
  const reminder = { ...task, name: 'reminder', prompt: 'Remind everyone to send updates.' };
  const { server, chat, process, turns, sent } = await fixture(t, [task, reminder]);
  t.mock.timers.tick(1000);
  await server.receiveMessage(chat, { senderId: 'alice', channel: task.chatId,
    text: 'How are you?', metadata: chat.messager.getTaskMetadata() });
  assert.equal(server.pending.size, 3);
  // A silent decision leaves the same delivery slot available to the next turn.
  const reply = chat.replier.replyTo.bind(chat.replier);
  chat.replier.replyTo = async (...args) => {
    const result = await reply(...args);
    return args[0].taskPrompt ? { memoryUpdates: result.memoryUpdates } : result;
  };
  await process();
  assert.ok(turns[0].instructions.includes(task.prompt));
  assert.ok(turns[1].instructions.includes(reminder.prompt));
  assert.ok(!turns[2].instructions.includes(reminder.prompt));
  assert.deepEqual(turns.map(turn => turn.input.messages.map(item => item.text)),
    [['How are you?'], ['How are you?'], ['How are you?']]);
  assert.equal(sent.length, 1);
  assert.equal(server.conversations.size, 0);
});
