const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const limits = require('../src/limit');
const { resolveContextLimits } = require('../src/context-limits');
const { modelMemory } = require('../src/conversations/memory-format');
const { videoFrameTimestamps, extractVideoFrames, loadVideoFrames } = require('../src/models/video-frames');
const { createConversationInput } = require('../src/models/conversation-input');
const { PendingMediaError } = require('../src/models/pending-media');
const { ReadVideoTool } = require('../src/tools/read-video');
const { ReadImageTool } = require('../src/tools/read-image');
const { ModelReplier } = require('../src/repliers/model');
const { ModelFilter } = require('../src/filters/model');
const { ConversationImageStore } = require('../src/conversations/image-store');
const { ConversationVideoStore } = require('../src/conversations/video-store');
const { readConversationVideo } = require('../src/models/video-input');
const { countTokens } = require('../src/models/tokens');
const { ToolRunner } = require('../src/tools/runner');
const { ChatServer } = require('../src/server');
const { ModelRegistry } = require('../src/models/runtime');
const modelStore = require('../src/models/model-store');
const credentials = require('../src/models/credentials');
const { WechatMessagerAdapter } = require('../src/messagers/wechat');
const { modelInputTokens, assertInputBudget } = require('../src/models/input-budget');
const { registerMessager } = require('../src/messagers/registry');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=', 'base64');
const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
const videoFile = { data: Buffer.from('video fixture') };
const answer = JSON.stringify({ reply: true, text: 'A short clip.', memoryUpdates: { notes: [], forget: [] } });
const source = (load = async () => ({ status: 'ready', video: videoFile })) => ({
  id: 'message:video-1', senderId: 'alice', senderName: 'Alice', text: '[Video]',
  timestamp: new Date().toISOString(), video: { id: 'video:1', load }
});

/** Real child processes exercise pipes, exit handling, cancellation, and temp files without installed FFmpeg. */
function decoder(t, options = {}) {
  const original = childProcess.spawn;
  const runs = [];
  const info = options.info ?? { streams: [{ width: 720, height: 480, duration: options.duration ?? '120' }] };
  t.mock.method(childProcess, 'spawn', (executable, args, settings) => {
    assert.ok(['ffmpeg', 'ffprobe'].includes(executable));
    assert.equal(settings.shell, undefined);
    assert.equal(settings.windowsHide, true);
    runs.push({ executable, args, directory: settings.cwd });
    let script = executable === 'ffprobe'
      ? `process.stdout.write(${JSON.stringify(JSON.stringify(info))})`
      : `process.stdout.write(Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64'))`;
    if (options.mode === 'fail') script = 'process.stderr.write("decoder failure"); process.exit(7)';
    if (options.mode === 'hang') script = 'setInterval(() => {}, 1000)';
    if (executable === 'ffmpeg' && options.mode === 'oversized') script = `process.stdout.write(Buffer.alloc(${limits.MAX_IMAGE_BYTES + 1}))`;
    if (executable === 'ffmpeg' && options.mode === 'invalid') script = 'process.stdout.write("invalid image")';
    const process = original.call(childProcess, globalThis.process.execPath, ['-e', script], settings);
    options.onStart?.(executable);
    return process;
  });
  return runs;
}

async function cleaned(runs) {
  for (const directory of new Set(runs.map(run => run.directory))) {
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  }
}

async function cache(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-video-test-'));
  const store = new ConversationImageStore(directory);
  await store.start();
  t.after(async () => { await store.close(); await fs.rm(directory, { recursive: true, force: true }); });
  return store.forConversation('account/conversation');
}

test('sampling uses a positive integer rate, rounds partial minutes up, and samples short clips', () => {
  for (const rate of [0, -1, 1.5, Infinity, NaN]) {
    assert.throws(() => videoFrameTimestamps(60, rate), /positive integer/);
  }
  for (const duration of [0, -1, NaN, Infinity, limits.MAX_VIDEO_DURATION_SECONDS + 1]) {
    assert.throws(() => videoFrameTimestamps(duration), /duration/);
  }
  assert.deepEqual(videoFrameTimestamps(0.01, 4), [0]);
  assert.deepEqual(videoFrameTimestamps(14, 4), [0]);
  assert.deepEqual(videoFrameTimestamps(60, 4), [0, 15, 30, 45]);
  assert.equal(videoFrameTimestamps(61, 4).length, 5);
  assert.equal(videoFrameTimestamps(120, 4).length, 8);
});

test('video decoding preserves frame timing, bounds output, and cleans up temporary files', async t => {
  const runs = decoder(t, { duration: '61' });
  const frames = await extractVideoFrames(videoFile, 'video:clip');
  assert.equal(frames.durationSeconds, 61);
  assert.equal(frames.frames.length, 5);
  assert.equal(runs.length, 6);
  const frameRuns = runs.filter(run => run.executable === 'ffmpeg');
  for (const [index, run] of frameRuns.entries()) {
    assert.equal(Number(run.args[run.args.indexOf('-ss') + 1]), frames.frames[index].videoTimestampSeconds);
    assert.ok(run.args.includes('-an'));
    assert.equal(frames.frames[index].dataUrl, dataUrl);
    assert.equal(frames.frames[index].id, `video:clip:frame@${frames.frames[index].videoTimestampSeconds}`);
  }
  await cleaned(runs);
});

test('short videos still extract one frame', async t => {
  const runs = decoder(t, { duration: '0.01' });
  assert.equal((await extractVideoFrames(videoFile, 'video:short')).frames.length, 1);
  await cleaned(runs);
});

test('video size is validated before starting a decoder', async () => {
  await assert.rejects(extractVideoFrames({ data: Buffer.alloc(0) }, 'video:empty'), /nonempty/);
  await assert.rejects(extractVideoFrames({ data: Buffer.alloc(limits.MAX_MEDIA_BYTES + 1) }, 'video:large'), /25 MiB/);
});

for (const [mode, pattern] of [['fail', /exit 7.*decoder failure/], ['oversized', /size limit/], ['invalid', /valid image/]]) {
  test(`video extraction rejects ${mode} output and cleans up`, async t => {
    const runs = decoder(t, { mode });
    await assert.rejects(extractVideoFrames(videoFile, 'video:bad'), pattern);
    await cleaned(runs);
  });
}

test('unsupported durations, missing video, and oversized decoded dimensions fail before extraction', async t => {
  for (const info of [
    { streams: [] }, { streams: [{ width: 100000, height: 100000, duration: '1' }] },
    { streams: [{ width: 720, height: 480, duration: 'NaN' }] }
  ]) {
    const runs = decoder(t, { info });
    await assert.rejects(extractVideoFrames(videoFile, 'video:invalid'), /stream|pixel|duration/);
    assert.equal(runs.length, 1);
    await cleaned(runs);
    t.mock.restoreAll();
  }
});

test('cancellation terminates an active decoder and removes its input directory', async t => {
  const controller = new AbortController();
  const runs = decoder(t, { mode: 'hang', onStart: () => setTimeout(() => controller.abort(new Error('cancel video')), 30) });
  await assert.rejects(extractVideoFrames(videoFile, 'video:cancelled', controller.signal), /cancel video/);
  await cleaned(runs);
});

test('video preprocessing has one shared deadline', async t => {
  const previous = limits.VIDEO_PROCESSING_TIMEOUT_MS;
  limits.VIDEO_PROCESSING_TIMEOUT_MS = 50;
  t.after(() => { limits.VIDEO_PROCESSING_TIMEOUT_MS = previous; });
  const runs = decoder(t, { mode: 'hang' });
  await assert.rejects(extractVideoFrames(videoFile, 'video:timeout'), /timeout/i);
  await cleaned(runs);
});

test('attachment mode sends more than four frames for longer videos, independently of the image limit', async t => {
  const runs = decoder(t);
  let downloads = 0;
  const message = { ...source(async () => { downloads++; return { status: 'ready', video: videoFile }; }),
    imageAccess: await cache(t), images: [{ id: 'image:photo', load: async () => dataUrl }]
  };
  const input = await createConversationInput(message);
  assert.equal(input[0].content.filter(part => part.type === 'input_image').length, 9);
  const context = JSON.parse(input[0].content[0].text);
  assert.equal(context.messages[0].video.frames.length, 8);
  assert.equal(context.messages[0].video.durationSeconds, 120);
  const reference = JSON.parse(await createConversationInput(message, undefined, { attachImages: false }));
  assert.equal(reference.messages[0].video.status, 'not_loaded');
  await new ReadVideoTool(message).execute({ videoId: 'video:1' });
  assert.equal(downloads, 1, 'both modes and tools reuse one successful extraction');
  const restored = await message.imageAccess.get('video:1:frame@15');
  assert.equal(restored.videoId, 'video:1');
  assert.equal(restored.videoTimestampSeconds, 15);
  const lookup = await new ReadImageTool(message.imageAccess).execute({ imageId: restored.id });
  assert.equal(lookup.images[0].dataUrl, dataUrl);
  await cleaned(runs);
});

test('tool mode does not download or extract until the model requests a video', async t => {
  const runs = decoder(t, { duration: '1' });
  let downloads = 0;
  const message = { ...source(async () => { downloads++; return { status: 'ready', video: videoFile }; }), imageAccess: await cache(t) };
  const reference = await createConversationInput(message, undefined, { attachImages: false });
  assert.equal(typeof reference, 'string');
  assert.equal(JSON.parse(reference).messages[0].video.id, 'video:1');
  assert.equal(downloads, 0);
  assert.equal(runs.length, 0);
  const runner = new ToolRunner([new ReadVideoTool(message)]);
  const result = await runner.execute('read_video', '{"videoId":"video:1"}');
  assert.equal(downloads, 1);
  assert.equal(result.images.length, 1);
  assert.ok(!result.output.includes('base64'));
  assert.equal(JSON.parse(result.output).result.frames[0].videoTimestampSeconds, 0);
  const unavailable = await runner.execute('read_video', '{"videoId":"other-conversation"}');
  assert.equal(JSON.parse(unavailable.output).ok, false);
  assert.equal(downloads, 1);
  await cleaned(runs);
});

test('pending video sources retry within bounds and do not block tool-mode text input', async () => {
  let downloads = 0;
  const message = source(async () => { downloads++; return { status: 'pending' }; });
  const reference = await createConversationInput(message, undefined, { attachImages: false });
  assert.equal(typeof reference, 'string');
  assert.equal(downloads, 0);
  for (let attempt = 1; attempt < limits.MAX_MEDIA_ATTEMPTS; attempt++) {
    await assert.rejects(loadVideoFrames(message.video), PendingMediaError);
  }
  assert.equal(await loadVideoFrames(message.video), undefined);
  assert.equal(await loadVideoFrames(message.video), undefined);
  assert.equal(downloads, limits.MAX_MEDIA_ATTEMPTS);
});

test('terminal video failures are not retried', async () => {
  let downloads = 0;
  const message = source(async () => { downloads++; return { status: 'unavailable' }; });
  assert.equal(await loadVideoFrames(message.video), undefined);
  assert.equal(await loadVideoFrames(message.video), undefined);
  assert.equal(downloads, 1);
});

test('filter and replier capability checks select attachments or tools independently', async t => {
  const runs = decoder(t, { duration: '1' });
  const message = { ...source(), imageAccess: await cache(t) };
  const calls = [];
  const nativeModel = { supportsImageToolResults: true, generate: async (input, _instructions, _signal, options) => {
    calls.push(input);
    assert.equal(typeof input, 'string');
    assert.ok(options.localTools.some(tool => tool.definition.name === 'read_video'));
    return 'allowed';
  } };
  assert.equal(await new ModelFilter(nativeModel).shouldReply(message), 'allowed');
  assert.equal(runs.length, 0);
  const directModel = { generate: async input => { calls.push(input); return answer; } };
  await new ModelReplier(directModel, [new ReadVideoTool()]).replyTo(message, 'optional');
  assert.equal(calls[1][0].content.filter(part => part.type === 'input_image').length, 1);
  const nativeReply = { supportsImageToolResults: true, generate: async (input, _instructions, _signal, options) => {
    assert.equal(typeof input, 'string');
    assert.ok(options.localTools.some(tool => tool.definition.name === 'read_video'));
    return answer;
  } };
  await new ModelReplier(nativeReply, [new ReadVideoTool()]).replyTo(message, 'optional');
  assert.equal(runs.length, 2);
  await cleaned(runs);
});

test('video attachments remain available when the native model has no video lookup tool or cache access', async t => {
  const runs = decoder(t, { duration: '1' });
  const access = await cache(t);
  for (const imageAccess of [undefined, access]) {
    const model = { supportsImageToolResults: true, generate: async input => {
      assert.equal(input[0].content.filter(part => part.type === 'input_image').length, 1);
      return answer;
    } };
    await new ModelReplier(model, []).replyTo({ ...source(), imageAccess }, 'optional');
  }
  await cleaned(runs);
});

test('server normalization retains lazy video references without loading them', async () => {
  const server = new ChatServer({ chats: [] }, '/unused');
  server.startProcessing = () => {};
  const chat = { name: 'chat', messager: { name: 'fixture' } };
  const incoming = source(async () => assert.fail('receiving a video must stay lazy'));
  await server.receiveMessage(chat, incoming);
  const conversation = [...server.conversations.values()][0];
  assert.equal(conversation.messages[0].message.video, incoming.video);
});

function adapterFixture() {
  const adapter = new WechatMessagerAdapter('token');
  adapter.account = 'acct-1';
  adapter.selfUsername = 'bot';
  adapter.handler = () => {};
  return adapter;
}

const json = value => new Response(JSON.stringify(value));
const asset = (variant, overrides = {}) => ({ id: `asset-${variant}`, accountId: 'acct-1', messageId: 'm-1', kind: 'video',
  variant, actualVariant: variant, state: 'available', retryable: false, contentType: 'video/mp4', ...overrides });

test('WeChat delivers video as a lazy source and sanitizes its message body', async t => {
  const adapter = adapterFixture();
  adapter.displayName = async () => 'Alice';
  const received = [];
  adapter.handler = message => received.push(message);
  t.mock.method(globalThis, 'fetch', () => assert.fail('video delivery must not fetch media'));
  const native = { id: 'm-1', accountId: 'acct-1', threadId: 'alice', senderId: 'alice', type: 43,
    direction: 'incoming', body: '<video>untrusted transport metadata</video>', createdAt: new Date().toISOString() };
  assert.equal(adapter.eligible(native), true);
  await adapter.deliverMessage('alice', native);
  assert.equal(received[0].text, '[Video]');
  assert.equal(received[0].messages[0].video.id, 'video:m-1');
  assert.equal(received[0].messages[0].audio, undefined);
  assert.equal(typeof received[0].messages[0].video.load, 'function');
});

test('WeChat selects only verified playback media owned by the source account and message', async t => {
  const adapter = adapterFixture();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(String(url));
    if (url.endsWith('/messages/m-1/media')) {
      return json({ items: [asset('original'), asset('thumbnail'), asset('normal', { accountId: 'other' }),
        asset('normal', { messageId: 'other' }), asset('normal', { actualVariant: 'thumbnail' }), asset('normal') ] });
    }
    assert.ok(url.endsWith('/v1/accounts/acct-1/media/asset-normal/content'));
    return new Response(videoFile.data);
  });
  const result = await adapter.loadVideo('m-1', 'acct-1', 'bot');
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.video.data, videoFile.data);
  assert.equal(requests.length, 2);
  adapter.selfUsername = 'new-login';
  await assert.rejects(adapter.loadVideo('m-1', 'acct-1', 'bot'), /identity has changed|username has changed|account has changed/);
  assert.equal(requests.length, 2);
});

test('pending video transfer requests select the playback asset rather than cached thumbnails', async t => {
  const adapter = adapterFixture();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/messages/m-1/media')) {
      return json({ items: [asset('thumbnail'), asset('normal', { state: 'pending', retryable: true })] });
    }
    assert.ok(url.endsWith('/messages/m-1/media-transfers'));
    assert.deepEqual(JSON.parse(options.body), { messageId: 'm-1', assetId: 'asset-normal' });
    return json({ id: 'transfer-1' });
  });
  assert.deepEqual(await adapter.loadVideo('m-1', 'acct-1', 'bot'), { status: 'pending' });
});

test('WeChat video downloads enforce their byte limit without trusting Content-Length', async t => {
  const adapter = adapterFixture();
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/messages/m-1/media')) return json({ items: [asset('normal')] });
    let sent = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent++ < 26) controller.enqueue(new Uint8Array(1024 * 1024));
        else controller.close();
      }
    }));
  });
  const result = await adapter.loadVideo('m-1', 'acct-1', 'bot');
  assert.equal(result.status, 'unavailable');
  assert.match(result.reason, /size limit/);
});

test('WeChat rechecks video ownership after receiving the media body', async t => {
  const adapter = adapterFixture();
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/messages/m-1/media')) return json({ items: [asset('normal')] });
    adapter.selfUsername = 'new-login';
    return new Response(videoFile.data);
  });
  await assert.rejects(adapter.loadVideo('m-1', 'acct-1', 'bot'), /identity has changed|username has changed|account has changed/);
});

test('native tool round trips carry timestamped video frames inside function_call_output', async t => {
  const runs = decoder(t, { duration: '1' });
  const imageAccess = await cache(t);
  t.mock.method(modelStore, 'loadModels', async () => ({ version: 1, providers: [{
    provider: 'fixture', baseUrl: 'http://fixture.local/v1', timeoutMs: 1000,
    models: [{ id: 'model', supportsImageToolResults: true }]
  }] }));
  t.mock.method(credentials, 'getModelApiKey', async () => 'fixture-key');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    assert.equal(runs.length, requests.length === 1 ? 0 : 2);
    return new Response(JSON.stringify({ output: requests.length === 1
      ? [{ type: 'function_call', call_id: 'video-call', name: 'read_video', arguments: '{"videoId":"video:1"}' }]
      : [{ type: 'message', content: [{ type: 'output_text', text: answer }] }]
    }));
  });
  const contextLimits = resolveContextLimits('low', { conversationIdTokens: 9, senderNameTokens: 9 });
  const model = (await ModelRegistry.load('/unused', ['fixture/model'], contextLimits)).get('fixture/model');
  const message = { ...source(), imageAccess, contextLimits, senderId: 'alice_1234567890'.repeat(6), senderName: 'Alice '.repeat(30) };
  await new ModelReplier(model, [new ReadVideoTool()]).replyTo(message, 'optional');
  assert.ok(!JSON.stringify(requests[0].input).includes('data:image'));
  const output = requests[1].input.find(item => item.type === 'function_call_output');
  assert.equal(output.output.at(-1).image_url, dataUrl);
  const label = JSON.parse(output.output.at(-2).text);
  const header = JSON.parse(output.output[0].text).result;
  const original = JSON.parse(requests[0].input[0].content).messages[0];
  for (const field of ['senderId', 'senderName']) {
    assert.notEqual(original[field], message[field]);
    assert.equal(label[field], original[field]);
    assert.equal(header[field], original[field]);
  }
  assert.equal(label.videoId, 'video:1');
  assert.equal(label.videoTimestampSeconds, 0);
  assert.equal(requests[1].input.filter(item => item.role === 'user').length, 1);
  await cleaned(runs);
});

async function retainedCache(t, restore) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-retained-video-'));
  const stores = [];
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  async function restart() {
    await Promise.all(stores.map(store => store.close()));
    const images = new ConversationImageStore(directory);
    const videos = new ConversationVideoStore(directory);
    stores.push(images, videos);
    await images.start();
    await videos.start();
    return { directory, images, videos, imageAccess: images.forConversation('account/chat'),
      videoAccess: videos.forConversation('account/chat', restore), restart };
  }
  return restart();
}

const followup = access => ({ id: 'message:followup', text: 'What happens in the earlier video?', senderId: 'bob',
  timestamp: new Date().toISOString(), imageAccess: access.imageAccess, videoAccess: access.videoAccess });

test('read_video returns only the requested fractional timestamp, and null keeps default sampling', async t => {
  const runs = decoder(t, { duration: '61' });
  const access = await retainedCache(t);
  const message = { ...source(), ...followup(access), id: 'message:original', video: source().video };
  const tool = new ReadVideoTool(message);
  const single = await tool.execute({ videoId: 'video:1', timestampSeconds: 12.5 });
  assert.equal(single.images.length, 1);
  assert.equal(single.images[0].videoTimestampSeconds, 12.5);
  assert.equal(runs.length, 2, 'one probe and one frame, without default sampling first');
  assert.equal(Number(runs[1].args[runs[1].args.indexOf('-ss') + 1]), 12.5);
  const repeated = await tool.execute({ videoId: 'video:1', timestampSeconds: 12.5 });
  assert.equal(repeated.images[0].id, single.images[0].id);
  assert.equal(runs.length, 2);
  const sampled = await tool.execute({ videoId: 'video:1', timestampSeconds: null });
  assert.equal(sampled.images.length, 5);
  assert.deepEqual(sampled.images.map(image => image.videoTimestampSeconds), [0, 15, 30, 45, 60]);
  assert.equal(sampled.images[0].messageId, 'message:original');
  await cleaned(runs);
});

test('invalid timestamps fail without extraction, including values outside a known duration', async t => {
  const runs = decoder(t, { duration: '1' });
  const access = await retainedCache(t);
  const current = { ...source(), ...followup(access), video: source().video };
  const tool = new ReadVideoTool(current);
  for (const value of [-1, NaN, Infinity, '12', true, {}, limits.MAX_VIDEO_DURATION_SECONDS]) {
    await assert.rejects(tool.execute({ videoId: 'video:1', timestampSeconds: value }), /timestampSeconds/);
  }
  assert.equal(runs.length, 0);
  await assert.rejects(extractVideoFrames(videoFile, 'video:1', undefined, 1), /less than 1 seconds/);
  assert.equal(runs.length, 1, 'out-of-duration requests never invoke the frame decoder');
  await tool.execute({ videoId: 'video:1', timestampSeconds: 0 });
  const before = runs.length;
  const later = new ReadVideoTool(followup(access));
  await assert.rejects(later.execute({ videoId: 'video:1', timestampSeconds: 1 }), /less than 1 seconds/);
  assert.equal(runs.length, before, 'known durations reject invalid requests before even probing');
  await cleaned(runs);
});

test('older videos survive snapshot removal and restart, including extraction at a previously unseen timestamp', async t => {
  const runs = decoder(t);
  let downloads = 0;
  const access = await retainedCache(t);
  const original = { ...source(async () => { downloads++; return { status: 'ready', video: videoFile }; }),
    imageAccess: access.imageAccess, videoAccess: access.videoAccess };
  const sampled = await readConversationVideo(original, 'video:1');
  assert.equal(sampled.frames.length, 8);
  assert.equal(downloads, 1);
  const restarted = await access.restart();
  const older = followup(restarted);
  const input = JSON.parse(await createConversationInput(older, undefined, { attachImages: false }));
  assert.equal(input.cachedVideos[0].id, 'video:1');
  assert.equal(input.cachedVideos[0].source, undefined, 'transport identity never enters the model input');
  assert.equal(input.cachedVideos[0].durationSeconds, 120);
  const before = runs.length;
  const cached = await new ReadVideoTool(older).execute({ videoId: 'video:1' });
  assert.equal(cached.images.length, 8);
  assert.equal(runs.length, before, 'already cached default frames avoid decoding after restart');
  const single = await new ReadVideoTool(older).execute({ videoId: 'video:1', timestampSeconds: 12.5 });
  assert.equal(single.images.length, 1);
  assert.equal(single.images[0].videoTimestampSeconds, 12.5);
  assert.equal(runs.length, before + 2);
  assert.equal(downloads, 1, 'new timestamps use persisted playback rather than the lost source loader');
  const files = await fs.readdir(path.join(restarted.directory, 'conversations'));
  for (const name of files.filter(name => /^[a-f0-9]{64}\.images\.json$/.test(name))) {
    await fs.rm(path.join(restarted.directory, 'conversations', name));
  }
  const regenerated = await new ReadVideoTool(followup(restarted)).execute({ videoId: 'video:1' });
  assert.equal(regenerated.images.length, 8, 'evicted default frames can be regenerated from retained playback');
  assert.equal(downloads, 1);
  const remote = restarted.videos.forConversation('another-account/chat');
  assert.equal(await remote.get('video:1'), undefined);
  await cleaned(runs);
});

test('uninspected video references survive restart without downloading or extracting upfront', async t => {
  const runs = decoder(t, { duration: '1' });
  let downloads = 0;
  const transport = { type: 'wechat', accountId: 'account', username: 'bot', messageId: 'original' };
  const access = await retainedCache(t, reference => {
    assert.deepEqual(reference, transport);
    return { id: 'video:original', load: async () => { downloads++; return { status: 'ready', video: videoFile }; } };
  });
  const original = { ...source(async () => assert.fail('retaining metadata must not load the source')),
    video: { id: 'video:original', source: transport, load: async () => assert.fail('original loader must be gone') } };
  await access.videoAccess.remember(original);
  assert.equal(downloads, 0);
  assert.equal(runs.length, 0);
  assert.ok(!(await fs.readdir(path.join(access.directory, 'conversations'))).some(name => name.endsWith('.mp4')));
  const restarted = await access.restart();
  const result = await new ReadVideoTool(followup(restarted)).execute({ videoId: 'video:original' });
  assert.equal(result.images.length, 1);
  assert.equal(downloads, 1);
  assert.ok((await fs.readdir(path.join(access.directory, 'conversations'))).some(name => name.endsWith('.mp4')));
  await cleaned(runs);
});

test('video and frame retention expire from the original source time and cleanup removes only owned files', async t => {
  const runs = decoder(t, { duration: '1' });
  const access = await retainedCache(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const original = { ...source(), timestamp: new Date(now - 1000).toISOString(),
    imageAccess: access.imageAccess, videoAccess: access.videoAccess };
  await readConversationVideo(original, 'video:1', undefined, 0);
  const [reference] = await access.videoAccess.list();
  const expiry = new Date(now - 1000 + limits.MEMORY_RETENTION_MS).toISOString();
  assert.equal(reference.expiresAt, expiry);
  t.mock.method(Date, 'now', () => now + 1000);
  await access.videoAccess.remember({ ...original, timestamp: new Date(now + 1000).toISOString() });
  await new ReadVideoTool(followup(access)).execute({ videoId: 'video:1', timestampSeconds: 0.5 });
  assert.equal((await access.videoAccess.list())[0].expiresAt, expiry);
  const unrelated = path.join(access.directory, 'conversations', 'operator-notes.txt');
  await fs.writeFile(unrelated, 'keep me');
  t.mock.method(Date, 'now', () => now + limits.MEMORY_RETENTION_MS);
  assert.equal(await access.videoAccess.get('video:1'), undefined);
  assert.equal(await access.imageAccess.get('video:1:frame@0'), undefined);
  await assert.rejects(new ReadVideoTool(followup(access)).execute({ videoId: 'video:1' }), /unavailable/);
  await access.videos.cleanup();
  const remaining = await fs.readdir(path.join(access.directory, 'conversations'));
  assert.ok(!remaining.some(name => name.endsWith('.mp4') || name.endsWith('.videos.json')));
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'keep me');
  await cleaned(runs);
});

test('video references and playback obey count and byte eviction limits', async t => {
  const previousCount = limits.MAX_CACHED_VIDEOS_PER_CONVERSATION;
  const previousBytes = limits.MAX_VIDEO_CACHE_BYTES;
  limits.MAX_CACHED_VIDEOS_PER_CONVERSATION = 2;
  limits.MAX_VIDEO_CACHE_BYTES = videoFile.data.byteLength;
  t.after(() => { limits.MAX_CACHED_VIDEOS_PER_CONVERSATION = previousCount; limits.MAX_VIDEO_CACHE_BYTES = previousBytes; });
  const access = await retainedCache(t);
  for (let index = 1; index <= 3; index++) {
    const original = { ...source(), id: `message:${index}`, timestamp: new Date(Date.now() - 10000 + index).toISOString(),
      video: { id: `video:${index}`, load: async () => ({ status: 'ready', video: videoFile }) } };
    await access.videoAccess.remember(original);
    const retained = await access.videoAccess.get(original.video.id, original.video);
    assert.equal((await retained.video.load()).status, 'ready');
  }
  assert.deepEqual((await access.videoAccess.list()).map(video => video.id), ['video:3']);
  assert.equal((await fs.readdir(path.join(access.directory, 'conversations'))).filter(name => name.endsWith('.mp4')).length, 1);
  await access.videoAccess.remember({ ...source(), id: 'message:4', video: { id: 'video:4', load: async () => assert.fail('must stay lazy') } });
  await access.videoAccess.remember({ ...source(), id: 'message:5', video: { id: 'video:5', load: async () => assert.fail('must stay lazy') } });
  assert.equal((await access.videoAccess.list()).length, 2);
  assert.equal(await access.videoAccess.get('video:3'), undefined);
  assert.equal((await fs.readdir(path.join(access.directory, 'conversations'))).filter(name => name.endsWith('.mp4')).length, 0);
});

test('video IDs omitted from the bounded cachedVideos list still work through read_video', async t => {
  const runs = decoder(t, { duration: '1' });
  const access = await retainedCache(t, reference => ({ id: `video:${reference.messageId}`,
    load: async () => ({ status: 'ready', video: videoFile }) }));
  for (let index = 0; index < 20; index++) {
    await access.videoAccess.remember({ ...source(), id: `message:${index}`, senderName: `long label ${'word '.repeat(100)}`,
      video: { id: `video:${index}`, source: { type: 'wechat', accountId: 'account', username: 'bot', messageId: String(index) },
        load: async () => assert.fail('metadata registration must stay lazy') } });
  }
  const message = followup(access);
  const context = JSON.parse(await createConversationInput(message, undefined, { attachImages: false }));
  assert.ok(countTokens(JSON.stringify(context.cachedVideos)) <= limits.CACHED_VIDEO_REFERENCE_TOKENS);
  assert.ok(!context.cachedVideos.some(video => video.id === 'video:0'));
  const result = await new ReadVideoTool(message).execute({ videoId: 'video:0', timestampSeconds: 0 });
  assert.equal(result.images.length, 1);
  await cleaned(runs);
});

test('restored WeChat video references remain fenced to the original login', async t => {
  const adapter = adapterFixture();
  const access = await retainedCache(t, reference => adapter.restoreVideo(reference));
  const original = { ...source(), video: { id: 'video:m-1', source: { type: 'wechat', accountId: 'acct-1', username: 'bot', messageId: 'm-1' },
    load: async () => assert.fail('an old reference must restore through the current adapter') } };
  await access.videoAccess.remember(original);
  adapter.selfUsername = 'different-login';
  t.mock.method(globalThis, 'fetch', () => assert.fail('a different login must never fetch old media'));
  const stored = await access.videoAccess.get('video:m-1');
  await assert.rejects(stored.video.load(), /identity has changed|username has changed|account has changed/);
});

test('filters can inspect older videos even when the current snapshot contains no video', async t => {
  const access = await retainedCache(t);
  const message = followup(access);
  const model = { supportsImageToolResults: true, generate: async (input, _instructions, _signal, options) => {
    assert.equal(typeof input, 'string');
    assert.ok(options.localTools.some(tool => tool.definition.name === 'read_video'));
    return 'allowed';
  } };
  assert.equal(await new ModelFilter(model).shouldReply(message), 'allowed');
});

test('server retains unseen video references before clearing a successful snapshot', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-video-server-'));
  const server = new ChatServer({ chats: [] }, directory);
  t.after(async () => { await server.close(); await fs.rm(directory, { recursive: true, force: true }); });
  await server.start();
  server.startProcessing = () => {};
  server.replySlotReady = true;
  let retained;
  const chat = { name: 'fixture', memoryTokenLimit: 1000, imageLookupEnabled: true, filters: [],
    messager: { name: 'fixture' }, replier: { replyTo: async message => {
      retained = await message.videoAccess.list();
      return { memoryUpdates: { notes: [], forget: [] } };
    } } };
  await server.receiveMessage(chat, source(async () => assert.fail('silent turns must not inspect videos')));
  await server.processConversations();
  assert.equal(retained[0].id, 'video:1');
  assert.equal(server.conversations.size, 0);
  assert.ok((await fs.readdir(path.join(directory, 'conversations'))).some(name => name.endsWith('.videos.json')));
});

test('replier and model-filter settings select independent rates for initial attachments', async t => {
  const runs = decoder(t, { duration: '60' });
  registerMessager('video-rate-fixture', () => ({ name: 'fixture', start() {}, reply() {} }));
  const counts = [];
  const model = reply => ({ generate: async input => {
    counts.push(input[0].content.filter(part => part.type === 'input_image').length);
    return reply;
  } });
  const server = new ChatServer({ chats: [{ messager: { name: 'video-rate-fixture',
    replier: { model: 'fixture/reply', maxVideoFramesPerMinute: 3 } },
  filters: [{ type: 'model', model: 'fixture/filter', maxVideoFramesPerMinute: 1 }] }] }, '/unused');
  const references = [];
  const [chat] = server.buildChats({ get: reference => {
    references.push(reference);
    return model(reference === 'fixture/filter' ? 'allowed' : answer);
  } });
  let downloads = 0;
  const message = { ...source(async () => { downloads++; return { status: 'ready', video: videoFile }; }), imageAccess: await cache(t) };
  await chat.filters[0].shouldReply(message);
  await chat.replier.replyTo(message, 'optional');
  assert.deepEqual(counts, [1, 3]);
  assert.deepEqual(references, ['fixture/reply', 'fixture/filter']);
  assert.equal(downloads, 1);
  await cleaned(runs);
});

test('tool-capable filters and repliers bind their own video sampling rate', async t => {
  const runs = decoder(t, { duration: '60' });
  const counts = [];
  const generate = reply => ({ supportsImageToolResults: true, generate: async (input, _instructions, _signal, options) => {
    assert.equal(typeof input, 'string');
    const tool = options.localTools.find(tool => tool.definition.name === 'read_video');
    const result = await tool.execute({ videoId: 'video:1', content: 'frames' });
    counts.push(result.images.length);
    return reply;
  } });
  const message = { ...source(), imageAccess: await cache(t) };
  await new ModelFilter(generate('allowed'), undefined, undefined, undefined, undefined, 1).shouldReply(message);
  await new ModelReplier(generate(answer), [new ReadVideoTool()], undefined, undefined, undefined, undefined, undefined, 3).replyTo(message, 'optional');
  assert.deepEqual(counts, [1, 3]);
  await cleaned(runs);
});

test('large configured rates use a finite frame budget without allocating the full nominal sample list', () => {
  const sampled = videoFrameTimestamps(1800, Number.MAX_SAFE_INTEGER, 12);
  assert.equal(sampled.length, 12);
  assert.equal(sampled[0], 0);
  assert.ok(sampled.at(-1) > 1500 && sampled.at(-1) < 1800);
  assert.deepEqual(videoFrameTimestamps(1, 4, 1), [0]);
});

test('pending video attempts survive rebuilt snapshots and changing frame budgets, preserving accompanying text', async t => {
  const access = await retainedCache(t);
  let downloads = 0;
  const original = source(async () => { downloads++; return { status: 'pending' }; });
  for (let turn = 0; turn < limits.MAX_MEDIA_ATTEMPTS; turn++) {
    const message = { ...original, videoAccess: access.videoAccess, imageAccess: access.imageAccess,
      messages: [original, { id: 'question', text: 'Please answer this text question.', senderId: 'bob' }]
    };
    const run = createConversationInput(message, undefined, { maxVideoFramesPerMinute: turn + 1 });
    if (turn < limits.MAX_MEDIA_ATTEMPTS - 1) {
      await assert.rejects(run, PendingMediaError);
    } else {
      const input = await run;
      const text = typeof input === 'string' ? input : input[0].content[0].text;
      assert.equal(JSON.parse(text).messages[0].video.status, 'unavailable');
      assert.ok(text.includes('Please answer this text question.'));
    }
  }
  assert.equal(downloads, limits.MAX_MEDIA_ATTEMPTS);
});

const limitedContext = resolveContextLimits('low', { modelInputTokens: 64000 });

test('video frames use actual snapshot space and the same bounded sender labels as attached images', async t => {
  const runs = decoder(t, { duration: '15' });
  const contextLimits = resolveContextLimits('high', { modelInputTokens: 64000, conversationIdTokens: 9, senderNameTokens: 9 });
  const memory = { notes: Array.from({ length: 34 }, (_, i) => ({
    id: 'note:' + i, kind: 'fact', text: ' word'.repeat(1000), sourceTimestamp: new Date(i).toISOString()
  })), replies: [] };
  const message = { ...source(), senderId: 'alice_1234567890'.repeat(6), senderName: 'Alice '.repeat(30),
    images: [{ id: 'photo', load: async () => dataUrl }], contextLimits, memory };
  const tools = [{ type: 'function', name: 'calculate' }];
  const instructions = ' instruction'.repeat(2200);
  const input = await createConversationInput(message, undefined, { tools, instructions });
  assert.ok(modelInputTokens(input, instructions, tools) <= 56000);
  const parts = input[0].content;
  const prompt = JSON.parse(parts[0].text);
  assert.deepEqual(prompt.memory, modelMemory(memory));
  const [snapshot] = prompt.messages;
  assert.equal(snapshot.video.status, 'attached');
  assert.equal(snapshot.video.transcript.status, 'disabled');
  assert.equal(snapshot.video.frames.length, 1);
  const labels = parts.slice(1).filter(part => part.type === 'input_text').map(part => JSON.parse(part.text));
  assert.deepEqual(labels.map(label => label.imageId), ['photo', snapshot.video.frames[0].id]);
  for (const field of ['senderId', 'senderName']) {
    assert.ok(countTokens(snapshot[field]) <= 9);
    for (const label of labels) assert.equal(label[field], snapshot[field]);
  }
  const { videoFrameCost } = require('../src/models/video-budget');
  assert.equal(videoFrameCost(message, message.video.id, contextLimits), videoFrameCost(snapshot, message.video.id, contextLimits));
  await cleaned(runs);
});

test('long videos use fewer samples across the clip and fit the real initial model input budget', async t => {
  const runs = decoder(t, { duration: '600' });
  const instructions = 'Inspect the video carefully. '.repeat(200);
  const message = { ...source(), contextLimits: limitedContext, memory: { notes: [], replies: [] }, additionalContext: 'Background context. '.repeat(100) };
  const input = await createConversationInput(message, undefined, { instructions, maxVideoFramesPerMinute: 4 });
  const frames = input[0].content.filter(part => part.type === 'input_image');
  assert.ok(frames.length > 0 && frames.length < 40);
  assertInputBudget(input, instructions, [], limitedContext.modelInputTokens);
  const metadata = JSON.parse(input[0].content[0].text).messages[0].video;
  assert.equal(metadata.samplingTruncated, true);
  assert.equal(metadata.frames[0].videoTimestampSeconds, 0);
  assert.ok(metadata.frames.at(-1).videoTimestampSeconds > 480);
  assert.ok(runs.filter(run => run.executable === 'ffmpeg').length < 40, 'omitted frames are not decoded first');
  await cleaned(runs);
});

test('the model runtime supplies remaining tool image headroom so long video results are retained', async t => {
  const runs = decoder(t, { duration: '600' });
  t.mock.method(modelStore, 'loadModels', async () => ({ version: 1, providers: [{
    provider: 'fixture', baseUrl: 'http://fixture.local/v1', timeoutMs: 5000,
    models: [{ id: 'model', supportsImageToolResults: true }]
  }] }));
  t.mock.method(credentials, 'getModelApiKey', async () => 'fixture-key');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(modelInputTokens(body.input, body.instructions ?? '', body.tools ?? []) <= limitedContext.modelInputTokens);
    requests.push(body);
    return json({ output: requests.length === 1
      ? [{ type: 'function_call', call_id: 'video-budget', name: 'read_video', arguments: '{"videoId":"video:1","content":"frames"}' }]
      : [{ type: 'message', content: [{ type: 'output_text', text: 'Video inspected.' }] }]
    });
  });
  const model = (await ModelRegistry.load('/unused', ['fixture/model'], limitedContext)).get('fixture/model');
  const reply = await model.generate('Existing context. '.repeat(6000), 'Inspect the video.', undefined, { localTools: [new ReadVideoTool(source())] });
  assert.equal(reply, 'Video inspected.');
  const output = requests[1].input.find(item => item.type === 'function_call_output');
  const info = JSON.parse(output.output[0].text).result;
  assert.equal(info.frameStatus, 'ready');
  assert.equal(info.samplingTruncated, true);
  assert.ok(output.output.filter(part => part.type === 'input_image').length > 0);
  assert.ok(!JSON.stringify(requests[1].input).includes('Tool history exceeded'));
  await cleaned(runs);
});

test('zero image headroom returns explicit omission without downloading or extracting frames', async () => {
  const message = source(async () => assert.fail('no image budget means no video download'));
  const result = await new ReadVideoTool(message).execute({ videoId: 'video:1', content: 'frames' }, undefined, { imageTokenBudget: 0 });
  assert.equal(result.images.length, 0);
  assert.equal(result.data.frameStatus, 'omitted: model input budget');
  assert.equal(result.data.samplingTruncated, true);
});

test('visual sampling respects track offsets while explicit timestamps use the full clip duration', async t => {
  const runs = decoder(t, { info: { streams: [{ width: 720, height: 480, start_time: '60', duration: '5' }], format: { duration: '125' } } });
  const sampled = await extractVideoFrames(videoFile, 'video:offset');
  assert.equal(sampled.durationSeconds, 125);
  assert.deepEqual(sampled.frames.map(frame => frame.videoTimestampSeconds), [60]);
  assert.equal(sampled.visualStartSeconds, 60);
  assert.equal(sampled.visualEndSeconds, 65);
  const later = await extractVideoFrames(videoFile, 'video:offset', undefined, 70);
  assert.equal(later.frames.length, 0);
  assert.equal(runs.filter(run => run.executable === 'ffmpeg').length, 1);
  await cleaned(runs);
});

test('a timestamp follow-up fits after default video attachments even below the full tool text reserve', async t => {
  const runs = decoder(t, { duration: '600' });
  t.mock.method(modelStore, 'loadModels', async () => ({ version: 1, providers: [{
    provider: 'fixture', baseUrl: 'http://fixture.local/v1', timeoutMs: 10000, models: [{ id: 'model' }]
  }] }));
  t.mock.method(credentials, 'getModelApiKey', async () => 'fixture-key');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    assertInputBudget(body.input, body.instructions, body.tools, limitedContext.modelInputTokens);
    requests.push(body);
    if (requests.length > 1) return json({ output: [{ type: 'message', content: [{ type: 'output_text', text: answer }] }] });
    const call = { type: 'function_call', call_id: 'specific-frame', name: 'read_video',
      arguments: JSON.stringify({ videoId: 'video:1', content: 'frames', timestampSeconds: 599, cursor: null }) };
    // Retained provider reasoning leaves room for a frame, but less than the generic text reserve.
    const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: '' }] };
    let low = 0, high = 10000;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      reasoning.summary[0].text = 'Inspect. '.repeat(middle);
      if (modelInputTokens([...body.input, reasoning, call], body.instructions, body.tools) <= limitedContext.modelInputTokens - 3500) low = middle;
      else high = middle - 1;
    }
    reasoning.summary[0].text = 'Inspect. '.repeat(low);
    return json({ output: [reasoning, call] });
  });
  const model = (await ModelRegistry.load('/unused', ['fixture/model'], limitedContext)).get('fixture/model');
  await new ModelReplier(model, [new ReadVideoTool()]).replyTo({ ...source(), contextLimits: limitedContext, imageAccess: await cache(t) }, 'optional');
  assert.equal(requests.length, 2);
  assert.ok(requests[0].input[0].content.filter(part => part.type === 'input_image').length > 1);
  const output = requests[1].input.find(item => item.type === 'function_call_output');
  const result = JSON.parse(output.output).result;
  assert.equal(result.frameStatus, 'ready');
  assert.equal(result.frames[0].videoTimestampSeconds, 599);
  assert.ok(JSON.stringify(requests[1].input).includes('video:1:frame@599'));
  assert.ok(!JSON.stringify(requests[1].input).includes('Tool history exceeded'));
  await cleaned(runs);
});
