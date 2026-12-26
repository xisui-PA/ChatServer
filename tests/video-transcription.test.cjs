const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { createHash } = require('node:crypto');
const limits = require('../src/limit');
const { VideoTranscriber } = require('../src/models/video-transcriber');
const { extractVideoAudio } = require('../src/models/video-audio');
const { readVideoTranscript } = require('../src/models/video-transcript-input');
const { transcriptPage } = require('../src/models/video-transcript');
const { createTranscriptionResult, createTranscription } = require('../src/models/transcriptions-client');
const { ReadVideoTool } = require('../src/tools/read-video');
const { ToolRunner } = require('../src/tools/runner');
const { createConversationInput, withImageEditAccess } = require('../src/models/conversation-input');
const { ConversationImageStore } = require('../src/conversations/image-store');
const { ConversationVideoStore } = require('../src/conversations/video-store');
const { countTokens } = require('../src/models/tokens');
const { ChatServer } = require('../src/server');
const { ModelReplier } = require('../src/repliers/model');
const { ModelFilter } = require('../src/filters/model');
const { ModelRegistry } = require('../src/models/runtime');
const modelStore = require('../src/models/model-store');
const credentials = require('../src/models/credentials');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6z8AAAAASUVORK5CYII=', 'base64');
const video = { data: Buffer.from('playback fixture') };
const wav = Buffer.alloc(48);
wav.write('RIFF'); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24);
wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(4, 40);

function media(t, options = {}) {
  const spawn = cp.spawn;
  const runs = [];
  t.mock.method(cp, 'spawn', (executable, args, settings) => {
    assert.ok(['ffmpeg', 'ffprobe'].includes(executable));
    assert.equal(settings.shell, undefined);
    assert.equal(settings.windowsHide, true);
    const audio = args.includes('a:0') || args.includes('0:a:0');
    runs.push({ executable, args, directory: settings.cwd, audio });
    const duration = String(options.duration ?? 65);
    const info = { streams: options.noAudio && audio ? [] : [{ width: 720, height: 480,
      duration: audio ? (options.audioDuration === null ? undefined : String(options.audioDuration ?? duration)) : String(options.videoDuration ?? duration),
      start_time: audio ? undefined : options.videoStart }], format: { duration } };
    let audioData = wav;
    if (audio && executable === 'ffmpeg' && options.emptyAfter !== undefined && Number(args[args.indexOf('-ss') + 1]) >= options.emptyAfter) {
      audioData = Buffer.from(wav.subarray(0, 44));
      audioData.writeUInt32LE(0xffffffff, 4);
      audioData.writeUInt32LE(0xffffffff, 40);
    }
    let script = executable === 'ffprobe' ? `process.stdout.write(${JSON.stringify(JSON.stringify(info))})` :
      `process.stdout.write(Buffer.from(${JSON.stringify((audio ? audioData : png).toString('base64'))},'base64'))`;
    if (options.failFrames && !audio && executable === 'ffmpeg') script = 'process.exit(7)';
    if (options.hangAudio && audio && executable === 'ffmpeg') script = 'setInterval(()=>{},1000)';
    return spawn.call(cp, process.execPath, ['-e', script], settings);
  });
  return runs;
}

function incoming(service, extra = {}) {
  return { id: 'message:original', senderId: 'alice', senderName: 'Alice', timestamp: new Date().toISOString(), text: '[Video]',
    video: { id: 'video:original', load: async () => ({ status: 'ready', video }) }, videoTranscription: service, ...extra };
}

async function retained(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-video-stt-'));
  const stores = [];
  t.after(async () => { await Promise.all(stores.map(store => store.close())); await fs.rm(directory, { recursive: true, force: true }); });
  async function restart() {
    await Promise.all(stores.map(store => store.close()));
    const images = new ConversationImageStore(directory);
    const videos = new ConversationVideoStore(directory);
    stores.push(images, videos);
    await images.start(); await videos.start();
    return { directory, imageStore: images, videoStore: videos, imageAccess: images.forConversation('account/chat'),
      videoAccess: videos.forConversation('account/chat'), restart };
  }
  return restart();
}

async function cleaned(runs) {
  for (const directory of new Set(runs.map(run => run.directory))) {
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  }
}

test('one shared 25 MiB limit accepts audio above the previous 20 MiB cap and rejects oversized uploads', async t => {
  assert.equal(limits.MAX_MEDIA_BYTES, 25 * 1024 * 1024);
  let uploads = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    uploads++;
    assert.equal(options.body.get('file').size, limits.MAX_MEDIA_BYTES);
    return new Response(JSON.stringify({ text: 'accepted' }));
  });
  const request = { baseUrl: 'http://stt.local', model: 'speech', apiKey: 'key',
    audio: { data: Buffer.alloc(limits.MAX_MEDIA_BYTES), mimeType: 'audio/wav', filename: 'voice.wav' } };
  assert.equal(await createTranscription(request), 'accepted');
  await assert.rejects(createTranscription({ ...request, audio: { ...request.audio, data: Buffer.alloc(limits.MAX_MEDIA_BYTES + 1) } }), /25 MiB/);
  assert.equal(uploads, 1);
});

test('the compatible STT client preserves optional provider timing without changing plain-text voice callers', async t => {
  const request = { baseUrl: 'http://stt.local', model: 'speech', apiKey: 'key',
    audio: { data: wav, mimeType: 'audio/wav', filename: 'voice.wav' } };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ text: 'hello', segments: [{ start: 1, end: 2, text: 'hello' }] })));
  assert.deepEqual(await createTranscriptionResult(request), { text: 'hello', segments: [{ start: 1, end: 2, text: 'hello' }] });
  assert.equal(await createTranscription(request), 'hello');
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ text: 'hello', segments: [{ start: 2, end: 1, text: 'hello' }] })));
  await assert.rejects(createTranscriptionResult(request), /invalid timing/);
});

test('video STT extracts sequential bounded audio chunks and labels text-only timing honestly', async t => {
  const runs = media(t, { duration: 125 });
  let active = 0;
  let calls = 0;
  const service = new VideoTranscriber({ transcribe: async audio => {
    assert.equal(active++, 0);
    assert.equal(audio.mimeType, 'audio/wav');
    assert.ok(audio.data.byteLength <= limits.MAX_MEDIA_BYTES);
    await Promise.resolve(); active--;
    return `speech ${++calls}`;
  } }, 'speech/model');
  const result = await service.transcribe(incoming().video);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.segments.map(segment => [segment.startSeconds, segment.endSeconds, segment.timing]),
    [[0, 60, 'chunk'], [60, 120, 'chunk'], [120, 125, 'chunk']]);
  assert.equal(calls, 3);
  assert.ok(runs.every(run => run.audio));
  assert.deepEqual(runs.filter(run => run.executable === 'ffmpeg').map(run => Number(run.args[run.args.indexOf('-t') + 1])), [60, 60, 5]);
  await cleaned(runs);
});

test('provider timing is offset into the video timeline and invalid timing becomes an explicit failure', async t => {
  const runs = media(t, { duration: 65 });
  const service = new VideoTranscriber({ transcribe: async () => assert.fail('detailed results should be used'),
    transcribeDetailed: async () => ({ text: 'hello', segments: [{ start: 1, end: 2, text: 'hello' }] }) }, 'speech/model');
  const result = await service.transcribe(incoming().video);
  assert.deepEqual(result.segments.map(segment => [segment.startSeconds, segment.endSeconds, segment.timing]), [[1, 2, 'segment'], [61, 62, 'segment']]);
  t.mock.method(console, 'warn', () => {});
  const invalid = new VideoTranscriber({ transcribe: async () => '',
    transcribeDetailed: async () => ({ text: 'wrong', segments: [{ start: 0, end: 9999, text: 'wrong' }] }) }, 'speech/invalid');
  assert.equal((await invalid.transcribe(incoming().video)).status, 'failed');
  await cleaned(runs);
});

test('transcript-only tool calls never extract frames and default both shares one playback download', async t => {
  const runs = media(t, { duration: 1 });
  const access = await retained(t);
  let downloads = 0;
  let sttCalls = 0;
  const service = new VideoTranscriber({ transcribe: async () => { sttCalls++; return 'hello'; } }, 'speech/model');
  const message = incoming(service, { ...access, video: { id: 'video:original', load: async () => { downloads++; return { status: 'ready', video }; } } });
  const transcript = await new ReadVideoTool(message).execute({ videoId: 'video:original', content: 'transcript' });
  assert.equal(transcript.images.length, 0);
  assert.equal(transcript.data.transcript.status, 'ready');
  assert.ok(runs.every(run => run.audio));
  const both = await new ReadVideoTool(message).execute({ videoId: 'video:original' });
  assert.equal(both.images.length, 1);
  assert.equal(both.data.transcript.segments[0].text, 'hello');
  assert.equal(downloads, 1);
  assert.equal(sttCalls, 1);
  assert.equal(both.data.messageId, message.id);
  await cleaned(runs);
});

test('frames-only and lazy initial input do not invoke STT', async t => {
  const runs = media(t, { duration: 1 });
  const service = new VideoTranscriber({ transcribe: async () => assert.fail('frame-only inspection must not use STT') }, 'speech/model');
  let downloads = 0;
  const message = incoming(service, { video: { id: 'video:original', load: async () => { downloads++; return { status: 'ready', video }; } } });
  const input = await createConversationInput(message, undefined, { attachImages: false });
  assert.equal(typeof input, 'string');
  assert.equal(downloads, 0);
  assert.equal(runs.length, 0);
  const frames = await new ReadVideoTool(message).execute({ videoId: 'video:original', content: 'frames' });
  assert.equal(frames.images.length, 1);
  assert.equal(frames.data.transcript, undefined);
  assert.ok(runs.every(run => !run.audio));
  await cleaned(runs);
});

test('direct mode includes source-bound transcript text and frames before filters and repliers', async t => {
  const runs = media(t, { duration: 1 });
  let transcriptions = 0;
  const service = new VideoTranscriber({ transcribe: async () => { transcriptions++; return 'quoted speech'; } }, 'speech/model');
  const message = incoming(service);
  const model = { generate: async input => {
    const data = JSON.parse(input[0].content[0].text);
    assert.equal(data.messages[0].id, message.id);
    assert.equal(data.messages[0].senderId, 'alice');
    assert.equal(data.messages[0].video.transcript.segments[0].text, 'quoted speech');
    assert.equal(input[0].content.filter(part => part.type === 'input_image').length, 1);
    return 'allowed';
  } };
  assert.equal(await new ModelFilter(model).shouldReply(message), 'allowed');
  const replier = { generate: async input => {
    assert.equal(JSON.parse(input[0].content[0].text).messages[0].video.transcript.status, 'ready');
    return JSON.stringify({ reply: false, text: '', memoryUpdates: { notes: [], forget: [] } });
  } };
  await new ModelReplier(replier, []).replyTo(message, 'optional');
  assert.equal(transcriptions, 1);
  await cleaned(runs);
});

test('edit-only access reuses filter video downloads and transcripts while caching frames for edits', async t => {
  const runs = media(t, { duration: 1 });
  const { imageAccess } = await retained(t);
  const transcribe = t.mock.fn(async () => 'quoted speech');
  const service = new VideoTranscriber({ transcribe }, 'speech/model');
  const load = t.mock.fn(async () => ({ status: 'ready', video }));
  const message = incoming(service, { video: { id: 'video:original', load } });
  const filter = new ModelFilter({ generate: async () => 'allowed' });
  assert.equal(await filter.shouldReply(message), 'allowed');
  assert.equal(transcribe.mock.callCount(), 1);
  assert.deepEqual(await imageAccess.list(), []);

  const replyMessage = withImageEditAccess(message, imageAccess);
  const input = await createConversationInput(replyMessage);
  const clip = JSON.parse(input[0].content[0].text).messages[0].video;
  assert.equal(clip.transcript.segments[0].text, 'quoted speech');
  assert.equal(load.mock.callCount(), 1);
  assert.equal(transcribe.mock.callCount(), 1);
  assert.equal(message.imageAccess, undefined);
  assert.equal((await imageAccess.get(clip.frames[0].id)).videoId, message.video.id);
  await cleaned(runs);
});

test('disabled, no_audio, no_speech, and pending are distinct transcript states', async t => {
  const disabled = await readVideoTranscript(incoming(), 'video:original');
  assert.equal(disabled.status, 'disabled');
  const service = new VideoTranscriber({ transcribe: async () => assert.fail('a video without audio must not reach STT') }, 'speech/model');
  const runs = media(t, { noAudio: true });
  assert.equal((await service.transcribe(incoming().video)).status, 'no_audio');
  assert.equal(runs.length, 1);
  await cleaned(runs);
  t.mock.restoreAll();
  const silenceRuns = media(t, { duration: 1 });
  const silence = new VideoTranscriber({ transcribe: async () => '' }, 'speech/model');
  assert.equal((await silence.transcribe(incoming().video)).status, 'no_speech');
  const pending = incoming().video;
  pending.load = async () => ({ status: 'pending' });
  assert.equal((await silence.transcribe(pending)).status, 'pending');
  await cleaned(silenceRuns);
});

test('STT failures preserve frames and remain retryable instead of poisoning the cache', async t => {
  const runs = media(t, { duration: 1 });
  t.mock.method(console, 'warn', () => {});
  let calls = 0;
  const service = new VideoTranscriber({ transcribe: async () => { if (++calls === 1) throw new Error('provider unavailable'); return 'recovered'; } }, 'speech/model');
  const message = incoming(service);
  const tool = new ReadVideoTool(message);
  const first = await tool.execute({ videoId: 'video:original' });
  assert.equal(first.images.length, 1);
  assert.equal(first.data.transcript.status, 'failed');
  const next = await tool.execute({ videoId: 'video:original', content: 'transcript' });
  assert.equal(next.data.transcript.status, 'ready');
  assert.equal(calls, 2);
  await cleaned(runs);
});

test('visual decoding failure does not discard a successful transcript in both mode', async t => {
  const runs = media(t, { duration: 1, failFrames: true });
  t.mock.method(console, 'warn', () => {});
  const service = new VideoTranscriber({ transcribe: async () => 'speech still works' }, 'speech/model');
  const result = await new ReadVideoTool(incoming(service)).execute({ videoId: 'video:original', content: 'both' });
  assert.equal(result.images.length, 0);
  assert.equal(result.data.transcript.status, 'ready');
  assert.equal(result.data.frameStatus, 'unavailable');
  await cleaned(runs);
});

test('tool frame admission reserves the actual transcript while allowing a small frames-only result', async t => {
  const runs = media(t, { duration: 1 });
  const service = new VideoTranscriber({ transcribe: async () => 'spoken words '.repeat(2000) }, 'speech/model');
  const tool = new ReadVideoTool(incoming(service));
  const context = { resultTokenBudget: 3000, imageTokenBudget: 0 };
  const both = await tool.execute({ videoId: 'video:original', content: 'both' }, undefined, context);
  assert.equal(both.data.transcript.status, 'ready');
  assert.equal(both.data.frameStatus, 'omitted: model input budget');
  assert.equal(both.images.length, 0);
  assert.ok(runs.every(run => run.audio), 'insufficient frame headroom does not decode images');
  const frames = await tool.execute({ videoId: 'video:original', content: 'frames', timestampSeconds: 0 }, undefined, context);
  assert.equal(frames.data.frameStatus, 'ready');
  assert.equal(frames.images.length, 1);
  await cleaned(runs);
});

test('transcript pagination preserves every Unicode character and binds cursors to their source and selection', () => {
  const text = `${'spoken words 🙂 漢字 '.repeat(800)}END`;
  const transcript = { status: 'ready', durationSeconds: 60, segments: [{ startSeconds: 0, endSeconds: 60, text, timing: 'chunk' }] };
  const restored = [];
  let cursor;
  let pages = 0;
  do {
    const page = transcriptPage(transcript, 'video:one', 'model-a', undefined, cursor, 256);
    assert.ok(countTokens(JSON.stringify(page)) <= 256);
    restored.push(...page.segments.map(segment => segment.text));
    cursor = page.nextCursor ?? undefined;
    assert.ok(++pages < 1000);
  } while (cursor !== undefined);
  assert.equal(restored.join(''), text);
  assert.ok(pages > 1);
  const first = transcriptPage(transcript, 'video:one', 'model-a', undefined, undefined, 256);
  assert.throws(() => transcriptPage(transcript, 'video:two', 'model-a', undefined, first.nextCursor), /cursor/);
  assert.throws(() => transcriptPage(transcript, 'video:one', 'model-b', undefined, first.nextCursor), /cursor/);
  assert.throws(() => transcriptPage(transcript, 'video:one', 'model-a', 20, first.nextCursor), /cursor/);
});

test('a timestamp returns nearby speech rather than the full transcript', () => {
  const transcript = { status: 'ready', durationSeconds: 180, segments: [
    { startSeconds: 0, endSeconds: 5, text: 'early', timing: 'segment' },
    { startSeconds: 85, endSeconds: 95, text: 'nearby', timing: 'segment' },
    { startSeconds: 170, endSeconds: 179, text: 'late', timing: 'segment' }
  ] };
  assert.deepEqual(transcriptPage(transcript, 'video', 'model', 90).segments.map(segment => segment.text), ['nearby']);
});

test('transcripts survive restart, honor model-version keys, isolate conversations, and expire with video playback', async t => {
  const runs = media(t, { duration: 1 });
  const access = await retained(t);
  let calls = 0;
  const service = new VideoTranscriber({ transcribe: async () => { calls++; return 'cached words'; } }, 'speech/model');
  const original = incoming(service, access);
  const page = await readVideoTranscript(original, original.video.id);
  assert.equal(page.status, 'ready');
  const restarted = await access.restart();
  const followup = incoming(new VideoTranscriber({ transcribe: async () => assert.fail('restart should use the persisted transcript') }, 'speech/model'),
    { ...restarted, id: 'message:later', text: 'What was said?', video: undefined });
  assert.equal((await readVideoTranscript(followup, 'video:original')).segments[0].text, 'cached words');
  assert.equal(calls, 1);
  const other = restarted.videoStore.forConversation('another-account/chat');
  assert.equal(await other.getTranscript('video:original', service.cacheKey), undefined);
  const changed = incoming(new VideoTranscriber({ transcribe: async () => { calls++; return 'new version'; } }, 'speech/model-v2'),
    { ...restarted, id: 'message:next', video: undefined });
  assert.equal((await readVideoTranscript(changed, 'video:original')).segments[0].text, 'new version');
  assert.equal(calls, 2);
  const expiry = (await restarted.videoAccess.list())[0].expiresAt;
  t.mock.method(Date, 'now', () => Date.parse(expiry));
  assert.equal(await restarted.videoAccess.getTranscript('video:original', changed.videoTranscription.cacheKey), undefined);
  await restarted.videoStore.cleanup();
  assert.ok(!(await fs.readdir(path.join(access.directory, 'conversations'))).some(name => name.endsWith('.transcript.json')));
  await cleaned(runs);
});

for (const legacyManifest of [false, true]) {
  test(`short visual tracks preserve later speech after restart${legacyManifest ? ' with an older manifest' : ''}`, async t => {
    const runs = media(t, { duration: 125, videoDuration: 5 });
    const access = await retained(t);
    let calls = 0;
    const service = new VideoTranscriber({ transcribe: async () => `speech ${++calls}` }, 'speech/model');
    const initial = await new ReadVideoTool(incoming(service, access)).execute({ videoId: 'video:original', content: 'both' });
    assert.equal(initial.data.durationSeconds, 125);
    assert.equal(initial.data.visualEndSeconds, 5);
    assert.equal(initial.images.length, 1);
    assert.equal((await access.videoAccess.list())[0].durationSeconds, 125);
    if (legacyManifest) {
      const directory = path.join(access.directory, 'conversations');
      const filename = path.join(directory, (await fs.readdir(directory)).find(name => name.endsWith('.videos.json')));
      const manifest = JSON.parse(await fs.readFile(filename, 'utf8'));
      manifest.version = 1;
      manifest.videos['video:original'].durationSeconds = 5;
      delete manifest.videos['video:original'].visualStartSeconds;
      delete manifest.videos['video:original'].visualEndSeconds;
      await fs.writeFile(filename, JSON.stringify(manifest));
    }
    const restarted = await access.restart();
    const followup = incoming(new VideoTranscriber({ transcribe: async () => assert.fail('use the retained transcript') }, 'speech/model'),
      { ...restarted, id: 'message:later', text: 'What was said after a minute?', video: undefined });
    const tool = new ReadVideoTool(followup);
    const transcript = await tool.execute({ videoId: 'video:original', content: 'transcript', timestampSeconds: 60 });
    assert.equal(transcript.data.durationSeconds, 125);
    assert.ok(transcript.data.transcript.segments.some(segment => segment.text === 'speech 2'));
    const frames = await tool.execute({ videoId: 'video:original', content: 'frames' });
    assert.equal(frames.data.durationSeconds, 125);
    assert.equal(frames.images.length, 1);
    const both = await tool.execute({ videoId: 'video:original', content: 'both', timestampSeconds: 60 });
    assert.equal(both.data.durationSeconds, 125);
    assert.equal(both.data.frameStatus, 'unavailable');
    assert.equal(both.images.length, 0);
    assert.ok(both.data.transcript.segments.some(segment => segment.text === 'speech 2'));
    assert.ok(runs.filter(run => run.executable === 'ffmpeg' && !run.audio).every(run => Number(run.args[run.args.indexOf('-ss') + 1]) < 5));
    if (!legacyManifest) assert.equal(runs.filter(run => !run.audio).length, 2, 'visual bounds and the frame survive restart without decoding again');
    await cleaned(runs);
  });
}

test('direct transcripts are bounded and remaining text can be retrieved through the tool cursor', async t => {
  const runs = media(t, { duration: 1 });
  const text = `${'many spoken words '.repeat(2000)}END`;
  const service = new VideoTranscriber({ transcribe: async () => text }, 'speech/model');
  const message = incoming(service);
  const input = await createConversationInput(message);
  const transcript = JSON.parse(input[0].content[0].text).messages[0].video.transcript;
  assert.equal(transcript.truncated, true);
  assert.ok(countTokens(JSON.stringify(transcript)) <= limits.VIDEO_TRANSCRIPT_TOKENS);
  const next = await new ReadVideoTool(message).execute({ videoId: 'video:original', content: 'transcript', cursor: transcript.nextCursor });
  assert.ok(next.data.transcript.segments[0].text.length > 0);
  await cleaned(runs);
});

test('mixed tool results deliver structured transcript text separately from native frame bytes', async t => {
  const runs = media(t, { duration: 1 });
  const service = new VideoTranscriber({ transcribe: async () => 'spoken text' }, 'speech/model');
  const message = incoming(service);
  const result = await new ToolRunner([new ReadVideoTool(message)]).execute('read_video', JSON.stringify({ videoId: message.video.id, content: 'both' }));
  const output = JSON.parse(result.output);
  assert.equal(output.result.transcript.segments[0].text, 'spoken text');
  assert.equal(result.images.length, 1);
  assert.ok(!result.output.includes('base64'));
  await cleaned(runs);
});

test('native model tool results contain both transcript metadata and frame image content', async t => {
  const runs = media(t, { duration: 1 });
  const service = new VideoTranscriber({ transcribe: async () => 'spoken text' }, 'speech/model');
  const access = await retained(t);
  t.mock.method(modelStore, 'loadModels', async () => ({ version: 1, providers: [{ provider: 'fixture', baseUrl: 'http://fixture.local/v1',
    timeoutMs: 1000, models: [{ id: 'model', supportsImageToolResults: true }] }] }));
  t.mock.method(credentials, 'getModelApiKey', async () => 'fixture-key');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ output: requests.length === 1 ? [
      { type: 'function_call', call_id: 'inspect', name: 'read_video', arguments: JSON.stringify({ videoId: 'video:original', content: 'both', timestampSeconds: null, cursor: null }) }
    ] : [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ reply: false, text: '', memoryUpdates: { notes: [], forget: [] } }) }] }] }));
  });
  const model = (await ModelRegistry.load('/unused', ['fixture/model'])).get('fixture/model');
  await new ModelReplier(model, [new ReadVideoTool()]).replyTo(incoming(service, access), 'optional');
  assert.ok(!JSON.stringify(requests[0].input).includes('spoken text'));
  const output = requests[1].input.find(item => item.type === 'function_call_output');
  assert.equal(JSON.parse(output.output[0].text).result.transcript.segments[0].text, 'spoken text');
  assert.equal(output.output.at(-1).type, 'input_image');
  await cleaned(runs);
});

test('cancellation kills audio extraction and cleans temporary files without becoming a failed transcript', async t => {
  const runs = media(t, { duration: 1, hangAudio: true });
  const controller = new AbortController();
  const extraction = (async () => { for await (const chunk of extractVideoAudio(video, controller.signal)) { assert.ok(chunk.audio); } })();
  const timer = setTimeout(() => controller.abort(new Error('cancel transcription')), 100);
  await assert.rejects(extraction, /cancel transcription/);
  clearTimeout(timer);
  await cleaned(runs);
});

test('chat construction binds video transcription to the existing configured STT model', t => {
  const previous = process.env.AGENT_WECHAT_TOKEN;
  process.env.AGENT_WECHAT_TOKEN = 'fixture-token';
  t.after(() => { if (previous === undefined) delete process.env.AGENT_WECHAT_TOKEN; else process.env.AGENT_WECHAT_TOKEN = previous; });
  const server = new ChatServer({ chats: [{ messager: { name: 'wechat', replier: 'chat/model' },
    stt: { type: 'model', model: 'speech/model' }, filters: [] }] }, '/unused');
  const stt = { transcribe: async () => 'speech' };
  const [chat] = server.buildChats({ get: () => ({ generate: async () => '' }), getTranscriber: reference => {
    assert.equal(reference, 'speech/model'); return stt;
  } });
  assert.ok(chat.videoStt instanceof VideoTranscriber);
  assert.equal(chat.videoStt.cacheKey, createHash('sha256').update(JSON.stringify({ version: 1, modelReference: 'speech/model',
    chunkSeconds: limits.VIDEO_AUDIO_CHUNK_SECONDS, sampleRate: 16000, channels: 1 })).digest('hex'));
});

test('video STT stops at the audio track end while retaining the full container duration', async t => {
  const runs = media(t, { duration: 125, audioDuration: 5 });
  let requests = 0;
  const service = new VideoTranscriber({ transcribe: async () => { requests++; return 'early speech'; } }, 'speech/model');
  const transcript = await service.transcribe(incoming().video);
  assert.equal(transcript.status, 'ready');
  assert.equal(transcript.durationSeconds, 125);
  assert.deepEqual(transcript.segments.map(segment => [segment.startSeconds, segment.endSeconds]), [[0, 5]]);
  assert.equal(requests, 1);
  const commands = runs.filter(run => run.executable === 'ffmpeg');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].args[commands[0].args.indexOf('-t') + 1], '5');
  await cleaned(runs);
});

test('unknown audio duration stops on header-only streaming WAV without discarding earlier speech', async t => {
  const runs = media(t, { duration: 125, audioDuration: null, emptyAfter: 60 });
  let requests = 0;
  const service = new VideoTranscriber({ transcribe: async audio => {
    assert.ok(audio.data.length > 44, 'empty WAV data must never reach STT');
    requests++;
    return 'valid earlier speech';
  } }, 'speech/model');
  const transcript = await service.transcribe(incoming().video);
  assert.equal(transcript.status, 'ready');
  assert.equal(transcript.segments[0].text, 'valid earlier speech');
  assert.equal(requests, 1);
  assert.equal(runs.filter(run => run.executable === 'ffmpeg').length, 2);
  await cleaned(runs);
});

test('an empty advertised audio track yields no_speech without an empty STT upload', async t => {
  const runs = media(t, { duration: 125, audioDuration: 0 });
  const service = new VideoTranscriber({ transcribe: async () => assert.fail('empty audio must not be uploaded') }, 'speech/model');
  assert.equal((await service.transcribe(incoming().video)).status, 'no_speech');
  assert.equal(runs.filter(run => run.executable === 'ffmpeg').length, 0);
  await cleaned(runs);
});
