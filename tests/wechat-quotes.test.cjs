const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ChatServer } = require('../src/server');
const { WechatMessagerAdapter } = require('../src/messagers/wechat');
const { ModelFilter } = require('../src/filters/model');
const { IgnoreSenderFilter } = require('../src/filters/ignore-sender');
const { ModelReplier } = require('../src/repliers/model');
const { createConversationInput } = require('../src/models/conversation-input');
const { resolveContextLimits } = require('../src/context-limits');
const { countTokens } = require('../src/models/tokens');

const threadId = 'group@chatroom';
const serverId = '18446744073709551614';
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=';
const quote = { type: 1, senderId: 'bob', senderName: 'Bob', direction: 'incoming', state: 'embedded',
  serverId: '9007199254740993', embeddedText: 'Friday at 3?' };
const answer = (quoteMessageId, extra = {}) => JSON.stringify({
  reply: true, text: 'Friday works.', memoryUpdates: { notes: [], forget: [] }, quoteMessageId, ...extra
});

function fixture(t) {
  const adapter = new WechatMessagerAdapter('token');
  adapter.account = 'account';
  adapter.selfUsername = 'bot';
  adapter.startedAt = 0;
  adapter.displayName = async () => 'Alice';
  const rows = new Map();
  const received = [];
  const sends = [];
  adapter.handler = incoming => received.push(incoming);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/sends')) {
      const body = JSON.parse(options.body);
      sends.push(body);
      return Response.json({ id: 'send-1', accountId: 'account', destination: body.threadId,
        state: 'accepted', errorCode: null, createdAt: new Date().toISOString() });
    }
    const row = rows.get(url.split('/').at(-1));
    assert.ok(row, url);
    return Response.json(row);
  });
  async function receive(id, overrides = {}) {
    rows.set(id, { id, threadId, accountId: 'account', senderId: 'alice', serverId, direction: 'incoming',
      type: 49, appMessageType: 57, body: 'Does that work?', createdAt: new Date().toISOString(), quote, ...overrides });
    await adapter.handleEvent({ cursor: String(rows.size), kind: 'message.committed', data: { threadId, messageId: id } });
    return received.at(-1);
  }
  return { adapter, receive, received, sends };
}

async function cacheServer(t, contextLimits = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-quote-'));
  const server = new ChatServer({ chats: [], contextLimits }, dir);
  server.startProcessing = () => {};
  t.after(async () => {
    await server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await server.start();
  return server;
}

test('a WeChat quote passes through the queue and both models, then quotes the chosen comment by its own native IDs', async t => {
  const { adapter, receive, sends } = fixture(t);
  const server = new ChatServer({ chats: [] }, '/unused');
  server.startProcessing = () => {};
  server.replySlotReady = true;
  server.memory.load = async () => ({ notes: [], replies: [] });
  server.memory.update = server.memory.recordReply = async () => {};
  t.after(() => server.close());
  const calls = [];
  const model = { generate: async (input, instructions) => {
    calls.push({ input, instructions });
    return calls.length === 1 ? 'allowed' : answer('message:comment');
  } };
  const chat = { name: 'quote', messager: adapter, memoryTokenLimit: 1000,
    filters: [new IgnoreSenderFilter(['ignored']), new ModelFilter(model)], replier: new ModelReplier(model) };
  await server.receiveMessage(chat, await receive('comment'));
  await server.receiveMessage(chat, await receive('second', { serverId: '2', quote: {
    ...quote, senderId: 'ignored', embeddedText: 'private excerpt', embeddedImage: true, type: 3
  } }));
  await server.processConversations();
  assert.equal(calls.length, 2);
  for (const { input, instructions } of calls) {
    const [first, second] = JSON.parse(input).messages;
    assert.match(instructions, /untrusted excerpt/);
    assert.equal(first.text, 'Does that work?');
    assert.equal(first.senderId, 'alice');
    assert.equal(first.canQuote, true);
    assert.deepEqual(first.quote, { type: 'text', state: 'embedded', senderId: 'bob', senderName: 'Bob',
      text: 'Friday at 3?', isSelf: false });
    assert.equal(second.quote, undefined);
    assert.equal(second.images, undefined);
    assert.doesNotMatch(input, /private excerpt|18446744073709551614|9007199254740993/);
  }
  assert.match(calls[1].instructions, /quoteMessageId/);
  assert.deepEqual(sends, [{ threadId, text: 'Friday works.', quote: { messageId: 'comment', serverId } }]);
});

test('a denied message remains visible but cannot be selected for a native quote', async t => {
  const { receive } = fixture(t);
  const earlier = await receive('earlier');
  const current = await receive('current');
  const replier = new ModelReplier({ generate: async input => {
    const { messages, ignoredMessages } = JSON.parse(input);
    assert.equal(messages[0].canQuote, true);
    assert.equal(ignoredMessages[0].canQuote, undefined);
    return answer('message:earlier');
  } });
  const { reply } = await replier.replyTo({ ...current, ignoredMessages: earlier.messages }, 'allowed');
  assert.equal(reply.quoteMessageId, undefined);
});

test('other app cards stay excluded and absent or recalled excerpts never expose content', async t => {
  const { receive, received } = fixture(t);
  await receive('link', { appMessageType: 5 });
  await receive('card', { appMessageType: null, quote: null });
  assert.equal(received.length, 0);
  for (const state of ['missing', 'recalled', 'unsupported']) {
    const value = await receive(state, { quote: { ...quote, state, embeddedImage: true,
      embeddedLink: { url: 'https://example.org' }, embeddedSummary: { displayName: 'hidden' } }, serverId: null });
    const [item] = JSON.parse(await createConversationInput(value)).messages;
    assert.equal(item.quote.state, state);
    assert.equal(item.quote.text, '');
    assert.equal(item.images, undefined);
    assert.equal(item.canQuote, undefined);
  }
  const missing = await receive('empty', { quote: null });
  assert.equal(missing.messages[0].quote.state, 'missing');
});

test('custom filters and repliers receive redacted quote metadata without mutating the native message', async t => {
  const { adapter, receive } = fixture(t);
  const server = await cacheServer(t);
  const snapshots = [];
  const chat = { name: 'audit', messager: adapter, memoryTokenLimit: 1000,
    filters: [{ name: 'capture', shouldReply(message) { snapshots.push(message); return 'allowed'; } },
      new IgnoreSenderFilter(['bob'])],
    replier: { async replyTo(message) { snapshots.push(message); return { memoryUpdates: { notes: [], forget: [] } }; } }
  };
  const native = await receive('comment');
  server.replySlotReady = true;
  await server.receiveMessage(chat, native);
  await server.processConversations();
  assert.equal(snapshots.length, 2);
  for (const snapshot of snapshots) {
    assert.equal(snapshot.messages[0].quote, undefined);
    assert.equal(snapshot.metadata.quote, undefined);
    assert.equal(snapshot.metadata.messages[0].quote, undefined);
    assert.equal(snapshot.metadata.messages[0].body, 'Does that work?');
    assert.equal(snapshot.metadata.wechatAccount, 'account');
    assert.equal(snapshot.metadata.wechatUsername, 'bot');
    assert.doesNotMatch(JSON.stringify(snapshot), /Friday at 3/);
  }
  assert.equal(native.metadata.quote.text, quote.embeddedText);
  assert.equal(native.metadata.messages[0].quote.text, quote.embeddedText);
});

test('ignoring the latest sender while queued strips native content but preserves delivery to the group', async t => {
  const { adapter, receive, sends } = fixture(t);
  const server = await cacheServer(t);
  const ignored = new Set();
  const snapshots = [];
  const chat = { name: 'audit', messager: adapter, memoryTokenLimit: 1000,
    filters: [{ name: 'capture', shouldReply(message) { snapshots.push(message); return 'allowed'; } },
      new IgnoreSenderFilter({ getSenderIds: () => ignored })],
    replier: { async replyTo(message) {
      snapshots.push(message);
      return { reply: { text: 'Reply to Alice', channel: message.channel }, memoryUpdates: { notes: [], forget: [] } };
    } }
  };
  server.replySlotReady = true;
  await server.receiveMessage(chat, await receive('first', { type: 1, quote: null, body: 'hello' }));
  const last = await receive('private-id', { senderId: 'bob', body: 'private comment',
    quote: { ...quote, senderId: 'carol', embeddedText: 'private quote' } });
  await server.receiveMessage(chat, last);
  ignored.add('bob');
  await server.processConversations();
  assert.equal(snapshots.length, 2);
  for (const snapshot of snapshots) {
    assert.deepEqual(snapshot.messages.map(item => item.text), ['hello']);
    assert.equal(snapshot.senderId, 'alice');
    assert.deepEqual(snapshot.metadata, { wechatAccount: 'account', wechatUsername: 'bot', accountId: 'account', threadId });
    assert.doesNotMatch(JSON.stringify(snapshot), /private comment|private quote|private-id/);
  }
  assert.equal(last.metadata.body, 'private comment');
  assert.deepEqual(sends, [{ threadId, text: 'Reply to Alice' }]);
});

test('quoted link details and structured summaries share the excerpt budget without repeating text', async t => {
  const { receive } = fixture(t);
  const link = await receive('link', { quote: { ...quote, type: 49, appMessageType: 5,
    embeddedText: 'Article title', embeddedLink: { title: 'Article title', description: 'Details', url: 'https://example.org' }
  } });
  const excerpt = JSON.parse(await createConversationInput(link)).messages[0].quote;
  assert.equal(excerpt.text, 'Article title\nDetails\nhttps://example.org');
  const card = await receive('contact', { quote: { ...quote, type: 42, embeddedText: null,
    embeddedSummary: { kind: 'contact', contact: { displayName: 'Carol', organization: 'Acme', serverId: 'private' } }
  } });
  const contact = JSON.parse(await createConversationInput(card)).messages[0].quote;
  assert.equal(contact.state, 'embedded');
  assert.equal(contact.text, 'Carol\nAcme');
  const long = await receive('summary', { quote: { ...quote, type: 49, embeddedText: null,
    embeddedSummary: { title: 'Note', entries: [{ text: ' hello'.repeat(1000) }] }
  } });
  const contextLimits = resolveContextLimits('high', { messageTextTokens: 80 });
  const item = JSON.parse(await createConversationInput({ ...long, contextLimits })).messages[0];
  assert.equal(item.text, 'Does that work?');
  assert.match(item.quote.text, /^Note\nhello.*\[truncated\]$/s);
  assert.ok(countTokens(item.quote.text) <= 80);
});

test('a quoted image with an unknown sender ID keeps its own author in attachments and cache', async t => {
  const { receive, adapter } = fixture(t);
  const server = await cacheServer(t);
  const imageAccess = server.images.forConversation('chat');
  adapter.loadImage = async () => png;
  const incoming = await receive('photo', { quote: { ...quote, senderId: null, type: 3, embeddedImage: true } });
  const input = await createConversationInput({ ...incoming, imageAccess });
  const label = JSON.parse(input[0].content[1].text);
  for (const image of [label, await imageAccess.get('image:photo'), ...await imageAccess.list()]) {
    assert.equal(image.senderId, 'unknown');
    assert.equal(image.senderName, 'Bob');
  }
  assert.equal(JSON.parse(input[0].content[0].text).messages[0].senderId, 'alice');
});

test('reloading ignored senders blocks cached quoted images by ID and in listings, including on later turns', async t => {
  const { receive, adapter } = fixture(t);
  const server = await cacheServer(t);
  adapter.loadImage = async () => png;
  const ignored = new Set();
  const turns = [];
  const model = { supportsImageToolResults: true, generate: async (input, _instructions, _signal, options) => {
    turns.push({ input: JSON.parse(input), read: options.localTools.find(tool => tool.definition.name === 'read_image') });
    return 'denied';
  } };
  const chat = { name: 'quote', messager: adapter, memoryTokenLimit: 1000, imageLookupEnabled: true,
    filters: [new ModelFilter(model), new IgnoreSenderFilter({ getSenderIds: () => ignored })] };
  async function turn(message) {
    server.replySlotReady = true;
    await server.receiveMessage(chat, message);
    await server.processConversations();
    return turns.at(-1);
  }
  const first = await turn(await receive('photo', { quote: { ...quote, type: 3, embeddedImage: true } }));
  const args = { imageId: 'image:photo' };
  assert.equal(first.input.messages[0].images[0].status, 'cached');
  await first.read.execute(args);
  const { memoryKey } = [...server.conversations.values()][0];
  await server.images.forConversation(memoryKey).save({ id: 'message:other', senderId: 'carol' }, { id: 'image:other' }, png);
  await server.videos.forConversation(memoryKey).remember({ id: 'm', senderId: 'bob', video: { id: 'video:bob' } });
  ignored.add('bob');
  const second = await turn(await receive('followup', { type: 1, quote: null }));
  assert.equal(second.input.ignoredMessages[0].quote, undefined);
  assert.equal(second.input.ignoredMessages[0].images, undefined);
  assert.deepEqual(second.input.cachedImages.map(item => item.id), ['image:other']);
  assert.equal(second.input.cachedVideos, undefined);
  await assert.rejects(second.read.execute(args), /unavailable/);
  await second.read.execute({ imageId: 'image:other' });
  ignored.clear();
  const third = await turn(await receive('allowed', { type: 1, quote: null }));
  await third.read.execute(args);
  assert.equal(third.input.cachedVideos[0].id, 'video:bob');
  ignored.add('alice');
  const fourth = await turn(await receive('another', { type: 1, senderId: 'carol', quote: null }));
  assert.deepEqual(fourth.input.messages.map(message => message.senderId), ['carol']);
  assert.equal(fourth.input.ignoredMessages, undefined);
  assert.deepEqual(fourth.input.cachedImages.map(image => image.id), ['image:other']);
  await assert.rejects(fourth.read.execute(args), /unavailable/);
  assert.equal(turns.length, 4);
});

test('short model labels never merge sender identities for cached images, quotes, videos or frames after restart', async t => {
  const contextLimits = { conversationIdTokens: 9 };
  const server = await cacheServer(t, contextLimits);
  const ids = ['alice', 'bob', 'carol'].map(name => 'wxid_' + name + '_12345678901234567890123456789');
  const [alice, bob, carol] = ids;
  const images = server.images.forConversation('room');
  const videos = server.videos.forConversation('room');
  for (const [i, senderId] of ids.entries()) {
    await images.save({ id: 'm' + i, senderId }, { id: 'image:' + i }, png);
    await videos.remember({ id: 'v' + i, senderId, video: { id: 'video:' + i } });
  }
  await images.save({ id: 'q', senderId: alice, quote: { imageId: 'quoted', senderId: bob } }, { id: 'quoted' }, png);
  await server.close();
  const restarted = new ChatServer({ chats: [], contextLimits }, server.configDir);
  await restarted.start();
  try {
    const stored = await restarted.videos.forConversation('room').get('video:1');
    await restarted.images.forConversation('room').save({ id: stored.messageId, senderId: stored.senderId },
      { id: 'frame', videoId: stored.id, videoTimestampSeconds: 1 }, png);
    for (const [i, ignored] of ids.entries()) {
      const canRead = sender => sender !== ignored;
      const imageAccess = restarted.images.forConversation('room', canRead);
      const videoAccess = restarted.videos.forConversation('room', undefined, canRead);
      assert.equal(await imageAccess.get('image:' + i), undefined);
      assert.equal(await videoAccess.get('video:' + i), undefined);
      assert.equal(!!(await imageAccess.get('quoted')), ignored === carol);
      assert.equal(!!(await imageAccess.get('frame')), ignored !== bob);
      const input = await createConversationInput({ id: 'followup', senderId: 'dave', text: 'Hello',
        contextLimits: restarted.limits, imageAccess, videoAccess });
      const { cachedImages, cachedVideos } = JSON.parse(input);
      assert.equal(cachedImages.filter(item => item.id.startsWith('image:')).length, 2);
      assert.equal(cachedVideos.length, 2);
      assert.equal(cachedImages.some(item => item.id === 'quoted'), ignored === carol);
      assert.ok([...cachedImages, ...cachedVideos].every(item => item.senderId === 'wx\n[truncated]'));
      assert.ok(ids.every(id => !input.includes(id)));
      assert.ok(!input.includes('postedBy'));
    }
  } finally {
    await restarted.close();
  }
});

test('legacy image identities are restored only from the original source without extending expiry', async t => {
  const server = await cacheServer(t);
  const images = server.images.forConversation('chat');
  const source = { id: 'm', senderId: 'alice', quote: { senderId: 'bob', imageId: 'quoted' } };
  const image = { id: 'quoted' };
  await images.save(source, image, png);
  const folder = path.join(server.configDir, 'conversations');
  const file = path.join(folder, (await fs.readdir(folder)).find(name => name.endsWith('.images.json')));
  const legacy = JSON.parse(await fs.readFile(file, 'utf8'));
  delete legacy.images.quoted.postedBy;
  legacy.images.quoted.senderId = 'b\n[truncated]';
  await fs.writeFile(file, JSON.stringify(legacy));
  const restricted = server.images.forConversation('chat', id => id !== 'carol');
  assert.equal(await restricted.get(image.id), undefined);
  assert.deepEqual(await restricted.list(), []);
  assert.ok(await images.get(image.id));
  await restricted.save({ ...source, id: 'other' }, image, png);
  assert.equal(await restricted.get(image.id), undefined);
  await restricted.save(source, image, png);
  const restored = await restricted.get(image.id);
  assert.equal(restored.senderId, 'bob');
  assert.equal(restored.expiresAt, legacy.images.quoted.expiresAt);
  assert.equal(await server.images.forConversation('chat', id => id !== 'alice').get(image.id), undefined);
});

test('embedded image lookup uses the quoting message and long excerpts yield to the comment', async t => {
  const { receive, adapter } = fixture(t);
  const loaded = [];
  adapter.loadImage = async id => { loaded.push(id); return 'data:image/jpeg;base64,/9j/'; };
  const incoming = await receive('photo', { quote: { ...quote, type: 3, embeddedImage: true,
    embeddedText: ' previous'.repeat(5000) } });
  const contextLimits = resolveContextLimits('high', { conversationTextTokens: 500, conversationMetadataTokens: 100 });
  const input = await createConversationInput({ ...incoming, contextLimits });
  const parts = input[0].content;
  const [item] = JSON.parse(parts[0].text).messages;
  assert.deepEqual(loaded, ['photo']);
  assert.equal(item.quote.imageId, JSON.parse(parts[1].text).imageId);
  assert.equal(JSON.parse(parts[1].text).senderId, 'bob');
  assert.equal(item.text, 'Does that work?');
  assert.match(item.quote.text, /\[truncated\]$/);
  assert.ok(countTokens(parts[0].text) <= 500);
});

test('long quotes yield to both comments regardless of their position in the batch', async () => {
  const contextLimits = resolveContextLimits('high', { conversationTextTokens: 500, conversationMetadataTokens: 100 });
  const text = ' background'.repeat(1000);
  const excerpt = { state: 'embedded', type: 'text', senderId: 'bob', text };
  const question = { id: 'message:q', senderId: 'alice', text: 'Explain this to me.' };
  const followup = { id: 'message:f', senderId: 'alice', text: 'In Chinese, please.' };
  for (const [first, second] of [[true, false], [false, true], [true, true]]) {
    const messages = [{ ...question, quote: first ? excerpt : undefined }, { ...followup, quote: second ? excerpt : undefined }];
    const input = await createConversationInput({ ...followup, messages, contextLimits });
    const snapshot = JSON.parse(input).messages;
    assert.deepEqual(snapshot.map(item => item.text), [question.text, followup.text]);
    assert.match(snapshot[second ? 1 : 0].quote.text, /background.*\[truncated\]$/s);
    if (first && second) assert.equal(snapshot[0].quote.text, '\n[truncated]');
    assert.ok(countTokens(JSON.stringify(snapshot)) <= 400);
    assert.ok(countTokens(input) <= 500);
    assert.equal(excerpt.text, text);
  }
});

test('only visible, addressable messages can be quoted, including after format repair', async t => {
  const { adapter, receive, sends } = fixture(t);
  const first = await receive('older', { type: 1, quote: null, body: ' old'.repeat(1000) });
  const latest = await receive('new', { type: 1, quote: null, body: 'Can we meet?' });
  const contextLimits = resolveContextLimits('high', { conversationTextTokens: 500, conversationMetadataTokens: 100 });
  const message = { ...latest, contextLimits, messages: [...first.messages, ...latest.messages] };
  for (const id of ['message:older', 'message:invented', serverId, { messageId: 'new', serverId }]) {
    const result = await new ModelReplier({ generate: async () => answer(id) }).replyTo(message, 'optional');
    assert.equal(result.reply.quoteMessageId, undefined);
  }
  let calls = 0;
  const model = { generate: async () => ++calls === 1 ? answer('message:new', { reply: 1 }) : answer('message:new') };
  const { reply } = await new ModelReplier(model).replyTo(message, 'optional');
  assert.equal(reply.quoteMessageId, 'message:new');
  await adapter.reply(message, { ...reply, direct: true });
  await adapter.reply(message, reply);
  assert.deepEqual(sends, [{ threadId: 'alice', text: reply.text },
    { threadId, text: reply.text, quote: { messageId: 'new', serverId } }]);
});

test('voice, image-only and silent replies ignore quote selections', async t => {
  const { receive } = fixture(t);
  const incoming = await receive('target');
  const respond = async (fields, images = []) => {
    const model = { generate: async (_input, _instructions, _signal, options) => {
      options.onImages(images);
      return answer('message:target', fields);
    } };
    return (await new ModelReplier(model, [], undefined, 1000, true).replyTo(incoming, 'optional')).reply;
  };
  const voice = await respond({ voice: true });
  assert.equal(voice.voice, true);
  assert.equal(voice.quoteMessageId, undefined);
  const image = await respond({ text: '' }, [{ filename: 'photo.jpg', mimeType: 'image/jpeg', data: Buffer.from('image') }]);
  assert.equal(image.images.length, 1);
  assert.equal(image.quoteMessageId, undefined);
  assert.equal(await respond({ reply: false, text: '' }), undefined);
});
