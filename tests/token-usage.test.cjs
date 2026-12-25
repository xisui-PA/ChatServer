const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { LOW_CONTEXT, resolveContextLimits, CONTEXT_MAXIMUMS } = require('../src/context-limits');
const { ChatServer } = require('../src/server');
const { registerMessager } = require('../src/messagers/registry');
const { ConversationMemoryStore, parseMemoryFile } = require('../src/conversations/memory-store');
const { memoryTokens, modelMemory } = require('../src/conversations/memory-format');
const { createConversationInput } = require('../src/models/conversation-input');
const { countTokens } = require('../src/models/tokens');
const { assertInputBudget, modelInputTokens } = require('../src/models/input-budget');
const { MAX_MESSAGES_PER_SNAPSHOT, MAX_IMAGES_PER_SNAPSHOT, MEMORY_RETENTION_MS, MEMORY_COMPACTION_RETRY_MS, VIDEO_TRANSCRIPT_TOKENS } = require('../src/limit');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-token-mode-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('chat presets prioritize memory while sharing a single set of ceilings', () => {
  assert.deepEqual(resolveContextLimits('low'), LOW_CONTEXT);
  assert.deepEqual(resolveContextLimits(), resolveContextLimits('high'));
  for (const [mode, total, memory, snapshot, context, tool, labels] of [
    ['low', 11000, 1000, 8000, 2000, 8000, 1000],
    ['high', 200000, 180000, 16000, 4000, 12000, 2000],
    ['xhigh', 800000, 760000, 32000, 8000, 16000, 4000]
  ]) {
    const limits = resolveContextLimits(mode);
    assert.equal(limits.conversationTextTokens + limits.messagerContextTokens + limits.memoryTokenLimit, total);
    assert.equal(limits.memoryTokenLimit, memory);
    assert.equal(limits.conversationTextTokens, snapshot);
    assert.equal(limits.messagerContextTokens, context);
    assert.equal(limits.toolResultTokens, tool);
    assert.equal(limits.cachedImageReferenceTokens, labels);
    assert.equal(limits.cachedVideoReferenceTokens, labels);
    assert.equal(limits.maxMemoryTokenLimit, 760000);
    assert.equal(limits.modelInputTokens, 1000000);
    assert.equal('videoTranscriptTokens' in limits, false);
    assert.ok(Object.isFrozen(limits));
    if (mode !== 'low') {
      assert.ok(memory >= total * 0.9);
      for (const [key, value] of Object.entries(limits)) {
        if (Number.isInteger(value) && value !== LOW_CONTEXT[key]) assert.equal(value % 1000, 0);
      }
    }
  }
  const schema = require('../schemas/config.schema.json');
  for (const [key, maximum] of Object.entries(CONTEXT_MAXIMUMS)) {
    assert.equal(schema.properties.contextLimits.properties[key].maximum, maximum, key);
    for (const mode of ['low', 'high', 'xhigh']) {
      assert.equal(resolveContextLimits(mode, CONTEXT_MAXIMUMS)[key], maximum);
      assert.throws(() => resolveContextLimits(mode, { [key]: maximum + 1 }), /must not exceed/);
    }
  }
  assert.equal(schema.definitions.messager.properties.memoryTokenLimit.maximum, CONTEXT_MAXIMUMS.memoryTokenLimit);
  assert.equal(schema.properties.tokenUsageMode.default, 'high');
  assert.deepEqual(Object.keys(schema.properties.contextLimits.properties).sort(),
    Object.keys(LOW_CONTEXT).filter(key => key !== 'mode').sort());
});

test('the shared request cap admits exactly one million estimated tokens and rejects one more', () => {
  // Use image reserves to exercise the boundary without tokenizing a million words.
  const input = [{ role: 'user', content: Array(480).fill({ type: 'input_image', image_url: 'fixture' }) }];
  const instructions = 'Inspect' + ' test'.repeat(1000000 - modelInputTokens(input, 'Inspect'));
  assert.equal(modelInputTokens(input, instructions), 1000000);
  assert.doesNotThrow(() => assertInputBudget(input, instructions));
  assert.throws(() => assertInputBudget(input, instructions + ' test'), /1000000-token budget/);
});

test('high and xhigh retain a large conversation without taking space from current messages', async () => {
  const text = ' background'.repeat(900);
  const notes = Array.from({ length: 110 }, (_, i) => ({
    id: 'note:' + i, kind: 'fact', text, sourceTimestamp: '2026-01-01T00:00:00.000Z'
  }));
  const memory = { notes, replies: [] };
  assert.ok(memoryTokens(memory) > 100000);
  for (const mode of ['high', 'xhigh']) {
    const contextLimits = resolveContextLimits(mode);
    const input = await createConversationInput({ senderId: 'alice', text: 'What did we decide?', memory, contextLimits });
    const prompt = JSON.parse(input);
    assert.deepEqual(prompt.memory, modelMemory(memory));
    assert.equal(prompt.messages[0].text, 'What did we decide?');
    assertInputBudget(input, 'Reply to Alice.', [], contextLimits.modelInputTokens);
  }
});

test('config defaults to high and applies exact overrides once, with pipeline memory taking precedence', async t => {
  const dir = await fixture(t);
  const write = data => fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(data));
  assert.equal((await loadConfig(dir, { createIfMissing: true })).values.tokenUsageMode, 'high');
  registerMessager('token-fixture', () => ({ name: 'fixture', start() {}, reply() {} }));
  const chat = memoryTokenLimit => ({ messager: { name: 'token-fixture', replier: 'p/m', memoryTokenLimit } });
  await write({ contextLimits: { messagerContextTokens: 4321, memoryTokenLimit: 23456, modelInputTokens: 123456 },
    chats: [chat(), chat(20001)] });
  const options = (await loadConfig(dir)).values;
  const server = new ChatServer(options, dir);
  await write({ tokenUsageMode: 'low' });
  assert.equal(server.limits.messagerContextTokens, 4321);
  assert.equal(server.limits.modelInputTokens, 123456);
  assert.equal(server.limits.conversationTextTokens, 16000);
  assert.deepEqual(server.buildChats({ get: () => ({}) }).map(chat => chat.memoryTokenLimit), [23456, 20001]);
  assert.equal(new ChatServer((await loadConfig(dir)).values, dir).limits.mode, 'low');
  const warnings = t.mock.method(console, 'warn', () => {});
  await write({ tokenUsageMode: 'xhigh', contextLimits: { videoTranscriptTokens: 12000, memoryTokenLimit: 5000 } });
  assert.deepEqual((await loadConfig(dir)).values.contextLimits, { memoryTokenLimit: 5000 });
  assert.match(warnings.mock.calls[0].arguments[0], /videoTranscriptTokens/);
  assert.equal(resolveContextLimits('high', { maxMemoryTokenLimit: 73000 }).memoryTokenLimit, 73000);
  assert.throws(() => resolveContextLimits('high', { maxMemoryTokenLimit: 73000, memoryTokenLimit: 73001 }), /memoryTokenLimit/);
  for (const data of [{ tokenUsageMode: 'medium' }, { tokenUsageMode: null }, { contextLimits: [] },
    { contextLimits: { messageTextTokens: 1.5 } }, { contextLimits: { maxImagesPerSnapshot: 99 } },
    { contextLimits: { conversationMetadataTokens: 8000, conversationTextTokens: 8000 } }, { chats: [chat(760001)] }]) {
    await write(data);
    await assert.rejects(loadConfig(dir), /tokenUsageMode|contextLimits|memoryTokenLimit/);
  }
});

test('lower input caps constrain preset memory and reject incompatible explicit memory at startup', async t => {
  const dir = await fixture(t);
  const contextLimits = { modelInputTokens: 64000 };
  const limits = resolveContextLimits('high', contextLimits);
  assert.equal(limits.memoryTokenLimit, 64000 - 16000 - 4000 - 2000 - 4096);
  assert.equal(limits.maxMemoryTokenLimit, limits.memoryTokenLimit);
  assert.throws(() => resolveContextLimits('high', { modelInputTokens: 20000 }), /modelInputTokens/);
  assert.throws(() => resolveContextLimits('high', { ...contextLimits, memoryTokenLimit: 64000 }), /memoryTokenLimit/);
  const options = { contextLimits, chats: [
    { messager: { name: 'wechat', replier: 'p/m', memoryTokenLimit: limits.maxMemoryTokenLimit + 1 } }
  ] };
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(options));
  await assert.rejects(loadConfig(dir), /messager.memoryTokenLimit/);
  assert.throws(() => new ChatServer(options, dir), /messager.memoryTokenLimit/);
  options.chats[0].messager.memoryTokenLimit = limits.maxMemoryTokenLimit;
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(options));
  assert.equal((await loadConfig(dir)).values.chats[0].messager.memoryTokenLimit, limits.maxMemoryTokenLimit);
});

test('a reduced input cap compacts existing history in bounded batches without dropping unprocessed entries', async t => {
  const dir = await fixture(t);
  const original = new ConversationMemoryStore(dir, resolveContextLimits());
  await original.start();
  const source = { id: 'source', timestamp: new Date().toISOString() };
  const notes = Array.from({ length: 110 }, (_, i) => ({
    kind: 'fact', text: i + ' sample'.repeat(950), sourceIds: [source.id]
  }));
  await original.update('key', { notes, forget: [] }, [source]);
  const before = await original.load('key');
  await original.close();
  const limits = resolveContextLimits('high', { modelInputTokens: 64000 });
  const restarted = new ConversationMemoryStore(dir, limits);
  await restarted.start();
  t.after(() => restarted.close());
  const batches = [];
  const compact = async older => {
    assertInputBudget(JSON.stringify(modelMemory(older)), 'Summarize.', [], 64000);
    batches.push(older);
    return 'Summary of earlier turns.';
  };
  const view = await restarted.load('key', limits.memoryTokenLimit, compact);
  assert.equal(batches.length, 1);
  assert.ok(memoryTokens(view) <= limits.memoryTokenLimit);
  assert.equal(view.notes.at(-1).id, before.notes.at(-1).id);
  const [file] = await fs.readdir(path.join(dir, 'conversations'));
  const saved = parseMemoryFile(JSON.parse(await fs.readFile(path.join(dir, 'conversations', file), 'utf8')));
  assert.equal(saved.notes[0].kind, 'summary');
  assert.deepEqual([...batches[0].notes, ...saved.notes.slice(1)], before.notes);
  const after = await restarted.load('key', limits.memoryTokenLimit, compact);
  assert.equal(batches.length, 2);
  assert.equal(after.notes[0].kind, 'summary');
  assert.equal(after.notes.at(-1).id, before.notes.at(-1).id);
});

test('a reduced cap counts the actual compaction prompt and preserves the suffix of oversized notes', async t => {
  const { summaryInstructions } = require('../src/conversations/memory-budget');
  const dir = await fixture(t);
  const sourceTimestamp = new Date(Date.now() - 1000).toISOString();
  const text = ' fact'.repeat(13000) + ' 🌱 important ending';
  const original = { id: 'old', kind: 'summary', sourceTimestamp, text };
  const limits = resolveContextLimits('high', { modelInputTokens: 16384, conversationTextTokens: 5000,
    conversationMetadataTokens: 1000, messagerContextTokens: 1000 });
  const store = new ConversationMemoryStore(dir, limits);
  await store.start();
  t.after(() => store.close());
  await store.recordReply('test', { text: 'Keep this reply.', channel: 'chat', direct: false });
  const [file] = await fs.readdir(path.join(dir, 'conversations'));
  const filename = path.join(dir, 'conversations', file);
  const read = async () => parseMemoryFile(JSON.parse(await fs.readFile(filename, 'utf8')));
  const saved = await read();
  const seed = async note => fs.writeFile(filename, JSON.stringify({ version: 1, ...saved, notes: [note] }));
  const calls = [];
  const compact = async (batch, budget) => {
    calls.push(batch);
    assertInputBudget(JSON.stringify(modelMemory(batch)), summaryInstructions(budget), [], limits.modelInputTokens);
    return 'Condensed history.';
  };
  await seed(original);
  const result = await store.load('test', limits.memoryTokenLimit, compact);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].notes[0].text, text);
  assert.equal(result.notes[0].text, 'Condensed history.');
  assert.deepEqual(result.replies, saved.replies);

  const huge = '🌱 fact '.repeat(4000);
  await seed({ ...original, text: huge });
  const smaller = resolveContextLimits('high', { modelInputTokens: 9000, conversationTextTokens: 1500,
    conversationMetadataTokens: 250, messagerContextTokens: 500 });
  const reduced = new ConversationMemoryStore(dir, smaller);
  await reduced.start();
  t.after(() => reduced.close());
  const received = [];
  for (let i = 0; i < 5; i++) {
    const previous = calls.length;
    await reduced.load('test', smaller.memoryTokenLimit, async (batch, budget) => {
      assertInputBudget(JSON.stringify(modelMemory(batch)), summaryInstructions(budget), [], smaller.modelInputTokens);
      return compact(batch, budget);
    });
    assert.equal(calls.length, previous + 1);
    const batch = calls.at(-1);
    const part = batch.notes.find(note => note.id === original.id);
    assert.ok(part?.text && part.text.isWellFormed());
    received.push(part.text);
    const current = await read();
    assert.deepEqual(current.replies, saved.replies);
    const remainder = current.notes.find(note => note.id === original.id);
    assert.equal(received.join('') + (remainder?.text ?? ''), huge);
    if (!remainder) break;
    assert.ok(remainder.text.isWellFormed());
  }
  assert.ok(received.length > 1);
  assert.equal(received.join(''), huge);
});

test('compaction keeps confirmed replies and independently fitting notes whole at batch boundaries', () => {
  const { compactionBatch, summaryInstructions } = require('../src/conversations/memory-budget');
  const instructions = summaryInstructions(226);
  const old = { id: 'old', kind: 'summary', sourceTimestamp: '2026-01-01T00:00:00Z', text: '' };
  const reply = { id: 'r1', text: 'I do not authorize this. ' + ' More details.'.repeat(51),
    sentAt: '2026-01-02T00:00:00Z', imageIds: ['img'] };
  const older = { notes: [old], replies: [reply] };
  old.text = ' fact'.repeat(9000 - modelInputTokens(JSON.stringify(modelMemory(older)), instructions) + 90);
  const original = structuredClone(older);
  const result = compactionBatch(older, 226, 9000);
  assert.deepEqual(result.batch, { notes: [old], replies: [] });
  assert.deepEqual(result.remainder, { notes: [], replies: [reply] });
  assert.deepEqual(older, original);
  const large = { ...old, id: 'large', sourceTimestamp: reply.sentAt };
  const small = { ...old, text: reply.text };
  const pair = compactionBatch({ notes: [small, large], replies: [] }, 226, 9000);
  assert.deepEqual(pair.batch.notes, [large]);
  assert.deepEqual(pair.remainder.notes, [small]);
  assert.throws(() => compactionBatch({ notes: [], replies: [reply] }, 226, 100), /confirmed reply/);
});

test('a four-image snapshot keeps the newest attachments that fit even without memory', async () => {
  const contextLimits = resolveContextLimits('low', { modelInputTokens: 16384 });
  const loaded = [];
  const messages = Array.from({ length: 4 }, (_, i) => ({
    id: 'm' + i, senderId: 'user', text: ' hello'.repeat(1500),
    images: [{ id: 'i' + i, load: async () => { loaded.push(i); return 'data:image/png;base64,aaaa'; } }]
  }));
  const instructions = ' instruction'.repeat(1800);
  for (const memory of [undefined, { notes: [], replies: [] }]) {
    loaded.length = 0;
    const input = await createConversationInput({ ...messages.at(-1), messages, contextLimits, memory,
      additionalContext: ' test'.repeat(1950) }, undefined, { instructions });
    assertInputBudget(input, instructions, [], contextLimits.modelInputTokens);
    const parts = input[0].content;
    const attached = parts.filter(part => part.type === 'input_image').length;
    assert.ok(attached > 0 && attached < 4);
    assert.deepEqual(loaded, [0, 1, 2, 3].slice(-attached));
    const prompt = JSON.parse(parts[0].text);
    assert.deepEqual(prompt.messages.map(m => m.images[0].status),
      [0, 1, 2, 3].map(i => loaded.includes(i) ? 'attached' : 'omitted: model input budget'));
    assert.equal(parts.length, 1 + 2 * attached);
  }
});

test('large tool definitions and media reduce only the memory sent in the current request', async () => {
  const contextLimits = resolveContextLimits('high', { modelInputTokens: 64000 });
  const memory = { notes: Array.from({ length: 36 }, (_, i) => ({
    id: 'n' + i, kind: 'fact', sourceTimestamp: new Date(i).toISOString(), text: i + ' fact'.repeat(950)
  })), replies: [] };
  const tools = [{ type: 'function', description: ' description'.repeat(24000) }];
  const message = { contextLimits, memory, id: 'm', senderId: 'a', text: 'What happened?',
    images: Array.from({ length: 4 }, (_, i) => ({ id: 'i' + i, load: async () => 'data:image/png;base64,aaaa' })) };
  const input = await createConversationInput(message, undefined, { instructions: 'Reply', tools });
  assertInputBudget(input, 'Reply', tools, 64000);
  const data = JSON.parse(input[0].content[0].text);
  assert.equal(data.messages[0].text, message.text);
  assert.ok(data.memory.notes.length > 0 && data.memory.notes.length < memory.notes.length);
  assert.equal(data.memory.notes.at(-1)[3], memory.notes.at(-1).text);
  assert.equal(memory.notes.length, 36);
});

test('small snapshot overrides fit the serialized message, escapes and envelope', async () => {
  const tightReserve = resolveContextLimits('high', { conversationTextTokens: 1000, conversationMetadataTokens: 999 });
  const short = { id: 'm', senderId: 'a', text: 'Please tell me how this works.', contextLimits: tightReserve };
  assert.equal(JSON.parse(await createConversationInput(short)).messages[0].text, short.text);
  for (const conversationMetadataTokens of [200, 10]) {
    const contextLimits = resolveContextLimits('high', { conversationTextTokens: 1000, conversationMetadataTokens });
    for (const text of [' word'.repeat(1400), '🌱 "\n\\'.repeat(600)]) {
      const input = await createConversationInput({ id: 'm', senderId: 'a', text, contextLimits });
      const { messages } = JSON.parse(input);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].id, 'm');
      assert.match(messages[0].text, /\n\[truncated\]$/);
      const prefix = messages[0].text.split('\n[truncated]')[0];
      assert.ok(prefix.length > 0 && text.trimStart().startsWith(prefix.trimStart()));
      assert.ok(prefix.isWellFormed());
      assert.ok(countTokens(JSON.stringify(messages)) <= 1000 - conversationMetadataTokens);
      assert.ok(countTokens(input) <= 1000);
    }
  }
});

test('the current message can use the tool reserve but never exceed the hard input cap', async () => {
  const contextLimits = resolveContextLimits('high', { modelInputTokens: 9000, conversationTextTokens: 1500,
    conversationMetadataTokens: 250, messagerContextTokens: 500 });
  const tools = [{ type: 'function', name: 'calculate' }];
  const instructions = ' instruction'.repeat(8100);
  for (const text of ['Can you translate this specific Italian sentence into English?', ' word'.repeat(1100)]) {
    const message = { id: 'm', senderId: 'alice', text, contextLimits,
      memory: { notes: [], replies: [{ id: 'r', text: 'old', sentAt: new Date(0).toISOString() }] } };
    const input = await createConversationInput(message, undefined, { instructions, tools });
    const cost = modelInputTokens([{ role: 'user', content: input }], instructions, tools);
    assert.ok(cost > 9000 - 1125 && cost <= 9000);
    const current = JSON.parse(input).messages[0].text;
    if (text.length < 100) {
      assert.equal(current, text);
    } else {
      assert.match(current, /^( word)+\n\[truncated\]$/);
    }
  }
});

test('escaped snapshot text fits the complete request with and without memory', async () => {
  const instructions = ' test'.repeat(2200);
  const tools = [{ type: 'function', name: 'calculate' }];
  const row = 'a,"b","c","d"\n';
  const rowCost = countTokens(JSON.stringify(row.repeat(100))) / 100;
  for (const [mode, cap, size] of [['low', 16384, 1500], ['high', 27000, 3000]]) {
    const contextLimits = resolveContextLimits(mode, { modelInputTokens: cap });
    const text = row.repeat(Math.floor(size / rowCost));
    const messages = Array.from({ length: 4 }, (_, i) => ({ id: 'm' + i, senderId: 'user', text }));
    const additionalContext = ' context'.repeat(contextLimits.messagerContextTokens);
    for (const memory of [undefined, { notes: [], replies: [] },
      { notes: [], replies: [{ id: 'reply', text: 'hello', sentAt: new Date().toISOString() }] }]) {
      const input = await createConversationInput({ ...messages.at(-1), contextLimits, messages, additionalContext, memory },
        undefined, { instructions, tools });
      const cost = modelInputTokens([{ role: 'user', content: input }], instructions, tools);
      assert.ok(cost <= cap - Math.min(contextLimits.toolResultTokens + 256, Math.floor(cap / 8)), String(cost));
      const snapshot = JSON.parse(input);
      assert.match(snapshot.messages[0].text, /\[truncated\]$/);
      assert.equal(snapshot.messages.at(-1).text, text);
      assert.equal(messages[0].text, text);
    }
  }
});

test('large prompts use scaled sizes with unchanged message and image counts', async () => {
  const text = ' background'.repeat(3200);
  const images = Array.from({ length: 7 }, (_, i) => ({ id: String(i), load: async () => 'data:image/png;base64,aaaa' }));
  const messages = Array.from({ length: 40 }, (_, i) => ({ senderId: 'a', id: String(i), text: i === 39 ? text : 'hi',
    images: i === 39 ? images : undefined }));
  for (const mode of ['low', 'high', 'xhigh']) {
    const contextLimits = resolveContextLimits(mode);
    const input = await createConversationInput({ ...messages.at(-1), messages, contextLimits, additionalContext: text });
    const content = input[0].content;
    const prompt = JSON.parse(content[0].text);
    assert.equal(prompt.messages.length, MAX_MESSAGES_PER_SNAPSHOT);
    assert.equal(content.filter(part => part.type === 'input_image').length, MAX_IMAGES_PER_SNAPSHOT);
    assert.equal(prompt.messages.at(-1).text.includes('[truncated]'), mode === 'low');
    assert.equal(prompt.additionalContext.includes('[truncated]'), mode === 'low');
    assert.equal(prompt.contextLimits, undefined);
  }
  const large = ' test'.repeat(65000);
  assert.doesNotThrow(() => assertInputBudget(large, '', [], LOW_CONTEXT.modelInputTokens));
  const restricted = resolveContextLimits('xhigh', { modelInputTokens: 64000 });
  assert.throws(() => assertInputBudget(large, '', [], restricted.modelInputTokens), /64000/);
  assert.doesNotThrow(() => assertInputBudget(large, '', [], resolveContextLimits().modelInputTokens));
});

for (const mode of ['high', 'xhigh']) {
  test(`${mode} migrates only unexpired low-mode text, including idle conversations`, async t => {
    const dir = await fixture(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const low = new ConversationMemoryStore(dir, LOW_CONTEXT);
    await low.start();
    for (const id of ['expired', 'live']) {
      await low.update('key', { notes: [{ kind: 'fact', text: id, sourceIds: [id] }], forget: [] },
        [{ id, timestamp: new Date(now).toISOString() }]);
      await low.recordReply('key', { text: id });
      now += MEMORY_RETENTION_MS / 2;
    }
    await low.close();
    const upgraded = new ConversationMemoryStore(dir, resolveContextLimits(mode));
    await upgraded.start();
    await upgraded.close();
    now += MEMORY_RETENTION_MS * 2;
    const restarted = new ConversationMemoryStore(dir, resolveContextLimits(mode));
    await restarted.start();
    t.after(() => restarted.close());
    const memory = await restarted.load('key');
    for (const entries of [memory.notes, memory.replies]) {
      assert.deepEqual(entries.map(entry => entry.text), ['live']);
      assert.equal(entries[0].expiresAt, undefined);
    }
  });

  test(`${mode} keeps text across restart and age while media still expires`, async t => {
    const dir = await fixture(t);
    const now = Date.now();
    const source = { id: 'm', senderId: 'a', timestamp: new Date(now - 1000).toISOString(), text: 'tea' };
    const server = new ChatServer({ chats: [], tokenUsageMode: mode }, dir);
    await server.memory.start();
    await server.images.start();
    await server.videos.start();
    const access = server.images.forConversation('key');
    await access.save(source, { id: 'img' }, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=');
    assert.ok(await access.get('img'));
    const videos = server.videos.forConversation('key');
    await videos.remember({ ...source, video: { id: 'vid' } });
    assert.ok(await videos.get('vid'));
    await server.memory.update('key', { notes: [{ kind: 'fact', text: 'Likes tea.', sourceIds: ['m'] }], forget: [] }, [source]);
    await server.memory.recordReply('key', { text: 'Confirmed.' });
    await server.close();
    t.mock.method(Date, 'now', () => now + MEMORY_RETENTION_MS * 20);
    const restarted = new ChatServer({ chats: [], tokenUsageMode: mode }, dir);
    await restarted.memory.start();
    await restarted.images.start();
    await restarted.videos.start();
    t.after(() => restarted.close());
    const saved = await restarted.memory.load('key');
    assert.equal(saved.notes[0].text, 'Likes tea.');
    assert.equal(saved.notes[0].expiresAt, undefined);
    assert.equal(saved.replies[0].text, 'Confirmed.');
    assert.equal(saved.replies[0].expiresAt, undefined);
    assert.equal(await restarted.images.forConversation('key').get('img'), undefined);
    assert.equal(await restarted.videos.forConversation('key').get('vid'), undefined);
    assert.equal((await fs.readdir(path.join(dir, 'conversations'))).filter(f => /^[a-f0-9]{64}\.json$/.test(f)).length, 1);
    const low = new ConversationMemoryStore(dir, LOW_CONTEXT);
    await low.start();
    assert.deepEqual(await low.load('key'), { notes: [], replies: [] });
    await low.close();
  });
}

test('compaction starts at exactly 95%, keeps recent replies, and retries failed summaries without data loss', async t => {
  const dir = await fixture(t);
  const store = new ConversationMemoryStore(dir, resolveContextLimits());
  await store.start();
  t.after(() => store.close());
  const timestamp = new Date(Date.now() - MEMORY_RETENTION_MS * 10).toISOString();
  const note = { kind: 'fact', text: 'Older facts. '.repeat(60), sourceIds: ['m'] };
  await store.update('k', { notes: [note], forget: [] }, [{ id: 'm', timestamp }]);
  await store.recordReply('k', { text: 'Newest reply' });
  const before = await store.load('k');
  const used = memoryTokens(before);
  const limit = Math.floor(used / 0.95);
  assert.equal(Math.ceil(limit * 0.95), used);
  let calls = 0;
  const compact = async (older, budget) => {
    calls++;
    assert.equal(older.notes[0].text, note.text.trim());
    assert.equal(older.replies.length, 0);
    assert.ok(budget > 0);
    return 'Older facts.';
  };
  assert.deepEqual(await store.load('k', limit + 1, compact), before);
  assert.equal(calls, 0);
  t.mock.method(console, 'warn', () => {});
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await store.load('k', limit - 20, async () => { throw new Error('provider unavailable'); });
  assert.deepEqual(await store.load('k'), before);
  assert.deepEqual(await store.load('k', limit, compact), before);
  assert.equal(calls, 0);
  now += MEMORY_COMPACTION_RETRY_MS;
  const after = await store.load('k', limit, compact);
  assert.equal(calls, 1);
  assert.equal(after.notes[0].kind, 'summary');
  assert.equal(after.notes[0].sourceTimestamp, timestamp);
  assert.deepEqual(after.replies, before.replies);
  assert.ok(memoryTokens(after) < limit * 0.95);
  assert.deepEqual(await store.load('k', limit, compact), after);
  assert.equal(calls, 1);
});

test('an oversized summary preserves all original entries and retries only on a later eligible turn', async t => {
  const dir = await fixture(t);
  const server = new ChatServer({ chats: [] }, dir);
  await server.memory.start();
  t.after(() => server.close());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const source = { id: 'm', senderId: 'a', timestamp: new Date(now).toISOString(), text: 'Hi' };
  const note = { kind: 'fact', text: 'Important history. '.repeat(180), sourceIds: ['m'] };
  for (const key of ['a', 'b']) {
    await server.memory.update(key, { notes: [note], forget: [] }, [source]);
  }
  const original = await server.memory.load('a');
  let attempts = 0;
  const chat = {
    name: 'fixture', filters: [], memoryTokenLimit: 400, messager: { reply() {} },
    compactMemory: async (_, budget) => {
      attempts++;
      return attempts === 1 ? ' detail'.repeat(budget + 1) : 'Important history.';
    },
    replier: { replyTo: async () => {
      // Even if the cooldown elapses while generating the reply, this turn has used its attempt.
      now += MEMORY_COMPACTION_RETRY_MS;
      return { reply: { text: 'Hi' }, memoryUpdates: { notes: [], forget: [] } };
    } }
  };
  const turn = key => server.handleMessage({ chat, memoryKey: key, selfRevision: 0 }, source, 0);
  assert.equal(await turn('a'), true);
  assert.equal(attempts, 1);
  const saved = await server.memory.load('a');
  assert.deepEqual(saved.notes, original.notes);
  assert.equal(saved.replies.length, 1);
  await turn('b');
  assert.equal(attempts, 2);
  await turn('a');
  assert.equal(attempts, 3);
  assert.equal((await server.memory.load('a')).notes[0].text, 'Important history.');
});

test('a server turn compacts an oversized update with the same reply model and no tools', async t => {
  const dir = await fixture(t);
  registerMessager('compact-fixture', () => ({ name: 'fixture', start() {}, reply() {} }));
  const server = new ChatServer({ chats: [{
    messager: { name: 'compact-fixture', replier: 'p/m', memoryTokenLimit: 400, localTools: ['calculate'] }, filters: []
  }] }, dir);
  await server.memory.start();
  t.after(() => server.close());
  const calls = [];
  const [chat] = server.buildChats({ get: () => ({
    generate: async (input, instructions, _signal, options) => {
      calls.push({ input: JSON.parse(input), instructions, options });
      if (calls.length > 1) return 'Alice likes tea.';
      return JSON.stringify({ reply: false, text: '', memoryUpdates: {
        notes: [{ kind: 'fact', text: 'Alice likes tea. '.repeat(150), sourceIds: ['m'] }], forget: []
      } });
    }
  }) });
  const source = { id: 'm', senderId: 'alice', text: 'tea', timestamp: new Date().toISOString() };
  await server.handleMessage({ chat, memoryKey: 'k', selfRevision: 0 }, source, 0);
  assert.equal(calls.length, 2);
  assert.match(calls[0].instructions, /no time expiry/);
  assert.match(calls[1].instructions, /Summarize older/);
  assert.deepEqual(calls[1].options, { localTools: [], apiTools: [] });
  assert.ok(countTokens(JSON.stringify(calls[1].input)) > 400);
  const memory = await server.memory.load('k', 400);
  assert.equal(memory.notes[0].text, 'Alice likes tea.');
  assert.equal(memory.notes[0].kind, 'summary');
});

test('voice transcripts keep the low message cap while ordinary text can use the larger mode budget', async () => {
  const { VoiceTranscriber } = require('../src/models/voice-transcriber');
  const text = ' word'.repeat(3500);
  const service = new VoiceTranscriber({ transcribe: async () => text }, 'fixture/stt');
  const [voice] = await service.transcribe([{ senderId: 'a', id: 'voice', text: '[Voice]',
    audio: { id: 'a', load: async () => ({ status: 'ready', audio: {} }) } }]);
  for (const mode of ['low', 'high', 'xhigh']) {
    const input = await createConversationInput({ ...voice, contextLimits: resolveContextLimits(mode),
      messages: [voice, { senderId: 'a', id: 'typed', text }] });
    const [spoken, typed] = JSON.parse(input).messages;
    assert.ok(countTokens(spoken.text) <= 2000);
    assert.match(spoken.text, /\[truncated\]$/);
    assert.equal(typed.text.includes('[truncated]'), mode === 'low');
  }
});

test('read_video returns a usable transcript cursor in every mode for long words', async () => {
  const { ReadVideoTool } = require('../src/tools/read-video');
  const { ToolRunner } = require('../src/tools/runner');
  const transcript = { status: 'ready', durationSeconds: 600, segments: [
    { startSeconds: 0, endSeconds: 600, timing: 'chunk', text: ' information'.repeat(6000) }
  ] };
  for (const mode of ['low', 'high', 'xhigh']) {
    const contextLimits = resolveContextLimits(mode);
    const message = { id: 'm', senderId: 'a', text: '', video: { id: 'v' }, contextLimits,
      videoTranscription: { cacheKey: 'key', transcribe: async () => transcript } };
    const runner = new ToolRunner([new ReadVideoTool(message)], contextLimits.maxToolOutputChars);
    const { output } = await runner.execute('read_video', JSON.stringify({ videoId: 'v', content: 'transcript' }));
    const response = JSON.parse(output);
    assert.ok(response.ok, response.error);
    assert.ok(response.result.transcript.nextCursor);
    assert.ok(countTokens(JSON.stringify(response.result.transcript)) <= 2000);
  }
});

test('long transcript pages preserve segment boundaries and cursor offsets at the low budget', () => {
  const { transcriptPage } = require('../src/models/video-transcript');
  const segments = Array.from({ length: 190 }, (_, i) => ({
    startSeconds: i, endSeconds: i + 1, timing: 'chunk', text: ' short transcript segment'.repeat(5)
  }));
  const transcript = { status: 'ready', segments };
  const budget = VIDEO_TRANSCRIPT_TOKENS;
  const first = transcriptPage(transcript, 'vid', 'key', undefined, undefined, budget);
  assert.ok(first.truncated);
  assert.ok(countTokens(JSON.stringify(first)) <= budget);
  const received = [...first.segments];
  let page = first;
  while (page.truncated) {
    const cursor = page.nextCursor;
    page = transcriptPage(transcript, 'vid', 'key', undefined, cursor, budget);
    assert.notEqual(page.nextCursor, cursor);
    assert.ok(countTokens(JSON.stringify(page)) <= budget);
    received.push(...page.segments);
  }
  assert.equal(received.map(s => s.text).join(''), segments.map(s => s.text).join(''));
});
