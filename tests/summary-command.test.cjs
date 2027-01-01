const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ChatServer, FilterOutcome, IgnoreSenderFilter, ModelReplier, WechatMessagerAdapter } = require('../src/server');
const { MAX_COMMAND_ECHOES, WECHAT_SEND_TIMEOUT_MS } = require('../src/limit');

const summary = 'The team chose Friday. The location is still open.';
const group = 'team@chatroom';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-sum-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const server = new ChatServer({ chats: [] }, directory);
  await server.memory.start();
  t.after(() => server.close());
  server.startProcessing = () => {};
  const calls = [];
  const sent = [];
  const model = { generate: async (input, instructions, signal, options) => {
    calls.push({ input: JSON.parse(input), instructions, options });
    return calls.at(-1).input.messages
      ? JSON.stringify({ reply: false, text: '', memoryUpdates: { notes: [], forget: [] } })
      : summary;
  } };
  const chat = {
    name: 'fixture', memoryTokenLimit: 1000, filters: [], replier: new ModelReplier(model),
    messager: { name: 'fixture', reply: async (message, reply) => sent.push({ message, reply }) }
  };
  const receive = (text, fields) => server.receiveMessage(chat, { channel: group, senderId: 'alice', text, ...fields });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await Promise.all([...server.commands.values()].map(state => state.running));
  };
  return { server, chat, model, calls, sent, logs, receive, tick, directory };
}

test('/sum uses saved context only and keeps the next filter and replier snapshot intact', async t => {
  const { server, chat, calls, sent, logs, receive, tick, directory } = await fixture(t);
  chat.contextFile = { load: async () => 'The team meets weekly.' };
  const filtered = [];
  chat.filters = [{ name: 'decision', shouldReply: message => {
    filtered.push(message.messages.map(item => item.text));
    return FilterOutcome.Optional;
  } }];
  await receive('message 1', { id: 'msg1' });
  const [conversation] = server.pending.values();
  await server.memory.update(conversation.memoryKey, {
    notes: [{ kind: 'fact', text: 'Friday was chosen.', sourceIds: ['older'] }], forget: []
  }, [{ id: 'older', timestamp: new Date().toISOString(), senderId: 'bob', text: 'Friday works.' }], 1000);
  await server.memory.recordReply(conversation.memoryKey, { text: 'Which location?' }, 1000);
  const [file] = await fs.readdir(path.join(directory, 'conversations'));
  const read = () => fs.readFile(path.join(directory, 'conversations', file), 'utf8');
  const before = await read();
  const update = t.mock.method(server.memory, 'update');
  const record = t.mock.method(server.memory, 'recordReply');
  server.replySlotReady = true;
  await receive(' /sum ');
  await tick(4999);
  assert.equal(calls.length, 0);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].instructions, /two most recent distinct topics/);
  assert.deepEqual(Object.keys(calls[0].input).sort(), ['additionalContext', 'channel', 'memory']);
  assert.equal(calls[0].input.additionalContext, 'The team meets weekly.');
  assert.equal(calls[0].input.memory.notes[0][3], 'Friday was chosen.');
  assert.equal(calls[0].input.memory.replies[0][2], 'Which location?');
  assert.deepEqual(calls[0].options, { localTools: [], apiTools: [] });
  assert.deepEqual(sent.map(s => s.reply), [{ channel: group, text: summary }]);
  assert.ok(logs.some(line => line.includes('command /sum from alice in team@chatroom (queued)')));
  assert.deepEqual(filtered, []);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(record.mock.callCount(), 0);
  assert.equal(await read(), before);
  await receive(summary, { isSelf: true, senderId: 'bot' });
  await receive('message 2');
  assert.equal(server.replySlotReady, true);
  assert.equal(server.pending.size, 1);
  await server.processConversations();
  assert.deepEqual(filtered, [['message 1', 'message 2']]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input.messages.map(m => m.text), ['message 1', 'message 2']);
  assert.deepEqual(calls[1].input.memory, calls[0].input.memory);
});

test('/sum shares a ten-minute cooldown across senders but not across chats or logins', async t => {
  const { server, receive, tick, sent, logs } = await fixture(t);
  await receive('/sum');
  await receive('/sum', { senderId: 'bob' });
  await receive('/sum', { channel: 'alice' });
  await receive('/sum', { metadata: { wechatAccount: 'profile', wechatUsername: 'other' } });
  await tick(5000);
  assert.deepEqual(sent.map(s => s.reply.channel).sort(), ['alice', group, group]);
  await tick(594999);
  await receive('/sum', { senderId: 'bob' });
  await tick(1);
  await receive('/sum', { senderId: 'bob' });
  await tick(5000);
  assert.equal(sent.length, 4);
  assert.equal(sent.at(-1).message.senderId, 'bob');
  assert.equal(logs.filter(line => line.includes('/sum') && line.includes('cooldown')).length, 2);
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
});

test('/sum ignores excluded senders and the signed-in account without starting a cooldown', async t => {
  const { server, chat, receive, tick, sent, calls, logs } = await fixture(t);
  chat.filters = [new IgnoreSenderFilter(['bob'])];
  await receive('/sum', { senderId: 'bot', isSelf: true });
  await receive('/sum', { senderId: 'bot', metadata: { wechatAccount: 'profile', wechatUsername: 'bot' } });
  await receive('bundle', { messages: [
    { senderId: 'alice', text: '/sum later' },
    { senderId: 'bob', text: 'Hidden' },
    { senderId: 'bob', text: '/sum' }
  ] });
  assert.equal(server.commands.size, 0);
  assert.equal(logs.filter(line => line.includes('command /sum') && line.includes('(ignored)')).length, 3);
  await receive('/sum', { senderId: 'alice' });
  await tick(5000);
  assert.deepEqual(sent.map(s => s.message.senderId), ['alice']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.messages, undefined);
  assert.equal(server.pending.size, 1);
  assert.deepEqual([...server.pending.values()][0].messages.map(row => row.message.text), ['/sum later']);
});

test('/sum stays out of the queue when sender selection fails', async t => {
  const { server, chat, receive, tick, calls } = await fixture(t);
  chat.filters = [new IgnoreSenderFilter({ getSenderIds: async () => { throw new Error('unavailable'); } })];
  await receive('/sum');
  await tick(5000);
  assert.equal(calls.length, 0);
  assert.equal(server.commands.size, 0);
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
});

test('/status waits five seconds outside the queue and only answers the main account directly', async t => {
  const { server, chat, receive, tick, sent, calls, logs } = await fixture(t);
  chat.mainAccount = 'owner';
  server.replySlotReady = true;
  await receive('/status', { channel: 'alice' });
  await receive('/status', { senderId: 'owner' });
  await receive('/status', { channel: 'owner', senderId: 'owner' });
  assert.ok(logs.some(line => line.includes('/status from owner in owner (queued)')));
  assert.ok(logs.some(line => line.includes('/status from alice') && line.includes('ignored')));
  await tick(4999);
  assert.equal(sent.length, 0);
  await tick(1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].reply.direct, true);
  assert.equal(sent[0].message.senderId, 'owner');
  assert.match(sent[0].reply.text, /ChatServer running/);
  await receive(sent[0].reply.text, { channel: 'owner', senderId: 'bot', isSelf: true });
  assert.equal(server.replySlotReady, true);
  assert.equal(server.pending.size, 0);
  assert.equal(server.conversations.size, 0);
  assert.equal(calls.length, 0);
  await receive('/status', { channel: 'owner', senderId: 'owner' });
  await tick(5000);
  assert.equal(sent.length, 2, 'only /sum has a cooldown');
});

for (const command of ['/status', '/sum']) {
  test(`${command} echo stays out of both pipelines monitoring the same main account`, async t => {
    const { server, chat, tick, sent, calls } = await fixture(t);
    chat.mainAccount = 'owner';
    chat.messager.name = 'wechat';
    const other = { ...chat, name: 'second', messager: { ...chat.messager } };
    const metadata = { wechatAccount: 'profile', wechatUsername: 'login' };
    const request = { metadata, channel: 'owner', senderId: 'owner', text: command, id: 'message:1' };
    await server.receiveMessage(chat, request);
    await server.receiveMessage(other, request);
    await tick(5000);
    assert.equal(sent.length, 1);
    const echo = { ...request, senderId: 'login', isSelf: true, text: sent[0].reply.text, id: 'message:2' };
    await server.receiveMessage(other, echo);
    await server.receiveMessage(chat, echo);
    await server.receiveMessage(chat, { ...request, text: 'Hello', id: 'message:3' });
    server.replySlotReady = true;
    await server.processConversations();
    assert.deepEqual(calls.at(-1).input.messages.map(row => row.text), ['Hello']);
    assert.equal(server.conversations.size, 0);

    // IDs belong to a particular login and thread. Different IDs may repeat the same text.
    await server.receiveMessage(chat, { ...echo, channel: 'another' });
    await server.receiveMessage(chat, { ...echo, metadata: { ...metadata, wechatUsername: 'another' } });
    await server.receiveMessage(chat, { ...echo, id: 'message:4' });
    assert.equal(server.conversations.size, 3);
  });
}

test('a repeated native message cannot consume the fingerprint of a later identical summary', async t => {
  const { server, receive, tick } = await fixture(t);
  await receive('/sum');
  await tick(5000);
  const first = { id: 'first', isSelf: true, timestamp: new Date().toISOString() };
  await receive(summary, first);
  await tick(595000);
  await receive('/sum');
  await tick(5000);
  await receive(summary, first);
  await receive(summary, { id: 'second', isSelf: true });
  assert.equal(server.commandEchoes.size, 0);
  assert.equal(server.conversations.size, 0);
});

test('the matched command ID cache evicts the oldest entry and clears on shutdown', async t => {
  const { server, chat, receive } = await fixture(t);
  const request = { command: '/sum', channel: group, senderId: 'alice', text: '' };
  for (let i = 0; i <= MAX_COMMAND_ECHOES; i++) {
    await server.deliverReply(chat, request, { text: summary, channel: group });
    await receive(summary, { isSelf: true, id: String(i) });
  }
  assert.equal(server.matchedCommandIds.size, MAX_COMMAND_ECHOES);
  await receive(summary, { isSelf: true, id: '1' });
  assert.equal(server.conversations.size, 0);
  await receive(summary, { isSelf: true, id: '0' });
  assert.equal(server.conversations.size, 1);
  await server.close();
  assert.equal(server.matchedCommandIds.size, 0);
});

for (const rejected of [true, false]) {
  test(`WeChat starts matching echoes at the command POST (verification rejected=${rejected})`, async t => {
    const { server, chat, receive, tick } = await fixture(t);
    t.mock.method(console, 'error', () => {});
    const adapter = chat.messager = new WechatMessagerAdapter('token');
    const account = { id: 'profile', ownUsername: 'login', authenticated: true };
    adapter.handler = () => {};
    adapter.adoptAccount(account);
    const metadata = adapter.getTaskMetadata();
    const self = { metadata, isSelf: true, senderId: 'login' };
    let checks = 0;
    let posts = 0;
    t.mock.method(adapter, 'request', async (url, body) => {
      if (url === '/v1/accounts') {
        if (++checks === 2) {
          await receive(summary, { ...self, id: 'manual' });
          if (rejected) throw new Error('could not verify login');
        }
        return { items: [account] };
      }
      posts++;
      await receive(body.text, { ...self, id: 'echo' });
      return { id: 'intent', accountId: account.id, destination: group, state: 'accepted' };
    });
    await receive('question', { metadata, id: 'question' });
    await receive('/sum', { metadata });
    await tick(5000);
    assert.equal(checks, 2);
    assert.equal(posts, rejected ? 0 : 1);
    assert.equal(server.deliveryFailures, Number(rejected));
    const [conversation] = server.conversations.values();
    assert.deepEqual(conversation.messages.map(row => row.message.id), ['question', 'manual']);
    assert.equal(server.commandEchoes.size, 0);
  });
}

for (const state of ['accepted', 'failed', 'cancelled', 'needs_review', 'lost response', 'queued then failed']) {
  test(`WeChat command echo handling after ${state}`, async t => {
    const { server, chat, receive, tick, calls } = await fixture(t);
    t.mock.method(console, 'error', () => {});
    const adapter = chat.messager = new WechatMessagerAdapter('token');
    const account = { id: 'profile', ownUsername: 'login', authenticated: true };
    let ingested;
    adapter.handler = message => { ingested = server.receiveMessage(chat, message); };
    adapter.adoptAccount(account);
    const intent = { id: 'intent', accountId: account.id, destination: 'alice' };
    let row;
    t.mock.method(adapter, 'request', async (url, body) => {
      if (url === '/v1/accounts') return { items: [account] };
      if (url === '/v1/accounts/profile/messages/out') return row;
      if (url === '/v1/accounts/profile/sends/intent') return { ...intent, state: 'failed' };
      assert.equal(url, '/v1/accounts/profile/sends');
      row = { id: 'out', accountId: account.id, threadId: body.threadId, senderId: 'login',
        direction: 'outgoing', type: 1, body: body.text, createdAt: new Date().toISOString() };
      if (state === 'lost response') throw new Error('connection reset after submission');
      return { ...intent, state: state === 'queued then failed' ? 'queued' : state };
    });
    const fields = { channel: 'alice', metadata: adapter.getTaskMetadata() };
    await receive('message 1', fields);
    await receive('/sum', fields);
    await tick(5000);
    assert.equal(server.deliveryFailures, Number(state !== 'accepted'));
    const rejected = ['failed', 'cancelled', 'queued then failed'].includes(state);
    if (rejected) {
      // The same text sent manually after a definitive rejection must be retained.
      await tick(1000);
      row.createdAt = new Date().toISOString();
    } else {
      // Reconnect after the cooldown. The stored message still has its original creation time.
      await tick(15 * 60_000);
    }
    await adapter.handleEvent({ cursor: '1', kind: 'message.committed', data: { threadId: 'alice', messageId: 'out' } });
    await ingested;
    await receive('message 2', fields);
    server.replySlotReady = true;
    await server.processConversations();
    assert.deepEqual(calls.at(-1).input.messages.map(m => m.text),
      rejected ? ['message 1', summary, 'message 2'] : ['message 1', 'message 2']);
  });
}

for (const manual of [true, false]) {
  test(`ordinary reply queued behind /sum rechecks manual messages (manual=${manual})`, async t => {
    const { server, chat, receive, tick, model } = await fixture(t);
    const adapter = chat.messager = new WechatMessagerAdapter('token');
    const account = { id: 'profile', ownUsername: 'login', authenticated: true };
    adapter.handler = () => {};
    adapter.adoptAccount(account);
    const metadata = adapter.getTaskMetadata();
    const intent = { id: 'intent', accountId: account.id, destination: group, state: 'queued' };
    const queued = Promise.withResolvers();
    const behind = Promise.withResolvers();
    const posts = [];
    const reply = adapter.reply.bind(adapter);
    t.mock.method(adapter, 'reply', (...args) => {
      const job = reply(...args);
      if (!args[0].command) behind.resolve();
      return job;
    });
    t.mock.method(adapter, 'request', async (url, body) => {
      if (url === '/v1/accounts') return { items: [account] };
      if (url.endsWith('/sends/intent')) {
        queued.resolve();
        return intent;
      }
      posts.push(body.text);
      return body.text === summary ? intent : { ...intent, id: 'ordinary', state: 'accepted' };
    });
    const snapshots = [];
    model.generate = async input => {
      const { messages } = JSON.parse(input);
      if (!messages) return summary;
      assert.equal(server.replySlotReady, true, 'a superseded send leaves its slot for the revised snapshot');
      snapshots.push(messages.map(row => row.text));
      const reply = !messages.some(row => row.isSelf);
      return JSON.stringify({ reply, text: reply ? 'Automated answer' : '', memoryUpdates: { notes: [], forget: [] } });
    };
    const record = t.mock.method(server.memory, 'recordReply');
    await receive('Can you do Friday?', { metadata });
    await receive('/sum', { metadata });
    const command = tick(5000);
    await queued.promise;
    server.replySlotReady = true;
    const worker = server.processConversations();
    await behind.promise;
    assert.deepEqual(posts, [summary]);
    if (manual) await receive('I already answered', { metadata, isSelf: true, senderId: 'login' });
    await adapter.handleEvent({ cursor: '1', kind: 'send.updated', data: { ...intent, state: 'accepted' } });
    await Promise.all([command, worker]);
    assert.deepEqual(posts, manual ? [summary] : [summary, 'Automated answer']);
    assert.deepEqual(snapshots.at(-1), manual ? ['Can you do Friday?', 'I already answered'] : ['Can you do Friday?']);
    assert.equal(record.mock.callCount(), manual ? 0 : 1);
    assert.equal(server.deliveryFailures, 0);
    assert.equal(server.processingFailures, 0);
  });
}

for (const [result, confirmed, event, late] of [
  [{ state: 'cancelled' }, true],
  [{ state: 'failed' }, true],
  [{ state: 'needs_review' }, false],
  [{ state: 'cancelled', id: 'other' }, false],
  [{ state: 'cancelled', destination: 'other' }, false],
  [{ state: 'cancelled', accountId: 'other' }, false],
  [null, false],
  [null, true, { state: 'cancelled' }],
  [null, true, { state: 'failed' }],
  [null, false, { state: 'cancelled', destination: 'other' }],
  [null, false, { state: 'accepted' }],
  [null, true, undefined, { state: 'cancelled' }],
  [null, true, undefined, { state: 'failed' }],
  [null, false, undefined, { state: 'cancelled', destination: 'other' }],
  [null, false, undefined, { state: 'failed', accountId: 'other' }],
  [null, false, undefined, { state: 'cancelled', id: 'other' }],
  [null, false, undefined, { state: 'accepted' }]
]) {
  test(`timed-out WeChat command checks cancellation ${JSON.stringify({ result, event, late })}`, async t => {
    const { server, chat, receive, tick } = await fixture(t);
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'warn', () => {});
    const adapter = chat.messager = new WechatMessagerAdapter('token');
    const account = { id: 'profile', ownUsername: 'login', authenticated: true };
    adapter.handler = () => {};
    adapter.adoptAccount(account);
    const intent = { id: 'intent', accountId: account.id, destination: group, state: 'queued' };
    const queued = Promise.withResolvers();
    let cancellations = 0;
    t.mock.method(adapter, 'request', async url => {
      if (url === '/v1/accounts') return { items: [account] };
      if (url.endsWith('/cancel')) {
        cancellations++;
        if (event) {
          await adapter.handleEvent({ cursor: '1', kind: 'send.updated', data: { ...intent, ...event } });
        }
        return result ? { ...intent, ...result } : {};
      }
      if (url.endsWith('/sends/intent')) queued.resolve();
      return intent;
    });
    const metadata = adapter.getTaskMetadata();
    await receive('message 1', { metadata });
    await receive('/sum', { metadata });
    const running = tick(5000);
    await queued.promise;
    t.mock.timers.tick(WECHAT_SEND_TIMEOUT_MS);
    await running;
    assert.equal(cancellations, 1);
    assert.equal(server.deliveryFailures, 1);
    if (late) {
      assert.equal(adapter.pending.size, 0);
      assert.equal(adapter.unconfirmed.size, 1);
      await adapter.handleEvent({ cursor: '2', kind: 'send.updated', data: { ...intent, ...late } });
      assert.equal(adapter.unconfirmed.size, Number(!confirmed && late.state !== 'accepted'));
    }
    await receive(summary, { metadata, isSelf: true, senderId: 'login', timestamp: new Date().toISOString() });
    const [conversation] = server.conversations.values();
    assert.deepEqual(conversation.messages.map(row => row.message.text), confirmed ? ['message 1', summary] : ['message 1']);
    assert.equal(adapter.unconfirmed.size, 0, 'a rejection, confirmation or echo releases the watch');
  });
}

test('a late rejection reassigns an ambiguous echo to the identical accepted send', async t => {
  const { server, chat, receive, tick } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const adapter = chat.messager = new WechatMessagerAdapter('token');
  const account = { id: 'profile', ownUsername: 'login', authenticated: true };
  adapter.handler = () => {};
  adapter.adoptAccount(account);
  const metadata = adapter.getTaskMetadata();
  const intent = { id: 'first', accountId: account.id, destination: group, state: 'needs_review' };
  let count = 0;
  t.mock.method(adapter, 'request', async url => {
    if (url === '/v1/accounts') return { items: [account] };
    return ++count === 1 ? intent : { ...intent, id: 'second', state: 'accepted' };
  });
  await receive('/sum', { metadata });
  await tick(5000);
  await tick(595000);
  await receive('/sum', { metadata });
  await tick(5000);
  const self = { metadata, isSelf: true, senderId: 'login' };
  await receive(summary, { ...self, id: 'echo' });
  await adapter.handleEvent({ cursor: '1', kind: 'send.updated', data: { ...intent, state: 'failed' } });
  assert.equal(server.commandEchoes.size, 0);
  assert.equal(adapter.unconfirmed.size, 0);
  await receive(summary, { ...self, id: 'manual' });
  const [conversation] = server.conversations.values();
  assert.deepEqual(conversation.messages.map(row => row.message.id), ['manual']);
});

for (const [skew, order] of [
  [-5000, [1, 0]],
  [6 * 60_000, [0, 1]],
  [-6 * 60_000, [2, 1, 0]],
  [6 * 60_000, [1, 0, 2]]
]) {
  test(`identical summaries replayed in order ${order} with ${skew}ms of clock skew`, async t => {
    const { server, receive, tick, sent } = await fixture(t);
    const timestamps = [];
    for (let i = 0; i < order.length; i++) {
      if (i) await tick(595000);
      await receive('/sum');
      await tick(5000);
      timestamps.push(new Date(Date.now() + skew).toISOString());
    }
    assert.equal(sent.length, order.length);
    await tick(3600000);
    for (const i of order) {
      await receive(summary, { isSelf: true, id: String(i), timestamp: timestamps[i] });
    }
    assert.equal(server.conversations.size, 0);
    assert.equal(server.commandEchoes.size, 0);
    await receive(summary, { isSelf: true, id: 'manual', timestamp: timestamps[0] });
    const [conversation] = server.conversations.values();
    assert.deepEqual(conversation.messages.map(row => row.message.id), ['manual']);
  });
}

test('a bundled command echo inherits the self flag unless the source overrides it', async t => {
  const { server, calls, receive, tick } = await fixture(t);
  await receive('message 1');
  await receive('/sum');
  await tick(5000);
  await receive(summary, { senderId: 'bot', isSelf: true, messages: [
    { senderId: 'bob', text: summary, isSelf: false },
    { senderId: 'bot', text: summary }
  ] });
  const [conversation] = server.conversations.values();
  assert.deepEqual(conversation.messages.map(row => row.message.senderId), ['alice', 'bob']);
  await receive('message 2');
  server.replySlotReady = true;
  await server.processConversations();
  assert.deepEqual(calls.at(-1).input.messages.map(m => m.text), ['message 1', summary, 'message 2']);
  assert.equal(server.commandEchoes.size, 0);
});

test('a later manual message does not consume a still outstanding command echo', async t => {
  const { server, receive, tick } = await fixture(t);
  await receive('/sum');
  await tick(5000);
  const original = new Date().toISOString();
  await tick(60 * 60_000);
  await receive(summary, { id: 'manual', isSelf: true, timestamp: new Date().toISOString() });
  await receive(summary, { id: 'undated', isSelf: true });
  await receive(summary, { id: 'invalid', isSelf: true, timestamp: 'invalid' });
  await receive(summary, { id: 'echo', isSelf: true, timestamp: original });
  const [conversation] = server.conversations.values();
  assert.deepEqual(conversation.messages.map(entry => entry.message.id), ['manual', 'undated', 'invalid']);
});

test('an early echo is suppressed once even when it arrives before confirmation', async t => {
  const { server, chat, receive, tick } = await fixture(t);
  chat.messager.reply = async (_message, reply) => receive(reply.text, { isSelf: true });
  await receive('/sum');
  await tick(5000);
  assert.equal(server.conversations.size, 0);
  await receive(summary, { id: 'manual', isSelf: true });
  const [conversation] = server.conversations.values();
  assert.deepEqual(conversation.messages.map(entry => entry.message.id), ['manual']);
});

test('a summary cannot be sent after a WeChat login change during generation', async t => {
  const { server, chat, receive, tick, model } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const adapter = chat.messager = new WechatMessagerAdapter('token');
  const account = { id: 'profile', ownUsername: 'login', authenticated: true };
  adapter.handler = () => {};
  adapter.adoptAccount(account);
  const requests = [];
  t.mock.method(adapter, 'request', async url => {
    requests.push(url);
    return { items: [{ ...account }] };
  });
  model.generate = async () => {
    account.ownUsername = 'other';
    return summary;
  };
  await receive('/sum', { metadata: adapter.getTaskMetadata() });
  await tick(5000);
  assert.deepEqual(requests, ['/v1/accounts', '/v1/accounts']);
  assert.equal(server.deliveryFailures, 1);
  assert.equal(server.commandEchoes.size, 0, 'a rejected login never submitted the command reply');
});

test('shutdown cancels pending summaries and prevents delivery during generation', async t => {
  const { server, receive, tick, sent, model } = await fixture(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let attempts = 0;
  model.generate = async (_input, _instructions, signal) => {
    attempts++;
    started.resolve(signal);
    return finish.promise;
  };
  await receive('/sum');
  const processing = tick(5000);
  const signal = await started.promise;
  await receive('/sum', { channel: 'other' });
  const closing = server.close();
  assert.ok(signal.aborted);
  finish.resolve(summary);
  await Promise.all([processing, closing]);
  await tick(5000);
  assert.equal(attempts, 1);
  assert.equal(sent.length, 0);
  assert.equal(server.commands.size, 0);
});
