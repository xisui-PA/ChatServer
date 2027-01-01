const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveContextLimits } = require('../src/context-limits');
const { MEMORY_RETENTION_MS } = require('../src/limit');
const { ConversationMemoryStore, parseMemoryFile } = require('../src/conversations/memory-store');
const { memoryTokens, modelMemory, serializeMemoryFile } = require('../src/conversations/memory-format');
const { countTokens } = require('../src/models/tokens');
const { ModelReplier } = require('../src/repliers/model');
const { ReadImageTool } = require('../src/tools/read-image');
const { ReadVideoTool } = require('../src/tools/read-video');
const { ChatServer } = require('../src/server');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-format-'));
  const folder = path.join(dir, 'conversations');
  await fs.mkdir(folder);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = key => path.join(folder, createHash('sha256').update(key).digest('hex') + '.json');
  return { dir, file };
}

test('model memory distinguishes both occurrences of the repeated local hour without changing stored instants', t => {
  const previous = process.env.TZ;
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  process.env.TZ = 'America/Los_Angeles';
  const sourceTimestamp = '2026-11-01T08:30:00.123Z';
  const sentAt = '2026-11-01T09:30:00.456Z';
  const memory = {
    notes: [{ id: 'note:1', kind: 'fact', text: 'Earlier', sourceTimestamp }],
    replies: [{ id: 'reply:1', text: 'Later', sentAt }]
  };
  const visible = modelMemory(memory);
  assert.equal(visible.notes[0][2], '2026-11-01 01:30:00-07:00');
  assert.equal(visible.replies[0][1], '2026-11-01 01:30:00-08:00');
  const stored = JSON.parse(serializeMemoryFile(memory, false));
  assert.equal(stored.notes[0][2], Date.parse(sourceTimestamp));
  assert.equal(stored.replies[0][1], Date.parse(sentAt));
});

test('startup migrates idle histories once, skipping damaged files and media caches', async t => {
  const { dir, file } = await fixture(t);
  const time = '2020-01-01T00:00:00.123Z';
  const legacy = {
    version: 1,
    notes: [{ id: 'note:' + randomUUID(), kind: 'fact', text: 'Hello "world"\n你好 👋', sourceTimestamp: time }],
    replies: Array.from({ length: 10 }, (_, i) => ({
      id: 'reply:' + randomUUID(), sentAt: time, text: 'Reply ' + i, channel: 'room@chatroom',
      ...(i ? {} : { imageIds: ['generated-image:xyz'], direct: false })
    }))
  };
  const original = JSON.stringify(legacy, null, 2);
  await fs.writeFile(file('idle'), original);
  const skipped = new Map([
    [file('invalid'), '{'],
    [file('invalid-note'), '{"version":1,"notes":[{}],"replies":[]}'],
    [file('invalid-row'), '{"version":2,"notes":[["id","fact",null,"text"]],"replies":[]}'],
    [file('future'), '{"version":3,"notes":[],"replies":[]}'],
    [file('idle').replace('.json', '.images.json'), original]
  ]);
  for (const [name, data] of skipped) await fs.writeFile(name, data);
  const warnings = t.mock.method(console, 'warn', () => {});
  const start = async () => {
    const store = new ConversationMemoryStore(dir, resolveContextLimits('high'));
    await store.start();
    await store.close();
  };
  await start();
  assert.equal(warnings.mock.callCount(), 4);
  const compact = await fs.readFile(file('idle'), 'utf8');
  const migrated = JSON.parse(compact);
  assert.equal(migrated.version, 2);
  assert.equal(migrated.notes[0][2], Date.parse(time));
  assert.equal(compact.split('room@chatroom').length, 2);
  assert.deepEqual(parseMemoryFile(migrated), parseMemoryFile(legacy));
  assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(original) * 0.6);
  assert.ok(memoryTokens(legacy) < countTokens(JSON.stringify(parseMemoryFile(legacy))) * 0.6);
  await fs.utimes(file('idle'), 1000000000, 1000000000);
  const before = await fs.stat(file('idle'));
  await start();
  assert.equal((await fs.stat(file('idle'))).mtimeMs, before.mtimeMs);
  assert.equal(await fs.readFile(file('idle'), 'utf8'), compact);
  for (const [name, data] of skipped) assert.equal(await fs.readFile(name, 'utf8'), data);
});

test('server startup migrates legacy memory and preserves expiry and mixed reply metadata across modes', async t => {
  const { dir, file } = await fixture(t);
  const now = Date.now();
  const recent = new Date(now - 1000).toISOString();
  const expired = new Date(now - MEMORY_RETENTION_MS - 1).toISOString();
  const expiresAt = new Date(now - 1000 + MEMORY_RETENTION_MS).toISOString();
  const legacy = {
    version: 1,
    notes: [expired, recent].map((sourceTimestamp, i) => ({ id: 'n' + i, kind: 'fact', text: 'ok', sourceTimestamp, expiresAt })),
    replies: [
      { id: 'r1', sentAt: recent, text: 'first', channel: 'one', direct: true, expiresAt },
      { id: 'r2', sentAt: recent, text: 'second', channel: 'two', direct: false, expiresAt },
      { id: 'r3', sentAt: recent, text: 'third', expiresAt }
    ]
  };
  await fs.writeFile(file('key'), JSON.stringify(legacy));
  for (const mode of ['low', 'xhigh', 'low']) {
    const server = new ChatServer({ chats: [], tokenUsageMode: mode }, dir);
    await server.start();
    await server.close();
    const data = JSON.parse(await fs.readFile(file('key'), 'utf8'));
    assert.equal(data.version, 2);
    assert.equal(data.expiring, mode === 'low' ? true : undefined);
    assert.equal(data.channel, undefined);
    const expected = parseMemoryFile({ ...legacy, notes: legacy.notes.slice(1) });
    if (mode !== 'low') {
      for (const entry of [...expected.notes, ...expected.replies]) delete entry.expiresAt;
    }
    assert.deepEqual(parseMemoryFile(data), expected);
    assert.equal(serializeMemoryFile(expected, mode === 'low'), JSON.stringify(data) + '\n');
  }
});

test('invalid aliases cannot remove or cite hidden legacy IDs, even if they match exactly', async t => {
  const { dir, file } = await fixture(t);
  const limits = resolveContextLimits('high', { memoryTokenLimit: 100 });
  const notes = ['note:9', 'note:private', 'n0', 'note:visible'].map((id, i) => ({
    id, kind: 'fact', text: i + ' word'.repeat(40), sourceTimestamp: new Date(Date.now() - 5000 + i).toISOString()
  }));
  const replies = [{ id: 'r0', text: 'Old reply', sentAt: notes[0].sourceTimestamp }];
  await fs.writeFile(file('key'), JSON.stringify({ version: 1, notes, replies }));
  const store = new ConversationMemoryStore(dir, limits);
  await store.start();
  t.after(() => store.close());
  const memory = await store.load('key');
  assert.deepEqual(memory.notes.map(note => note.id), ['note:visible']);
  const valid = { kind: 'fact', text: 'New', sourceIds: ['message:live'] };
  const invalid = ['note:9', 'note:private', 'note:01', 'reply:0', 'reply:old', 'n0', 'r0'];
  const model = new ModelReplier({ generate: async () => JSON.stringify({
    reply: true, text: 'OK', memoryUpdates: {
      notes: [valid, ...invalid.map(id => ({ ...valid, text: id, sourceIds: ['message:live', id] }))],
      forget: [...invalid, 'message:live', 'note:visible']
    }
  }) }, [], undefined, 100, false, [], undefined, undefined, limits);
  const message = { id: 'message:live', senderId: 'alice', timestamp: new Date().toISOString(), text: 'Hello', contextLimits: limits };
  for (const view of [memory, undefined]) {
    const result = await model.replyTo({ ...message, memory: view }, 'optional');
    assert.equal(result.reply.text, 'OK');
    assert.deepEqual(result.memoryUpdates, { notes: [valid], forget: [] });
    await store.update('key', result.memoryUpdates, [message]);
  }
  const saved = parseMemoryFile(JSON.parse(await fs.readFile(file('key'), 'utf8')));
  assert.deepEqual(saved.notes.slice(0, notes.length), notes);
  assert.equal(saved.notes.length, notes.length + 1);
});

test('source citations allow fitted messages and authorized media even when older labels do not fit', async () => {
  const limits = resolveContextLimits('high', { conversationTextTokens: 500, conversationMetadataTokens: 100,
    cachedImageReferenceTokens: 10, cachedVideoReferenceTokens: 10 });
  const current = { id: 'live', senderId: 'alice', text: 'What was in the picture?' };
  const older = { ...current, id: 'older', text: ' old'.repeat(800) };
  const access = id => ({ list: async () => [{ id, messageId: 'source-' + id, senderId: 'alice', timestamp: new Date().toISOString() }] });
  const message = { ...current, contextLimits: limits, messages: [older, current],
    imageAccess: access('image'), videoAccess: access('video') };
  const model = new ModelReplier({ generate: async input => {
    const request = JSON.parse(input);
    assert.deepEqual(request.messages.map(item => item.id), ['live']);
    assert.equal(request.cachedImages, undefined);
    assert.equal(request.cachedVideos, undefined);
    return JSON.stringify({ reply: false, text: '', memoryUpdates: { forget: [],
      notes: ['live', 'source-image', 'source-video', 'older', 'unknown'].map(id => ({ kind: 'fact', text: id, sourceIds: [id] }))
    } });
  } });
  const result = await model.replyTo(message, 'optional');
  assert.deepEqual(result.memoryUpdates.notes.map(note => note.text), ['live', 'source-image', 'source-video']);
});

test('only successful media reads add omitted sources to the current generation', async t => {
  const { dir } = await fixture(t);
  const server = new ChatServer({ chats: [], contextLimits: { conversationTextTokens: 500, conversationMetadataTokens: 100 } }, dir);
  await server.start();
  t.after(() => server.close());
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=';
  const older = { senderId: 'alice', text: ' old'.repeat(800) };
  const current = { id: 'live', senderId: 'alice', text: 'Describe the media.' };
  const message = { ...current, contextLimits: server.limits, imageAccess: server.images.forConversation('room'),
    messages: [
      { ...older, id: 'photo', images: [{ id: 'image:1', load: async () => png }] },
      { ...older, id: 'missing', images: [{ id: 'image:2', load: async () => ({ status: 'unavailable' }) }] },
      { ...older, id: 'clip', video: { id: 'video:1', load: async () => assert.fail('transcript only') } },
      current
    ],
    videoTranscription: { cacheKey: 'fixture', transcribe: async () => ({ status: 'ready', durationSeconds: 2,
      segments: [{ startSeconds: 0, endSeconds: 1, text: 'Hello', timing: 'segment' }] }) }
  };
  let calls = 0;
  const model = new ModelReplier({ supportsImageToolResults: true, generate: async (input, _, signal, options) => {
    assert.deepEqual(JSON.parse(input).messages.map(item => item.id), ['live']);
    if (++calls === 1) {
      const [image, video] = options.localTools;
      const photo = await image.execute({ imageId: 'image:1' });
      assert.equal(photo.images[0].messageId, 'photo');
      await assert.rejects(image.execute({ imageId: 'image:2' }), /unavailable/);
      const clip = await video.execute({ videoId: 'video:1', content: 'transcript', timestampSeconds: null, cursor: null });
      assert.equal(clip.data.messageId, 'clip');
      assert.equal(clip.data.transcript.status, 'ready');
    }
    return JSON.stringify({ reply: false, text: '', memoryUpdates: { forget: [],
      notes: ['photo', 'missing', 'clip', 'unknown'].map(id => ({ kind: 'fact', text: id, sourceIds: [id] }))
    } });
  } }, [new ReadImageTool(), new ReadVideoTool()]);
  const result = await model.replyTo(message, 'optional');
  assert.deepEqual(result.memoryUpdates.notes.map(note => note.text), ['photo', 'clip']);
  const reused = await model.replyTo(message, 'optional');
  assert.deepEqual(reused.memoryUpdates.notes, []);
});

test('repaired updates resolve temporary IDs against the history that actually fit the request', async t => {
  const { dir, file } = await fixture(t);
  const limits = resolveContextLimits('high', { modelInputTokens: 32000 });
  const notes = Array.from({ length: 6 }, (_, i) => ({
    id: 'note:' + randomUUID(), kind: 'fact', text: i + ' knowledge'.repeat(700),
    sourceTimestamp: new Date(Date.now() - 100000 + i * 1000).toISOString()
  }));
  const reply = { id: 'reply:' + randomUUID(), sentAt: new Date().toISOString(), text: 'Yes', imageIds: ['image:abc'] };
  await fs.writeFile(file('key'), JSON.stringify({ version: 1, notes, replies: [reply] }));
  const store = new ConversationMemoryStore(dir, limits);
  await store.start();
  t.after(() => store.close());
  const memory = await store.load('key');
  assert.equal(memory.notes.length, notes.length);
  let visible;
  const provider = {
    async generate(input) {
      if (visible) return JSON.parse(input).output.slice(1);
      visible = JSON.parse(input).memory;
      assert.ok(visible.notes.length > 0 && visible.notes.length < notes.length);
      assert.equal(visible.notes[0][0], 'note:0');
      assert.deepEqual(visible.replies, modelMemory(memory).replies);
      assert.deepEqual(visible.replies[0][3].imageIds, ['image:abc']);
      assert.ok(!input.includes(reply.id));
      return '!' + JSON.stringify({ reply: false, text: '', memoryUpdates: {
        notes: [{ kind: 'fact', text: 'Updated', sourceIds: [visible.notes[0][0], visible.replies[0][0], 'message:live'] }],
        forget: [visible.notes[0][0]]
      } });
    }
  };
  const model = new ModelReplier(provider, [], ' persona'.repeat(27500), limits.memoryTokenLimit, false, [], undefined, undefined, limits);
  const message = { id: 'message:live', senderId: 'alice', timestamp: new Date().toISOString(), text: 'hello', memory, contextLimits: limits };
  const { memoryUpdates } = await model.replyTo(message, 'optional');
  const first = notes.find(note => note.text === visible.notes[0][3]);
  assert.deepEqual(memoryUpdates.forget, [first.id]);
  assert.deepEqual(memoryUpdates.notes[0].sourceIds, [first.id, reply.id, message.id]);
  await store.update('key', memoryUpdates, [message]);
  const saved = await store.load('key');
  assert.equal(saved.notes[0].id, notes[0].id);
  assert.ok(!saved.notes.some(note => note.id === first.id));
  assert.equal(saved.notes.find(note => note.text === 'Updated').sourceTimestamp, first.sourceTimestamp);
});
