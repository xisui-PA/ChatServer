const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { loadConfig } = require('../src/config');
const { ChatServer, registerMessager, WechatMessagerAdapter } = require('../src/server');
const { FilterOutcome } = require('../src/filters/interface');
const { ModelReplier } = require('../src/repliers/model');
const { createMusic } = require('../src/models/music-client');
const { ModelRegistry } = require('../src/models/runtime');
const { runTestMusic } = require('../src/models/test-music');
const { GenerateMusicTool } = require('../src/tools/generate-music');
const { ToolRunner } = require('../src/tools/runner');
const { MAX_MEDIA_BYTES } = require('../src/limit');

// A silent, four-frame PCM file exercises the transport without live model calls.
const bytes = Buffer.alloc(52);
bytes.write('RIFF');
bytes.writeUInt32LE(44, 4);
bytes.write('WAVEfmt ', 8);
bytes.writeUInt32LE(16, 16);
bytes.writeUInt16LE(1, 20);
bytes.writeUInt16LE(1, 22);
bytes.writeUInt32LE(16000, 24);
bytes.writeUInt32LE(32000, 28);
bytes.writeUInt16LE(2, 32);
bytes.writeUInt16LE(16, 34);
bytes.write('data', 36);
bytes.writeUInt32LE(8, 40);
const audio = { filename: 'music.wav', mimeType: 'audio/wav', data: bytes };
const encoded = bytes.toString('base64');
const music = { type: 'model', model: 'sound/track' };
const request = { baseUrl: 'https://sound.fixture/v1/', apiKey: 'sound-key', model: 'track',
  prompt: 'Create original instrumental music' };
const response = () => new Response(bytes, { headers: { 'Content-Type': 'audio/wav' } });
const call = (call_id = 'music') => ({ type: 'function_call', name: 'music_generation', call_id,
  arguments: JSON.stringify({ prompt: request.prompt, lyrics: null, durationSeconds: 20, vocalLanguage: null }) });

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-music-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.method(require('../src/models/model-store'), 'loadModels', async () => ({ providers: [
    { provider: 'chat', baseUrl: 'https://chat.fixture/v1', models: [{ name: 'reply', id: 'reply' }] },
    { provider: 'sound', baseUrl: request.baseUrl, models: [{ name: 'alias', id: 'track' }] }
  ] }));
  t.mock.method(require('../src/models/credentials'), 'getModelApiKey', async provider => provider + '-key');
  return { dir, args: ['--provider', 'sound', '--name', 'alias', '--config_dir', dir] };
}

test('music configuration validates tool selection, edit bounds, conversion and seeds', async t => {
  const { dir } = await fixture(t);
  const load = async (music, localTools = [{ type: 'music_generation' }]) => {
    const messager = { name: 'wechat', replier: 'chat/reply', localTools };
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ chats: [{ messager, music }] }));
    return (await loadConfig(dir)).values.chats[0];
  };
  assert.equal((await load(music)).music.randomSeed, false);
  const configured = { ...music, randomSeed: true, maxEditRefs: 2, audioConversionCmd: 'convert {input} {output}' };
  assert.deepEqual((await load(configured)).music, configured);
  assert.equal((await load({ ...music, maxEditRefs: 0 })).music.maxEditRefs, 0);
  await assert.rejects(load(undefined), /music is required/);
  for (const value of [null, 'sound/track', {}, { ...music, model: 'bad' }, { ...music, type: 'other' },
    { ...music, maxEditRefs: -1 }, { ...music, maxEditRefs: 0.5 }, { ...music, randomSeed: 1 },
    { ...music, audioConversionCmd: 'convert {input}' }]) {
    await assert.rejects(load(value), /chats\[0\].music/);
  }
});

test('music client posts native mlx-serve JSON, accepts binary WAV and validates duration', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://sound.fixture/v1/audio/music-generations');
    assert.equal(options.headers.Authorization, 'Bearer sound-key');
    assert.equal(options.redirect, 'error');
    calls.push(JSON.parse(options.body));
    return response();
  });
  assert.deepEqual(await createMusic(request), audio);
  await createMusic({ ...request, lyrics: 'Vocal test', durationSeconds: 15, vocalLanguage: 'en', seed: 0 });
  assert.deepEqual(calls, [
    { model: 'track', prompt: request.prompt, duration_seconds: 60 },
    { model: 'track', prompt: request.prompt, lyrics: 'Vocal test', duration_seconds: 15, vocal_language: 'en', seed: 0 }
  ]);
  for (const durationSeconds of [0, 9, 61, 600, 12.5, '10']) {
    await assert.rejects(createMusic({ ...request, durationSeconds }), /duration/);
  }
  await assert.rejects(createMusic({ ...request, audioConversionCmd: 'bad' }), /audioConversionCmd/);
  assert.equal(calls.length, 2);
});

test('one minute of WAV audio is accepted, one extra frame is rejected', async t => {
  const wav = frames => {
    const data = Buffer.alloc(44 + frames * 2);
    bytes.copy(data, 0, 0, 44);
    data.writeUInt32LE(data.length - 8, 4);
    data.writeUInt32LE(frames * 2, 40);
    return new Response(data);
  };
  let frames = 60 * 16000;
  t.mock.method(globalThis, 'fetch', async () => wav(frames++));
  const recording = await createMusic({ ...request, durationSeconds: 60 });
  assert.equal(recording.data.byteLength, 44 + 60 * 32000);
  await assert.rejects(createMusic(request), /longer than 60 seconds/);
});

test('invalid, missing, oversized and unsuccessful responses fail without retries', async t => {
  const responses = [new Response('bad'), Response.json({ choices: [] }), new Response(null),
    new Response(new Uint8Array()), new Response('error', { status: 503 }),
    new Response('x', { headers: { 'Content-Length': String(MAX_MEDIA_BYTES + 1) } })];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (const pattern of [/WAV/, /WAV/, /missing/, /empty/, /503/, /exceeds/]) {
    await assert.rejects(createMusic(request), pattern);
  }
  await assert.rejects(createMusic({ ...request, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 6);
});

test('music requests respect the provider timeout and cancellation during generation', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const keepAlive = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(keepAlive));
  await assert.rejects(createMusic({ ...request, timeoutMs: 20 }), /timed out/);
  const controller = new AbortController();
  const pending = createMusic({ ...request, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 2);
});

test('a failed music submission cannot be retried and keeps diagnostics local', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const tool = new GenerateMusicTool({ async generateMusic() { throw new Error('private converter stderr'); } }, music);
  const runner = new ToolRunner([tool]);
  const result = await runner.execute('music_generation', call().arguments);
  assert.match(result.output, /generation failed/);
  assert.doesNotMatch(result.output, /private/);
  await assert.rejects(tool.execute({ prompt: 'again' }), /already/);
  assert.equal(warn.mock.callCount(), 1);
});

test('music tool rejects unsupported references, validates controls and separates WAV bytes from JSON', async t => {
  const calls = [];
  const model = { generateMusic: async input => { calls.push(input); return audio; } };
  let seed = 41;
  t.mock.method(require('node:crypto'), 'randomInt', () => ++seed);
  const tool = new GenerateMusicTool(model, { ...music, maxEditRefs: 2, randomSeed: true });
  const bound = tool.forReply();
  assert.equal(bound.definition.parameters.properties.audioIds, undefined);
  assert.equal(bound.definition.parameters.properties.durationSeconds.maximum, 60);
  await assert.rejects(bound.execute({ prompt: 'test', durationSeconds: 61 }), /duration/);
  await assert.rejects(bound.execute({ prompt: 'edit', audioIds: ['last-music'] }), /Unknown/);
  await assert.rejects(bound.execute({ prompt: 'test', durationSeconds: 8 }), /duration/);
  assert.equal(calls.length, 0);
  const result = await new ToolRunner([bound]).execute('music_generation', call().arguments);
  assert.equal(result.generatedMusic, audio);
  assert.equal(calls[0].durationSeconds, 20);
  assert.equal(calls[0].lyrics, undefined);
  assert.equal(JSON.parse(result.output).ok, true);
  assert.ok(!result.output.includes('data'));
  await assert.rejects(bound.execute({ prompt: 'again' }), /already/);
  await tool.forReply().execute({ prompt: 'new', lyrics: 'Vocal test', vocalLanguage: 'en' });
  assert.equal(calls[1].durationSeconds, 60);
  assert.equal(calls[1].vocalLanguage, 'en');
  assert.equal(calls[1].lyrics, 'Vocal test');
  assert.deepEqual(calls.map(item => item.seed), [42, 43]);
  await new GenerateMusicTool(model, music).execute({ prompt: 'new' });
  assert.equal(calls.at(-1).seed, undefined);
});

test('replier requires explicit audio requests and chooses speech, music and a fitting duration', async () => {
  const musicTool = new GenerateMusicTool({}, music);
  for (const [voice, tools] of [[true, [musicTool]], [false, [musicTool]], [true, []]]) {
    const replier = new ModelReplier({ generate: async (_, instructions) => {
      assert.match(instructions, /Send audio only when the message being answered explicitly requests it/);
      assert.match(instructions, /Spoken answers.*call for TTS.*Songs.*call for music generation/);
      assert.match(instructions, /Never substitute one format for the other/);
      if (tools.length) {
        assert.match(instructions, /Choose durationSeconds.*60 seconds is the maximum.*Never pad or repeat/);
      } else {
        assert.match(instructions, /Music generation is unavailable/);
      }
      if (!voice) assert.match(instructions, /Voice replies are unavailable/);
      return JSON.stringify({ reply: false, text: '', memoryUpdates: { notes: [], forget: [] } });
    } }, tools, undefined, undefined, voice);
    await replier.replyTo({ senderId: 'user', text: 'Write lyrics for a short jingle.' }, FilterOutcome.Optional);
  }
});

test('music tool accepts corrections to vocal settings before submitting a track', async () => {
  const calls = [];
  const tool = new GenerateMusicTool({ async generateMusic(input) { calls.push(input); return audio; } }, music);
  const args = { prompt: 'Soft singing', lyrics: '试音' };
  for (const vocalLanguage of [null, undefined, 'English', 'und', '???']) {
    await assert.rejects(tool.execute({ ...args, vocalLanguage }), /vocalLanguage/);
  }
  await assert.rejects(tool.execute({ prompt: 'Instrumental', vocalLanguage: 'zh' }), /lyrics/);
  assert.equal(calls.length, 0);
  await tool.execute({ ...args, vocalLanguage: 'zh-Hans-CN' });
  assert.equal(calls[0].vocalLanguage, 'zh');
  assert.equal(calls[0].lyrics, args.lyrics);
});

test('singing instructions guide persona and language while mlx-serve gets only the performance details', async t => {
  const { dir } = await fixture(t);
  const models = await ModelRegistry.load(dir, ['chat/reply', music.model]);
  const persona = 'You are Fern, a warm, soft-spoken friend.';
  const tool = new GenerateMusicTool(models.getMusicModel(music.model), music);
  const replier = new ModelReplier(models.get('chat/reply'), [tool], persona);
  const prompt = 'Warm, soft vocals with acoustic guitar';
  const submitted = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith('/audio/music-generations')) {
      submitted.push(body);
      return response();
    }
    if (!body.tools?.some(tool => tool.name === 'music_generation')) {
      return Response.json({ output: [] });
    }
    assert.ok(body.instructions.includes(persona));
    assert.match(body.instructions, /Use the persona to guide musical mood.*vocal delivery/);
    assert.match(body.instructions, /Honor an explicitly requested language first.*preserve supplied lyrics.*language of the request being answered/);
    const english = JSON.stringify(body.input).includes('用英语');
    const args = { prompt, lyrics: english ? 'Sound check' : '试音', vocalLanguage: english ? 'en-US' : 'zh', durationSeconds: 12 };
    return Response.json({ output: [{ ...call(), arguments: JSON.stringify(args) }] });
  });
  for (const text of ['唱一小段', '用英语唱一小段']) {
    const result = await replier.replyTo({ senderId: 'user', text }, FilterOutcome.Optional);
    assert.deepEqual(result.reply.music, audio);
  }
  assert.deepEqual(submitted, [
    { model: 'track', prompt, lyrics: '试音', vocal_language: 'zh', duration_seconds: 12 },
    { model: 'track', prompt, lyrics: 'Sound check', vocal_language: 'en', duration_seconds: 12 }
  ]);
});

test('Responses retries preserve music and source links without duplicate submissions or byte leakage', async t => {
  const { dir } = await fixture(t);
  t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {});
  const sent = [];
  const warn = t.mock.method(console, 'warn', () => {});
  registerMessager('music-test', () => ({ name: 'music-test', start() {}, reply: async (_, reply) => sent.push(reply) }));
  const server = new ChatServer({ chats: [{ messager: { name: 'music-test', replier: 'chat/reply', apiTools: ['web_search'] }, music: { ...music, maxEditRefs: 2 },
    filters: [{ type: 'model', model: 'chat/reply' }] }] }, dir);
  t.after(() => server.close());
  await server.start();
  assert.equal(warn.mock.callCount(), 0, 'positive music.maxEditRefs should be accepted without warnings');
  server.startProcessing = () => {};
  const [chat] = server.started;
  let chats = 0;
  const generations = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === 'https://sound.fixture/v1/audio/music-generations') {
      generations.push(body);
      return response();
    }
    assert.equal(url, 'https://chat.fixture/v1/responses');
    assert.ok(!options.body.includes(encoded));
    chats++;
    if (chats === 1) {
      assert.match(body.instructions, /music generation is supported/i);
      return Response.json({ output: [], output_text: 'allowed' });
    }
    if (chats === 2) {
      assert.ok(body.tools.some(tool => tool.name === 'music_generation'));
      assert.doesNotMatch(options.body, /voice:1/);
      return Response.json({ output: [
        { type: 'web_search_call', id: 'search' },
        { type: 'message', content: [{ type: 'output_text', text: 'Source', annotations: [
          { type: 'url_citation', url: 'https://example.org/first' }
        ] }] },
        call(), call('duplicate')
      ] });
    }
    assert.ok(!body.tools?.some(tool => tool.name === 'music_generation'));
    if (chats === 3) return new Response('retry', { status: 503 });
    assert.match(body.instructions, /Music already generated/);
    return Response.json({ output: [{ type: 'message', content: [{
      type: 'output_text', text: JSON.stringify({ reply: true, text: '', voice: true, memoryUpdates: { notes: [] } }),
      annotations: [
        { type: 'url_citation', url: 'https://example.org/second' },
        { type: 'url_citation', url: 'https://example.org/second' }
      ]
    }] }] });
  });
  const fields = { channel: 'room', senderId: 'friend' };
  await server.receiveMessage(chat, { ...fields, text: '[Voice]', audio: { id: 'voice:1', load: async () => ({ status: 'ready', audio }) } });
  assert.equal(server.pending.size, 0, 'music generation must not enable voice inputs');
  await server.receiveMessage(chat, { ...fields, text: 'Generate an original instrumental' });
  const [conversation] = server.pending.values();
  server.replySlotReady = true;
  await server.processConversations();
  assert.equal(server.processingFailures, 0);
  assert.equal(chats, 4);
  assert.equal(generations.length, 1);
  assert.deepEqual(generations[0], { model: 'track', prompt: request.prompt, duration_seconds: 20 });
  assert.deepEqual(sent, [{ channel: 'room', text: 'https://example.org/first https://example.org/second', music: audio }]);
  const memory = await server.memory.snapshot(conversation.memoryKey);
  assert.equal(memory.replies[0].text, '[Generated music]');
  assert.ok(!JSON.stringify(memory).includes(encoded));
});

test('explicit localTools can disable music and avoid loading the unused provider', async t => {
  const { dir } = await fixture(t);
  registerMessager('no-music', () => ({ name: 'no-music', start() {} }));
  const server = new ChatServer({ chats: [{ messager: { name: 'no-music', replier: 'chat/reply', localTools: [] },
    music: { ...music, model: 'missing/model' }, filters: [] }] }, dir);
  t.after(() => server.close());
  await server.start();
  assert.ok(!server.started[0].replier.localTools.some(tool => tool.definition.name === 'music_generation'));
});

test('WeChat delivers music as one voice attachment without requiring TTS', async t => {
  const adapter = new WechatMessagerAdapter('token');
  adapter.handler = () => {};
  adapter.adoptAccount({ id: 'profile', ownUsername: 'login' });
  const send = t.mock.method(adapter, 'sendMedia', async () => {});
  await adapter.reply({ channel: 'room', senderId: 'user', metadata: adapter.getTaskMetadata() }, { text: '', music: audio });
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(send.mock.calls[0].arguments.slice(3, 6), ['room', 'voice', audio]);
});

test('WeChat follows music with source links while TTS and uncited music remain audio only', async t => {
  const adapter = new WechatMessagerAdapter('token');
  adapter.handler = () => {};
  adapter.adoptAccount({ id: 'profile', ownUsername: 'login' });
  const message = { channel: 'room', senderId: 'user', metadata: adapter.getTaskMetadata() };
  const events = [];
  t.mock.method(adapter, 'sendMedia', async (_, account, path, room, kind) => events.push([room, kind]));
  t.mock.method(adapter, 'sendText', async (_, account, path, room, text) => events.push([room, text]));
  const links = 'https://example.org/first https://example.org/second';
  await adapter.reply(message, { text: links, music: audio });
  assert.deepEqual(events, [['room', 'voice'], ['room', links]]);
  events.length = 0;
  await adapter.reply(message, { text: 'Spoken answer ' + links, voice: true, audio });
  await adapter.reply(message, { text: '', music: audio });
  assert.deepEqual(events, [['room', 'voice'], ['room', 'voice']]);
});

test('failed citation delivery cannot replay a confirmed music request on the next turn', async t => {
  const { dir } = await fixture(t);
  const server = new ChatServer({ chats: [] }, dir);
  await server.memory.start();
  t.after(() => server.memory.close());
  server.startProcessing = () => {};
  const adapter = new WechatMessagerAdapter('token');
  adapter.handler = () => {};
  adapter.adoptAccount({ id: 'profile', ownUsername: 'login' });
  const media = t.mock.method(adapter, 'sendMedia', async () => {});
  const links = t.mock.method(adapter, 'sendText', async () => { throw new Error('citation failed'); });
  const warn = t.mock.method(console, 'warn', () => {});
  const snapshots = [];
  const chat = { name: 'music', messager: adapter, filters: [], replier: { replyTo: async message => {
    const texts = message.messages.map(source => source.text);
    snapshots.push(texts);
    const reply = texts.includes('Generate music') ? { text: 'https://example.org/source', music: audio } : undefined;
    return { reply, memoryUpdates: { notes: [], forget: [] } };
  } } };
  const fields = { channel: 'room', senderId: 'friend', metadata: adapter.getTaskMetadata() };
  for (const text of ['Generate music', 'What day is it?']) {
    await server.receiveMessage(chat, { ...fields, text });
    const [conversation] = server.pending.values();
    server.replySlotReady = true;
    await server.processConversations();
    const memory = await server.memory.snapshot(conversation.memoryKey);
    assert.deepEqual(memory.replies.map(reply => reply.text), ['[Generated music]']);
  }
  assert.deepEqual(snapshots, [['Generate music'], ['What day is it?']]);
  assert.equal(media.mock.callCount(), 1);
  assert.equal(links.mock.callCount(), 1);
  assert.ok(warn.mock.calls.some(call => /music citations/.test(call.arguments[0])));
});

test('failed music delivery still rejects the reply and skips the citations', async t => {
  const adapter = new WechatMessagerAdapter('token');
  adapter.handler = () => {};
  adapter.adoptAccount({ id: 'profile', ownUsername: 'login' });
  t.mock.method(adapter, 'sendMedia', async () => { throw new Error('music failed'); });
  const links = t.mock.method(adapter, 'sendText', async () => {});
  const message = { channel: 'room', senderId: 'user', metadata: adapter.getTaskMetadata() };
  await assert.rejects(adapter.reply(message, { text: 'https://example.org/source', music: audio }), /music failed/);
  assert.equal(links.mock.callCount(), 0);
});

test('tester resolves conversion by provider and model ID and lets CLI flags override chat settings', async t => {
  const { dir, args } = await fixture(t);
  const file = path.join(dir, 'track.wav');
  const script = path.join(dir, 'convert.cjs');
  await fs.writeFile(script, "const fs = require('fs'); const b = fs.readFileSync(process.argv[2]); b[44] = Number(process.argv[4]); fs.writeFileSync(process.argv[3], b);");
  const command = value => `"${process.execPath}" "${script}" {input} {output} ${value}`;
  const chat = (model, audioConversionCmd) => ({
    messager: { name: 'wechat', replier: 'chat/reply' },
    stt: { type: 'model', model, audioConversionCmd: command(3) },
    music: { type: 'model', model, audioConversionCmd }
  });
  const configure = (...chats) => fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ chats }));
  const run = async (...flags) => {
    await runTestMusic([...args, '--output', file, '--force', ...flags]);
    return (await fs.readFile(file))[44];
  };
  const fetch = t.mock.method(globalThis, 'fetch', async () => response());
  await configure(chat('other/track', command(2)), chat('sound/alias', command(2)));
  assert.equal(await run(), 0);
  await configure(chat('sound/track', command(1)), chat('sound/track', command(1)));
  assert.equal(await run(), 1);
  await configure(chat('sound/track', command(1)), chat('sound/track', undefined));
  await assert.rejects(run(), /different music.audioConversionCmd/);
  await assert.rejects(run('--no-audio-conversion', '--audio-conversion-cmd', command(2)), /either/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(await run('--audio-conversion-cmd', command(2)), 2);
  assert.equal(await run('--no-audio-conversion'), 0);
});

test('tester saves converted mlx-serve WAV, supports vocals and guards existing files', async t => {
  const { dir, args } = await fixture(t);
  const file = path.join(dir, 'track.wav');
  const script = path.join(dir, 'convert.cjs');
  await fs.writeFile(script, "const fs = require('fs'); const b = fs.readFileSync(process.argv[2]); b[44] = 1; fs.writeFileSync(process.argv[3], b);");
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => { calls.push(JSON.parse(options.body)); return response(); });
  await runTestMusic([...args, '--output', file, '--seed', '42', '--audio-conversion-cmd', '"'+process.execPath+'" "' + script + '" {input} {output}']);
  assert.equal((await fs.readFile(file))[44], 1);
  assert.equal(calls[0].seed, 42);
  assert.equal(calls[0].duration_seconds, 60);
  await assert.rejects(runTestMusic([...args, '--output', file]), /already exists/);
  await assert.rejects(runTestMusic([...args, file]), /references/);
  await assert.rejects(runTestMusic([...args, '--duration-seconds', '8']), /duration/);
  await assert.rejects(runTestMusic([...args, '--duration-seconds', '61']), /duration/);
  await runTestMusic([...args, '--lyrics', 'Vocal test', '--duration-seconds', '30', '--vocal-language', 'en',
    '--output', path.join(dir, 'song.wav'), '--random-seed']);
  assert.equal(calls.length, 2);
  assert.ok(Number.isInteger(calls[1].seed));
  assert.equal(calls[1].lyrics, 'Vocal test');
  assert.equal(calls[1].duration_seconds, 30);
  assert.equal(calls[1].vocal_language, 'en');
});
