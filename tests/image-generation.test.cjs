const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const timers = require('node:timers/promises');
const { deflateSync } = require('node:zlib');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { loadConfig } = require('../src/config');
const { ImageGenerationPolicy, generatedImages } = require('../src/models/image-generation');
const { createImage } = require('../src/models/images-client');
const { ModelRegistry } = require('../src/models/runtime');
const modelStore = require('../src/models/model-store');
const credentials = require('../src/models/credentials');
const { ModelReplier } = require('../src/repliers/model');
const { FilterOutcome } = require('../src/filters/interface');
const { WechatMessagerAdapter } = require('../src/messagers/wechat');
const { ChatServer } = require('../src/server');
const { registerMessager } = require('../src/messagers/registry');
const { MAX_IMAGE_BYTES } = require('../src/limit');
const { modelInputTokens } = require('../src/models/input-budget');
const { createConversationInput } = require('../src/models/conversation-input');
const { ReadImageTool } = require('../src/tools/read-image');
const { ToolRunner } = require('../src/tools/runner');

const { pngChunk, pngFixture } = require('./png-fixture.cjs');
const png = pngFixture();
const image = { data: png, filename: 'generated.png', mimeType: 'image/png' };
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==', 'base64');
const jpegImage = { data: jpeg, filename: 'generated.jpg', mimeType: 'image/jpeg' };
const imageSizes = [['low', 1920, 1088], ['high', 2560, 1440], ['xhigh', 3840, 2160]];
const imageCall = (overrides = {}) => ({ type: 'image_generation_call', id: 'image-1', status: 'completed', result: png.toString('base64'), ...overrides });
const textItem = text => ({ type: 'message', content: [{ type: 'output_text', text }] });
const reply = (text = 'A cat.', extra = {}) => JSON.stringify({ reply: true, text, memoryUpdates: { notes: [], forget: [] }, ...extra });
const message = { id: 'message:1', senderId: 'wxid_friend', channel: 'group@chatroom', text: 'Draw a cat.',
  timestamp: new Date().toISOString(), metadata: { wechatAccount: 'wxid_bot', wechatUsername: 'wxid_bot' } };

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-image-gen-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t, respond) {
  t.mock.method(modelStore, 'loadModels', async () => ({ providers: [{ provider: 'fixture', baseUrl: 'http://image.fixture/v1',
    timeoutMs: 1000, models: [{ id: 'chat', name: 'chat' }] }] }));
  t.mock.method(credentials, 'getModelApiKey', async () => 'fixture-key');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://image.fixture/v1/responses');
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    const request = JSON.parse(options.body);
    assert.equal(request.model, 'chat');
    requests.push(request);
    const response = await respond(request, requests.length);
    return response instanceof Response ? response : new Response(JSON.stringify(response));
  });
  const models = await ModelRegistry.load('/unused', ['fixture/chat']);
  return { model: models.get('fixture/chat'), models, requests };
}

function adapter() {
  const transport = new WechatMessagerAdapter('wechat-token');
  transport.account = 'wxid_bot';
  transport.selfUsername = 'wxid_bot';
  transport.handler = () => {};
  return transport;
}

test('image config defaults and overrides validate before startup', async (t) => {
  const dir = await directory(t);
  const load = async (fields, tokenUsageMode) => {
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ tokenUsageMode, chats: [{ messager: {
      name: 'wechat', replier: 'fixture/chat', ...fields
    } }] }));
    return (await loadConfig(dir)).values.chats[0].messager;
  };
  const defaults = await load({});
  assert.equal(defaults.apiTools, undefined);
  assert.equal(defaults.imageWidthLimit, 2560);
  assert.equal(defaults.imageHeightLimit, 1440);
  assert.equal(defaults.dailyImageGenLimit, undefined);
  assert.equal(defaults.weeklyImageGenLimit, 70);
  const config = await load({ apiTools: ['image_generation'], imageWidthLimit: 1536, imageHeightLimit: 512, dailyImageGenLimit: 2 });
  assert.deepEqual(config.apiTools, [{ type: 'image_generation' }]);
  assert.equal(config.imageWidthLimit, 1536);
  assert.equal(config.imageHeightLimit, 512);
  assert.equal(config.dailyImageGenLimit, 2);
  assert.equal(config.weeklyImageGenLimit, undefined);
  assert.equal((await load({ weeklyImageGenLimit: 12 })).weeklyImageGenLimit, 12);
  await assert.rejects(load({ dailyImageGenLimit: 0, weeklyImageGenLimit: 70 }), /mutually exclusive/);
  assert.throws(() => new ImageGenerationPolicy({ dailyImageGenLimit: 1, weeklyImageGenLimit: 0 }), /mutually exclusive/);
  for (const [mode, width, height] of imageSizes) {
    const preset = await load({}, mode);
    assert.equal(preset.imageWidthLimit, width);
    assert.equal(preset.imageHeightLimit, height);
    const widthOnly = await load({ imageWidthLimit: 1280 }, mode);
    assert.equal(widthOnly.imageWidthLimit, 1280);
    assert.equal(widthOnly.imageHeightLimit, height);
    const heightOnly = await load({ imageHeightLimit: 768 }, mode);
    assert.equal(heightOnly.imageWidthLimit, width);
    assert.equal(heightOnly.imageHeightLimit, 768);
  }
  const boundaries = await load({ imageWidthLimit: 1, imageHeightLimit: 16384 });
  assert.equal(boundaries.imageWidthLimit, 1);
  assert.equal(boundaries.imageHeightLimit, 16384);
  for (const imageGeneration of [true, false, null, 'true', 0, {}]) {
    await assert.rejects(load({ imageGeneration, apiTools: ['image_generation'] }), /messager.imageGeneration has been removed/);
  }
  for (const field of ['imageWidthLimit', 'imageHeightLimit']) {
    for (const value of [null, '1024', '1024x1024', true, {}, [], 0, -1, 1.5, 16385]) {
      await assert.rejects(load({ [field]: value }), new RegExp(field));
    }
  }
  for (const field of ['dailyImageGenLimit', 'weeklyImageGenLimit']) {
    assert.equal((await load({ [field]: 0 }))[field], 0);
    for (const value of [null, '10', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(load({ [field]: value }), new RegExp(field));
    }
  }
});

test('server requests automatic sizing, prompts with mode limits and validates returned PNGs', async t => {
  const dir = await directory(t);
  const f = await fixture(t, () => ({ output: [imageCall()] }));
  registerMessager('image-size-fixture', () => ({ name: 'fixture', start() {}, reply() {} }));
  for (const [mode, width, height] of [...imageSizes, [undefined, 2560, 1440]]) {
    const server = new ChatServer({ tokenUsageMode: mode, chats: [{
      messager: { name: 'image-size-fixture', replier: 'fixture/chat', localTools: [], apiTools: ['image_generation'] },
      filters: []
    }] }, dir);
    const [chat] = server.buildChats(f.models);
    await chat.replier.replyTo({ ...message }, FilterOutcome.Optional);
    const request = f.requests.at(-1);
    const size = `${width}x${height}`;
    assert.deepEqual(request.tools[0], { type: 'image_generation', size: 'auto', output_format: 'jpeg', output_compression: 90 });
    assert.ok(request.instructions.includes(`maximum dimensions are ${size} pixels`));
    assert.match(request.instructions, /send at most one image per chat snapshot/);
    assert.match(request.instructions, /Smaller images are fine/);
    const decode = h => generatedImages([imageCall({ result: pngFixture(width, h).toString('base64') })], size);
    assert.equal(decode(height).length, 1);
    assert.throws(() => decode(height + 1), /imageHeightLimit/);
    await server.close();
  }
});

test('hosted generation requires tool selection and bounds size without mutating config', () => {
  const tools = [{ type: 'image_generation', size: '1536x1024', quality: 'high', output_format: 'jpeg', output_compression: 5 }, { type: 'web_search' }];
  const snapshot = JSON.stringify(tools);
  assert.equal(new ImageGenerationPolicy({}, []).enabled, false);
  const auto = new ImageGenerationPolicy({}, tools, 'low');
  assert.equal(auto.enabled, true);
  assert.deepEqual(auto.tools(tools), [{ type: 'web_search' }, {
    type: 'image_generation', size: '1536x1024', quality: 'high', output_format: 'jpeg', output_compression: 90
  }]);
  assert.deepEqual(new ImageGenerationPolicy().tools([]), []);
  assert.deepEqual(new ImageGenerationPolicy({}, ['image_generation']).tools([]), [
    { type: 'image_generation', size: 'auto', output_format: 'jpeg', output_compression: 90 }
  ]);
  const larger = new ImageGenerationPolicy({ imageWidthLimit: 1536, imageHeightLimit: 1536 }, tools);
  assert.equal(larger.tools(tools)[1].size, '1536x1024');
  const landscape = new ImageGenerationPolicy({ imageWidthLimit: 1536 }, ['image_generation'], 'low');
  assert.equal(landscape.size, '1536x1088');
  assert.equal(landscape.tools([])[0].size, 'auto');
  const portrait = new ImageGenerationPolicy({ imageHeightLimit: 2048 }, ['image_generation'], 'low');
  assert.equal(portrait.size, '1920x2048');
  assert.equal(portrait.tools([])[0].size, 'auto');
  assert.equal(auto.tools([{ type: 'image_generation', size: '1920x1088' }])[0].size, '1920x1088');
  for (const size of ['auto', '1921x1088', '1920x1089']) {
    assert.equal(auto.tools([{ type: 'image_generation', size }])[0].size, 'auto');
  }
  for (const options of [{ output_format: 'png' }, { background: 'transparent' }]) {
    const [tool] = auto.tools([{ type: 'image_generation', ...options, output_compression: 75 }]);
    assert.equal(tool.output_format, 'png');
    assert.equal('output_compression' in tool, false);
  }
  assert.deepEqual(new ImageGenerationPolicy({ dailyImageGenLimit: 0 }, tools).tools(tools), [{ type: 'web_search' }]);
  assert.deepEqual(new ImageGenerationPolicy({ weeklyImageGenLimit: 0 }, tools).tools(tools), [{ type: 'web_search' }]);
  assert.equal(JSON.stringify(tools), snapshot);
});

test('daily reservations are atomic, persist across restarts and reset at local midnight', async (t) => {
  const file = path.join(await directory(t), 'quota.json');
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 20, 23, 59).getTime() });
  const settings = { dailyImageGenLimit: 1 };
  const open = () => new ImageGenerationPolicy(settings, ['image_generation'], 'high', file);
  const policy = open();
  const reservations = await Promise.all([policy.reserve(), policy.reserve(), open().reserve()]);
  assert.equal(reservations.filter(Boolean).length, 1);
  await reservations[0].finish(0);
  const used = await open().reserve();
  await used.finish(1);
  assert.equal(await policy.reserve(), undefined);
  const restarted = open();
  assert.equal(await restarted.reserve(), undefined);
  t.mock.timers.tick(60_000);
  const pending = await restarted.reserve();
  assert.ok(pending);
  assert.equal(await restarted.reserve(), undefined);
  // A late unused request from yesterday must not refund today's reservation.
  t.mock.timers.tick(24 * 60 * 60_000);
  assert.ok(await policy.reserve());
  await pending.finish(0);
  assert.equal(await open().reserve(), undefined);
});

test('the default allows 70 images through Sunday and resets on Monday at local midnight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 12).getTime() });
  const policy = new ImageGenerationPolicy({}, ['image_generation']);
  for (let i = 0; i < 69; i++) {
    await (await policy.reserve()).finish(1);
  }
  t.mock.timers.setTime(new Date(2027, 0, 3, 23, 59).getTime());
  const sunday = await policy.reserve();
  assert.ok(sunday);
  assert.equal(await policy.reserve(), undefined);
  t.mock.timers.tick(60_000);
  const monday = await policy.reserve();
  assert.ok(monday);
  await sunday.finish(0);
  await monday.finish(1);
  for (let i = 0; i < 69; i++) {
    await (await policy.reserve()).finish(1);
  }
  assert.equal(await policy.reserve(), undefined);
});

test('switching quota periods retains current usage and refunds on the original date', async t => {
  const file = path.join(await directory(t), 'quota.json');
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 24, 23, 59).getTime() });
  const open = limits => new ImageGenerationPolicy(limits, ['image_generation'], 'high', file);
  const saturday = await open({ dailyImageGenLimit: 1 }).reserve();
  t.mock.timers.tick(60_000);
  assert.equal(await open({ weeklyImageGenLimit: 1 }).reserve(), undefined);
  const sunday = await open({ weeklyImageGenLimit: 2 }).reserve();
  await saturday.finish(0);
  assert.equal(await open({ dailyImageGenLimit: 1 }).reserve(), undefined);
  assert.ok(await open({ weeklyImageGenLimit: 2 }).reserve());
  t.mock.timers.setTime(new Date(2026, 9, 26, 0).getTime());
  assert.ok(await open({ weeklyImageGenLimit: 1 }).reserve());
  await sunday.finish(0);
  assert.equal(await open({ weeklyImageGenLimit: 1 }).reserve(), undefined);
});

test('unreadable or unwritable usage disables only image generation and preserves damaged data', async t => {
  const dir = await directory(t);
  const file = path.join(dir, 'quota.json');
  const warnings = t.mock.method(console, 'warn', () => {});
  const f = await fixture(t, () => ({ output: [textItem(reply('Text still works.'))] }));
  const broken = JSON.stringify({ version: 1, week: '2026-10-19', days: [-1, 0, 0, 0, 0, 0, 0] });
  await fs.writeFile(file, broken);
  const failedWrite = path.join(dir, 'unsaved.json');
  const rename = fs.rename;
  let failures = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === failedWrite) {
      failures++;
      throw new Error('write failed');
    }
    return rename(from, to);
  });
  for (const location of [file, failedWrite]) {
    const policy = new ImageGenerationPolicy({}, ['image_generation'], 'high', location);
    const output = await f.model.generate('Draw a cat', '', undefined, { imageGeneration: policy });
    assert.equal(output, reply('Text still works.'));
    assert.equal(f.requests.at(-1).tools, undefined);
  }
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(failures, 1);
  assert.deepEqual(await fs.readdir(dir), ['quota.json']);
  assert.equal(await fs.readFile(file, 'utf8'), broken);
});

test('failed refunds are retried exactly once before another policy reserves the same quota', async t => {
  const file = path.join(await directory(t), 'quota.json');
  const open = () => new ImageGenerationPolicy({ weeklyImageGenLimit: 2 }, ['image_generation'], 'high', file);
  const first = await open().reserve();
  const second = await open().reserve();
  await second.finish(1);
  const warnings = t.mock.method(console, 'warn', () => {});
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === file || to === file + '.settled') throw new Error('temporarily unavailable');
    return rename(from, to);
  });
  await first.finish(0);
  await assert.rejects(first.finish(0), /Invalid/);
  assert.equal(await open().reserve(), undefined);
  assert.equal(warnings.mock.callCount(), 2);
  mock.mock.restore();
  const recovered = await open().reserve();
  assert.ok(recovered);
  assert.equal(await open().reserve(), undefined);
  await recovered.finish(0);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).days.reduce((sum, value) => sum + value), 1);
});

async function runQuotaProcess(file, script) {
  return promisify(execFile)(process.execPath, ['--require', 'ts-node/register/transpile-only', '-e', script, file],
    { cwd: path.resolve(__dirname, '..'), timeout: 15000, windowsHide: true });
}

test('another process recovers a staged refund after the usage file could not be replaced', async t => {
  const dir = await directory(t);
  const file = path.join(dir, 'quota.json');
  const policy = new ImageGenerationPolicy({ weeklyImageGenLimit: 1 }, ['image_generation'], 'high', file);
  const slot = await policy.reserve();
  t.mock.method(console, 'warn', () => {});
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === file) throw new Error('replacement failed');
    return rename(from, to);
  });
  await slot.finish(0);
  mock.mock.restore();
  const result = await runQuotaProcess(file, `
    const { ImageGenerationQuota } = require('./src/models/image-generation-quota');
    new ImageGenerationQuota(undefined, 1, process.argv[1]).reserve().then(slot => console.log(Boolean(slot)));
  `);
  assert.equal(result.stdout.trim(), 'true');
  assert.equal(await policy.reserve(), undefined);
  assert.deepEqual(await fs.readdir(dir), ['quota.json']);
});

test('separate processes cannot both claim the last slot and an exited lock owner is recoverable', async t => {
  const dir = await directory(t);
  const file = path.join(dir, 'quota.json');
  await runQuotaProcess(file, `
    const { withImageQuotaLock } = require('./src/models/image-quota-lock');
    withImageQuotaLock(process.argv[1], async () => process.exit(0));
  `);
  const compete = () => runQuotaProcess(file, `
    const fs = require('node:fs/promises');
    const { ImageGenerationQuota } = require('./src/models/image-generation-quota');
    const read = fs.readFile;
    fs.readFile = async (...args) => {
      try { return await read(...args); }
      finally { await new Promise(resolve => setTimeout(resolve, 200)); }
    };
    new ImageGenerationQuota(undefined, 1, process.argv[1]).reserve().then(slot => console.log(Boolean(slot)));
  `);
  const results = await Promise.all([compete(), compete()]);
  for (const result of results) assert.equal(result.stderr, '');
  assert.deepEqual(results.map(result => result.stdout.trim()).sort(), ['false', 'true']);
  assert.deepEqual(await fs.readdir(dir), ['quota.json']);
});

test('returned image dimensions and bytes are validated rather than trusting metadata', () => {
  assert.deepEqual(generatedImages([imageCall()]), [image]);
  for (const [oversized, dimension] of [[pngFixture(2561, 1), 'imageWidthLimit'], [pngFixture(1, 1441), 'imageHeightLimit']]) {
    assert.throws(() => generatedImages([imageCall({ result: oversized.toString('base64'), size: '1x1' })]), new RegExp(dimension));
  }
  for (const overrides of [{ status: 'failed' }, { result: null }, { result: 'invalid!' },
    { result: png.subarray(0, 8).toString('base64') }, { result: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64') }]) {
    assert.throws(() => generatedImages([imageCall(overrides)]));
  }
});

test('PNG validation requires complete checksummed chunks, image data and a final end marker', () => {
  const decode = data => generatedImages([imageCall({ result: data.toString('base64') })]);
  const header = png.subarray(0, 33);
  const compressed = png.subarray(41, -16);
  const end = png.subarray(-12);
  const damaged = Buffer.from(png);
  damaged[41]++;
  for (const invalid of [
    png.subarray(0, 24), header, png.subarray(0, -13), png.subarray(0, -12), png.subarray(0, -1),
    damaged, Buffer.concat([header, end]), Buffer.concat([header, pngChunk('IDAT'), end]),
    Buffer.concat([header, png.subarray(8)]), Buffer.concat([png, end]),
    Buffer.concat([header, pngChunk('IDAT', compressed), pngChunk('paDd'), pngChunk('IDAT', compressed), end])
  ]) {
    assert.throws(() => decode(invalid), /PNG/);
  }
  const split = Buffer.concat([header, pngChunk('IDAT', compressed.subarray(0, 2)),
    pngChunk('IDAT', compressed.subarray(2)), end]);
  assert.deepEqual(decode(split), [{ ...image, data: split }]);
});

test('indexed PNGs require one correctly sized palette before image data', () => {
  const header = Buffer.from(png.subarray(16, 29));
  header[9] = 3; // Indexed color, one bit per pixel.
  const data = png.subarray(33, -12);
  const palette = entries => pngChunk('PLTE', Buffer.alloc(entries * 3));
  const decode = (...chunks) => {
    const bytes = Buffer.concat([png.subarray(0, 8), pngChunk('IHDR', header), ...chunks, pngChunk('IEND')]);
    return generatedImages([imageCall({ result: bytes.toString('base64') })]);
  };
  for (const invalid of [[data], [data, palette(1)], [palette(1), palette(1), data],
    [palette(0), data], [pngChunk('PLTE', Buffer.alloc(4)), data], [palette(3), data]]) {
    assert.throws(() => decode(...invalid), /PNG/);
  }
  assert.equal(decode(palette(1), data).length, 1);
  assert.equal(decode(palette(2), data).length, 1);
  header[8] = 8;
  assert.equal(decode(palette(256), data).length, 1);
  assert.throws(() => decode(palette(257), data), /PNG/);
  header[9] = 0; // Grayscale forbids palettes.
  assert.throws(() => decode(palette(1), data), /PNG/);
});

test('PNG validation bounds inflation and checks scanline lengths, filters and interlacing', () => {
  const decode = (header, compressed) => {
    const data = Buffer.concat([png.subarray(0, 8), pngChunk('IHDR', header), pngChunk('IDAT', compressed), png.subarray(-12)]);
    return generatedImages([imageCall({ result: data.toString('base64') })], '16384x16384');
  };
  const header = Buffer.from(png.subarray(16, 29));
  const valid = deflateSync(Buffer.alloc(2));
  for (const invalid of [valid.subarray(0, -1), Buffer.concat([valid, valid]), deflateSync(Buffer.alloc(1)),
    deflateSync(Buffer.alloc(1024 * 1024)), deflateSync(Buffer.from([5, 0]))]) {
    assert.throws(() => decode(header, invalid), /PNG/);
  }
  // A 2x2 interlaced RGBA image has two single-pixel rows and one two-pixel row.
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 6;
  header[12] = 1;
  const rows = Buffer.alloc(19);
  rows[10] = 4;
  assert.equal(decode(header, deflateSync(rows)).length, 1);
  rows[10] = 5;
  assert.throws(() => decode(header, deflateSync(rows)), /filter/);
  header.writeUInt32BE(16384, 0);
  header.writeUInt32BE(16384, 4);
  assert.throws(() => decode(header, valid), /decompressed size limit/);
});

test('dedicated generation and edits accept JPEG bytes even with a PNG preference', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ b64_json: jpeg.toString('base64') }] }));
  for (const references of [[], [image]]) {
    const result = await createImage({ baseUrl: 'http://fixture', model: 'id', apiKey: 'key',
      prompt: 'Paint a cat.', format: 'png', sizeLimit: '1024x1024', references });
    assert.deepEqual(result, jpegImage);
  }
});

test('JPEG dimensions come from the frame header and invalid or unsupported results are rejected', () => {
  const decode = data => generatedImages([imageCall({ result: data.toString('base64'), size: '1x1', output_format: 'png' })]);
  assert.deepEqual(decode(jpeg), [jpegImage]);
  const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(frame > 0);
  const data = Buffer.from(jpeg);
  data[frame + 1] = 0xc2; // Progressive JPEG frame header.
  data.writeUInt16BE(1440, frame + 5);
  data.writeUInt16BE(2560, frame + 7);
  assert.equal(decode(data).length, 1);
  for (const [width, height] of [[2561, 1440], [2560, 1441], [0, 1], [1, 0]]) {
    data.writeUInt16BE(height, frame + 5);
    data.writeUInt16BE(width, frame + 7);
    assert.throws(() => decode(data), /imageWidthLimit/);
  }
  const scan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
  const scanData = scan + 2 + jpeg.readUInt16BE(scan + 2);
  assert.ok(scan > frame && scanData < jpeg.length - 2);
  const duplicate = Buffer.from(jpeg);
  duplicate[scan + 7] = duplicate[scan + 5];
  assert.throws(() => decode(duplicate), /JPEG with a duplicate scan component/);
  for (const invalid of [jpeg.subarray(0, frame + 8), Buffer.from('ffd8ffe00000', 'hex'),
    Buffer.from('ffd8ffc0000b080001000101011100', 'hex'), jpeg.subarray(0, scan), jpeg.subarray(0, -2),
    Buffer.concat([jpeg.subarray(0, scanData), Buffer.from([0xff, 0xd9])]),
    Buffer.concat([jpeg.subarray(0, scan), Buffer.from([0xff, 0xd9])]),
    Buffer.from('ffd8ffda0002ffd9', 'hex'), Buffer.from('GIF89a'), Buffer.from('RIFF0000WEBP')]) {
    assert.throws(() => decode(invalid), /JPEG/);
  }
});

test('generated JPEG and PNG retain the 5 MiB decoded byte limit', () => {
  assert.equal(MAX_IMAGE_BYTES, 5 * 1024 * 1024);
  for (const padded of [Buffer.concat([jpeg, Buffer.alloc(MAX_IMAGE_BYTES - jpeg.length)]),
    pngFixture(1, 1, MAX_IMAGE_BYTES - png.length)]) {
    const decode = data => generatedImages([imageCall({ result: data.toString('base64') })]);
    assert.equal(decode(padded)[0].data.length, MAX_IMAGE_BYTES);
    assert.throws(() => decode(Buffer.concat([padded, Buffer.alloc(1)])), /oversized|MiB/);
  }
});

test('provider generation delivers image-only output and exhausts the daily cap while preserving text replies', async (t) => {
  const f = await fixture(t, (_request, round) => ({ output: round <= 2
    ? [imageCall({ result: (round === 1 ? jpeg : png).toString('base64') })] : [textItem(reply('Daily limit reached.'))] }));
  const policy = new ImageGenerationPolicy({ dailyImageGenLimit: 2 }, ['image_generation']);
  const replier = new ModelReplier(f.model, [], undefined, undefined, false, [], policy);
  for (let index = 0; index < 2; index++) {
    const result = await replier.replyTo({ ...message, channel: `chat-${index}` }, FilterOutcome.Optional);
    assert.equal(result.reply.text, '');
    assert.deepEqual(result.reply.images, [index === 0 ? jpegImage : image]);
    assert.equal(result.reply.channel, `chat-${index}`);
    assert.equal(f.requests[index].max_tool_calls, 1);
    assert.deepEqual(f.requests[index].tools, [{ type: 'image_generation', size: 'auto', output_format: 'jpeg', output_compression: 90 }]);
  }
  const result = await replier.replyTo(message, FilterOutcome.Optional);
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[2].tools, undefined);
  assert.equal(result.reply.images, undefined);
  assert.equal(result.reply.text, 'Daily limit reached.');
});

test('disabling generation removes the hosted tool and keeps ordinary hosted tools available', async (t) => {
  const f = await fixture(t, () => ({ output: [textItem(reply('Hello.'))] }));
  const apiTools = ['image_generation', 'web_search'];
  const policy = new ImageGenerationPolicy({ dailyImageGenLimit: 0 }, apiTools);
  await new ModelReplier(f.model, [], undefined, undefined, false, apiTools, policy).replyTo(message, FilterOutcome.Optional);
  assert.deepEqual(f.requests[0].tools, [{ type: 'web_search' }]);
  assert.equal(f.requests[0].max_tool_calls, 8);
  assert.match(f.requests[0].instructions, /Ignore image generation/);
});

test('text-only responses release quota and formatting repair preserves images without generating again', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const f = await fixture(t, (_request, round) => ({ output: round === 1 ? [textItem(reply('Hello.'))]
    : round === 2 ? [imageCall(), textItem('A cat.')]
      : [textItem(reply('A cat.', { voice: true }))] }));
  const policy = new ImageGenerationPolicy({ dailyImageGenLimit: 1 }, ['image_generation']);
  const replier = new ModelReplier(f.model, [], undefined, undefined, true, [], policy);
  await replier.replyTo(message, FilterOutcome.Optional);
  const result = await replier.replyTo(message, FilterOutcome.Optional);
  assert.deepEqual(result.reply.images, [image]);
  assert.equal(result.reply.voice, undefined);
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[2].tools, undefined);
  assert.equal(await policy.reserve(), undefined);
});

test('images survive local tool rounds without another image call or base64 token inflation', async (t) => {
  const call = { type: 'function_call', call_id: 'local-1', name: 'calculate', arguments: '{}' };
  const f = await fixture(t, (_request, round) => ({ output: round === 1 ? [imageCall(), call] : [textItem(reply())] }));
  let executions = 0;
  const local = { definition: { type: 'function', name: 'calculate', description: 'Calculate', parameters: {}, strict: true },
    execute: async () => { executions++; return 2; } };
  const result = await new ModelReplier(f.model, [local], undefined, undefined, false, ['image_generation']).replyTo(message, FilterOutcome.Optional);
  assert.equal(executions, 1);
  assert.deepEqual(result.reply.images, [image]);
  assert.deepEqual(f.requests[1].tools, [local.definition]);
  assert.ok(f.requests[1].input.some(item => item.type === 'image_generation_call'));
  assert.ok(modelInputTokens([imageCall({ result: 'A'.repeat(1_000_000) })], '') < 4000);
});

test('provider over-generation and incomplete images fail before delivery callbacks', async (t) => {
  for (const output of [[imageCall(), imageCall({ id: 'image-2' })], [imageCall({ status: 'failed' })]]) {
    const f = await fixture(t, () => ({ output }));
    const policy = new ImageGenerationPolicy({ dailyImageGenLimit: 1 }, ['image_generation']);
    await assert.rejects(f.model.generate('Draw a cat', '', undefined, {
      imageGeneration: policy, onImages: () => assert.fail('Invalid images delivered')
    }), /budget|incomplete/);
    assert.equal(await policy.reserve(), undefined);
    assert.equal(f.requests.length, 1);
  }
});

test('ambiguous provider failures consume quota across retries; explicit request rejection refunds it', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(timers, 'setTimeout', async () => {});
  const dir = await directory(t);
  const open = name => new ImageGenerationPolicy({ weeklyImageGenLimit: 1 }, ['image_generation'], 'high', path.join(dir, name));
  const policy = open('ambiguous.json');
  const f = await fixture(t, (_request, round) => round === 1 ? new Response('temporary failure', { status: 503 })
    : { output: [textItem(reply('Daily limit reached.'))] });
  await f.model.generate('Draw a cat', '', undefined, { imageGeneration: policy });
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].tools, undefined);
  assert.equal(await open('ambiguous.json').reserve(), undefined);
  const rejected = open('rejected.json');
  const g = await fixture(t, () => new Response('Unsupported image tool', { status: 400 }));
  await assert.rejects(g.model.generate('Draw a cat', '', undefined, { imageGeneration: rejected }), /HTTP 400/);
  assert.ok(await open('rejected.json').reserve());
});

test('cancellation during a durable reservation refunds the slot before contacting the provider', async t => {
  const file = path.join(await directory(t), 'quota.json');
  const open = () => new ImageGenerationPolicy({ weeklyImageGenLimit: 1 }, ['image_generation'], 'high', file);
  const f = await fixture(t, () => assert.fail('unexpected provider request'));
  const controller = new AbortController();
  const policy = open();
  const reserve = policy.reserve.bind(policy);
  t.mock.method(policy, 'reserve', async () => {
    const slot = await reserve();
    assert.ok(slot);
    controller.abort();
    return slot;
  });
  await assert.rejects(f.model.generate('Draw a cat', '', controller.signal, { imageGeneration: policy }), { name: 'AbortError' });
  assert.equal(f.requests.length, 0);
  assert.ok(await open().reserve());
});

test('WeChat requests original quality for direct and group images and sends captions separately', async (t) => {
  const uploads = [];
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer wechat-token');
    if (url.endsWith('/uploads')) {
      const file = options.body.get('file');
      uploads.push({ name: file.name, type: file.type,
        bytes: Buffer.from(await file.arrayBuffer()) });
      return new Response(JSON.stringify({ id: `source-${uploads.length}`, mediaType: file.type,
        name: file.name, byteLength: file.size, sha256: '0'.repeat(64),
        createdAt: new Date().toISOString() }), { status: 201 });
    }
    assert.ok(url.endsWith('/v1/accounts/wxid_bot/sends'), url);
    assert.match(options.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
    const body = JSON.parse(options.body);
    sends.push(body);
    if (body.kind === 'image') {
      return new Response(JSON.stringify({ id: 'job-1', accountId: 'wxid_bot', kind: 'send',
        threadId: body.threadId, state: 'accepted', reason: null }), { status: 202 });
    }
    return new Response(JSON.stringify({ id: 'send-1', accountId: 'wxid_bot',
      destination: body.threadId, state: 'accepted', errorCode: null,
      createdAt: new Date().toISOString() }));
  });
  const transport = adapter();
  await transport.reply(message, { text: 'A cat.', images: [image], direct: true });
  const quoted = { ...message, quoteTarget: { threadId: message.channel, messageId: '1', serverId: '999' } };
  await transport.reply(quoted, { text: 'Here it is.', images: [jpegImage], quoteMessageId: message.id });
  // The v2 API has no combined image/text send, so the caption is a separate text send.
  assert.deepEqual(sends, [
    { kind: 'image', threadId: message.senderId, sourceId: 'source-1', imageQuality: 'original' },
    { threadId: message.senderId, text: 'A cat.' },
    { kind: 'image', threadId: message.channel, sourceId: 'source-2', imageQuality: 'original' },
    { threadId: message.channel, text: 'Here it is.', quote: { messageId: '1', serverId: '999' } }
  ]);
  assert.deepEqual(uploads.map(item => [item.name, item.type]),
    [['generated.png', 'image/png'], ['generated.jpg', 'image/jpeg']]);
  assert.ok(uploads[0].bytes.equals(png));
  assert.ok(uploads[1].bytes.equals(jpeg));
  // Images cannot be mixed with synthesized voice audio.
  await assert.rejects(transport.reply(message, { images: [image], audio: { data: Buffer.from('ID3'),
    filename: 'voice.mp3', mimeType: 'audio/mpeg' } }), /voice audio/);
});

test('WeChat validates attachments before staging and never retries an uncertain send', async (t) => {
  const urls = [];
  const transport = adapter();
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    if (urls.length === 1) { throw new Error('connection lost'); }
    return new Response(JSON.stringify({ id: 'send-1', accountId: 'wxid_bot',
      destination: message.channel, state: 'accepted', errorCode: null,
      createdAt: new Date().toISOString() }));
  });
  await assert.rejects(transport.reply(message, { text: '', images: [image, { ...image, data: Buffer.from('invalid') }] }),
    /Only PNG, JPEG, GIF, and WebP/);
  await assert.rejects(transport.reply(message, { text: '', images: [{ ...image, mimeType: 'image/jpeg' }] }), /MIME/);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(transport.reply(message, { text: '', images: [image] }, cancelled.signal), { name: 'AbortError' });
  assert.equal(urls.length, 0);
  await assert.rejects(transport.reply(message, { text: '', images: [image] }), /connection lost/);
  assert.equal(urls.length, 1);
  await transport.reply(message, { text: 'A later reply.' });
  assert.equal(urls.length, 2);
});

test('pipeline wiring allows image requests through model filters and records only confirmed delivery', async (t) => {
  t.mock.method(console, 'log', () => {});
  const dir = await directory(t);
  const f = await fixture(t, request => ({ output: request.reasoning?.effort === 'none'
    ? [textItem('allowed')] : [imageCall(), textItem(reply(''))] }));
  let delivered = false;
  registerMessager('image-fixture', () => ({ name: 'fixture', start() {}, reply: async (_message, outgoing) => {
    assert.deepEqual(outgoing.images, [image]);
    assert.equal((await server.memory.load('conversation')).replies.length, 0);
    const [cached] = await server.images.forConversation('conversation').list();
    assert.equal(cached.origin, 'generated');
    assert.equal(cached.deliveryStatus, 'pending');
    delivered = true;
  } }));
  const server = new ChatServer({ chats: [{ messager: { name: 'image-fixture', replier: 'fixture/chat', localTools: [],
    imageWidthLimit: 1536, imageHeightLimit: 1024,
    apiTools: ['image_generation'] }, filters: [{ type: 'model', model: 'fixture/chat' }] }] }, dir);
  await server.memory.start();
  t.after(() => server.memory.close());
  const [chat] = server.buildChats(f.models);
  assert.equal(await server.handleMessage({ chat, memoryKey: 'conversation', selfRevision: 0 }, message, 0), true);
  assert.equal(delivered, true);
  assert.match(f.requests[0].instructions, /Generating and editing images are supported/);
  assert.equal(f.requests[0].tools, undefined);
  assert.equal(f.requests[1].tools[0].size, 'auto');
  assert.match(f.requests[1].instructions, /maximum dimensions are 1536x1024 pixels/);
  const memory = await server.memory.load('conversation');
  assert.equal(memory.replies[0].text, '[Generated 1 image(s)]');
  assert.ok(!JSON.stringify(memory).includes(png.toString('base64')));
  const [cached] = await server.images.forConversation('conversation').list();
  assert.equal(cached.deliveryStatus, 'sent');
  assert.deepEqual(memory.replies[0].imageIds, [cached.id]);
  assert.equal((await server.images.forConversation('conversation').get(cached.id)).dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  const [file] = await fs.readdir(path.join(dir, 'image-generation'));
  assert.match(file, /^[a-f0-9]{64}\.usage\.json$/);
  const usage = JSON.parse(await fs.readFile(path.join(dir, 'image-generation', file), 'utf8'));
  assert.equal(usage.days.reduce((sum, count) => sum + count, 0), 1);
});

test('failed image uploads remain cached after restart for inspection without resending or regenerating', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const dir = await directory(t);
  let id;
  const f = await fixture(t, (request, round) => {
    if (round === 1) {
      return { output: [imageCall(), textItem(reply())] };
    }
    if (round === 2) {
      const snapshot = JSON.parse(request.input[0].content);
      const [cached] = snapshot.cachedImages;
      id = cached.id;
      assert.equal(cached.origin, 'generated');
      assert.equal(cached.deliveryStatus, 'failed');
      assert.equal(cached.senderId, 'assistant');
      return { output: [{ type: 'function_call', call_id: 'inspect-generated', name: 'read_image',
        arguments: JSON.stringify({ imageId: id }) }] };
    }
    const parts = request.input.at(-1).content;
    const label = JSON.parse(parts[0].text);
    assert.equal(label.origin, 'generated');
    assert.equal(label.deliveryStatus, 'failed');
    assert.equal(parts.at(-1).image_url, `data:image/png;base64,${png.toString('base64')}`);
    return { output: [textItem(reply('It depicts a cat.'))] };
  });
  let sends = 0;
  let imageUploads = 0;
  registerMessager('image-cache-failure', () => ({ name: 'fixture', start() {}, reply: async (_source, outgoing) => {
    sends++;
    if (outgoing.images?.length) {
      imageUploads++;
      throw new Error('Image upload connection lost');
    }
  } }));
  const options = { chats: [{ messager: { name: 'image-cache-failure', replier: 'fixture/chat',
    localTools: ['read_image'], apiTools: ['image_generation'], dailyImageGenLimit: 1 }, filters: [] }] };
  const server = new ChatServer(options, dir);
  const [chat] = server.buildChats(f.models);
  assert.equal(await server.handleMessage({ chat, memoryKey: 'conversation', selfRevision: 0 }, message, 0), false);
  assert.equal((await server.memory.load('conversation')).replies.length, 0);
  await server.close();
  const restarted = new ChatServer(options, dir);
  t.after(() => restarted.close());
  const [newChat] = restarted.buildChats(f.models);
  const followUp = { ...message, id: 'message:2', text: 'Describe the generated image.' };
  assert.equal(await restarted.handleMessage({ chat: newChat, memoryKey: 'conversation', selfRevision: 0 }, followUp, 0), true);
  assert.equal(imageUploads, 1);
  assert.equal(sends, 2);
  assert.equal(f.requests.length, 3);
  assert.equal((await restarted.images.forConversation('conversation').get(id)).deliveryStatus, 'failed');
  assert.ok(!f.requests[1].tools.some(tool => tool.type === 'image_generation'));
});

test('cache and delivery-status write failures are logged without blocking or repeating successful delivery', async t => {
  t.mock.method(console, 'log', () => {});
  const warnings = t.mock.method(console, 'warn', () => {});
  const dir = await directory(t);
  for (const method of ['saveGenerated', 'recordGeneratedDelivery']) {
    const server = new ChatServer({ chats: [] }, dir);
    await server.memory.start();
    t.after(() => server.close());
    t.mock.method(server.images, method, async () => { throw new Error('Cache disk full'); });
    let sends = 0;
    const chat = { name: 'fixture', filters: [], replierModel: 'fixture/model',
      replier: { replyTo: async () => ({ reply: { text: '', images: [image] }, memoryUpdates: { notes: [], forget: [] } }) },
      messager: { name: 'fixture', reply: async () => { sends++; } } };
    assert.equal(await server.handleMessage({ chat, memoryKey: method, selfRevision: 0 }, message, 0), true);
    assert.equal(sends, 1);
    assert.equal((await server.memory.load(method)).replies.length, 1);
    if (method === 'recordGeneratedDelivery') {
      assert.equal((await server.images.forConversation(method).list())[0].deliveryStatus, 'pending');
    }
  }
  assert.equal(warnings.mock.callCount(), 2);
});

test('completed images are cached before a formatting repair and survive an irreparable reply', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const dir = await directory(t);
  const f = await fixture(t, async (_request, round) => {
    if (round === 1) {
      return { output: [imageCall(), textItem('A cat.')] };
    }
    const [cached] = await server.images.forConversation('conversation').list();
    assert.equal(cached.origin, 'generated');
    assert.equal(cached.deliveryStatus, 'pending');
    return { output: [textItem('Still not valid JSON.')] };
  });
  registerMessager('image-format-failure', () => ({ name: 'fixture', start() {}, reply() {
    assert.fail('An irreparable reply must not be sent.');
  } }));
  const server = new ChatServer({ chats: [{ messager: { name: 'image-format-failure', replier: 'fixture/chat',
    localTools: [], apiTools: ['image_generation'] }, filters: [] }] }, dir);
  await server.memory.start();
  t.after(() => server.close());
  const [chat] = server.buildChats(f.models);
  await assert.rejects(server.handleMessage({ chat, memoryKey: 'conversation', selfRevision: 0 }, message, 0), /invalid JSON/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].tools, undefined);
  const [cached] = await server.images.forConversation('conversation').list();
  assert.equal(cached.deliveryStatus, 'pending');
  assert.equal((await server.images.forConversation('conversation').get(cached.id)).dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal((await server.memory.load('conversation')).replies.length, 0);
});

test('a later model-round failure reuses the completed image and caches it only once', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(timers, 'setTimeout', async () => {});
  const dir = await directory(t);
  const f = await fixture(t, (_request, round) => {
    if (round === 1) {
      return { output: [imageCall(), { type: 'function_call', call_id: 'local-1', name: 'fixture_tool', arguments: '{}' }] };
    }
    return round === 2 ? new Response('Temporary failure', { status: 503 }) : { output: [textItem(reply())] };
  });
  const server = new ChatServer({ chats: [] }, dir);
  await server.memory.start();
  t.after(() => server.close());
  const policy = new ImageGenerationPolicy({ dailyImageGenLimit: 2 }, ['image_generation']);
  const local = { definition: { type: 'function', name: 'fixture_tool', description: 'Fixture', parameters: {}, strict: true },
    execute: async () => {
      assert.equal((await server.images.forConversation('conversation').list()).length, 1);
      return 2;
    } };
  let sends = 0;
  const chat = { name: 'fixture', filters: [], replierModel: 'fixture/chat',
    replier: new ModelReplier(f.model, [local], undefined, undefined, false, [], policy),
    messager: { name: 'fixture', reply: async (_source, outgoing) => {
      sends++;
      assert.deepEqual(outgoing.images, [image]);
    } } };
  assert.equal(await server.handleMessage({ chat, memoryKey: 'conversation', selfRevision: 0 }, message, 0), true);
  assert.equal(sends, 1);
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests[2].tools.every(tool => tool.type !== 'image_generation'));
  assert.match(f.requests[2].instructions, /already generated/);
  assert.equal(f.requests[2].input.filter(item => item.type === 'image_generation_call').length, 1);
  const remaining = await policy.reserve();
  assert.ok(remaining);
  await remaining.finish(1);
  assert.equal(await policy.reserve(), undefined);
  const cached = await server.images.forConversation('conversation').list();
  assert.equal(cached.length, 1);
  assert.equal(cached[0].deliveryStatus, 'sent');
  assert.deepEqual((await server.memory.load('conversation')).replies[0].imageIds, [cached[0].id]);
});

test('server restart preserves the shared quota, isolates pipelines and ignores legacy quota files', async t => {
  t.mock.method(console, 'log', () => {});
  const dir = await directory(t);
  const legacyPath = path.join(dir, 'image-generation', 'chat-1.json');
  await fs.mkdir(path.dirname(legacyPath));
  await fs.writeFile(legacyPath, '{invalid');
  const f = await fixture(t, request => ({ output: request.tools?.some(tool => tool.type === 'image_generation')
    ? [imageCall()] : [textItem(reply('Image limit reached.'))] }));
  let uploads = 0;
  registerMessager('memory-quota-fixture', () => ({ name: 'fixture', start() {}, reply: async (_source, outgoing) => {
    if (outgoing.images?.length) { uploads++; }
  } }));
  const options = { chats: [{ messager: { name: 'memory-quota-fixture', replier: 'fixture/chat',
    apiTools: ['image_generation'], dailyImageGenLimit: 1, localTools: [] }, filters: [] }] };
  const server = new ChatServer(options, dir);
  await server.memory.start();
  t.after(() => server.close());
  const [chat] = server.buildChats(f.models);
  assert.equal(await server.handleMessage({ chat, memoryKey: 'first', selfRevision: 0 }, message, 0), true);
  assert.equal(await server.handleMessage({ chat, memoryKey: 'second', selfRevision: 0 }, message, 0), true);
  assert.equal(uploads, 1);
  assert.equal(f.requests[1].tools, undefined);
  await server.close();
  const restarted = new ChatServer({ chats: [...options.chats, ...options.chats] }, dir);
  await restarted.memory.start();
  t.after(() => restarted.close());
  const [newChat, otherChat] = restarted.buildChats(f.models);
  assert.equal(await restarted.handleMessage({ chat: newChat, memoryKey: 'third', selfRevision: 0 }, message, 0), true);
  assert.equal(uploads, 1);
  assert.equal(f.requests[2].tools, undefined);
  assert.equal(await restarted.handleMessage({ chat: otherChat, memoryKey: 'fourth', selfRevision: 0 }, message, 0), true);
  assert.equal(uploads, 2);
  assert.ok(f.requests[3].tools.some(tool => tool.type === 'image_generation'));
  assert.equal(await fs.readFile(legacyPath, 'utf8'), '{invalid');
  const files = await fs.readdir(path.dirname(legacyPath));
  assert.equal(files.filter(name => /^[a-f0-9]{64}\.usage\.json$/.test(name)).length, 2);
  assert.equal(files.length, 3);
});

test('reordering or inserting messagers preserves usage for each account and chat route', async t => {
  const dir = await directory(t);
  registerMessager('quota-routing', () => ({ name: 'fixture', start() {}, reply() {} }));
  const chat = (accountId, chatIds) => ({ messager: { name: 'quota-routing', replier: 'fixture/chat',
    apiTools: ['image_generation'], weeklyImageGenLimit: 1, localTools: [], options: { accountId, chatIds } }, filters: [] });
  function policies(chats) {
    const server = new ChatServer({ chats }, dir);
    t.after(() => server.close());
    return server.buildChats({ get: () => ({}) }).map(c => c.replier.imageGeneration);
  }
  const [first] = policies([chat('A', ['x', 'y']), chat('B')]);
  await (await first.reserve()).finish(1);
  const [other, inserted, original] = policies([chat('B'), chat('A', ['z']), chat('A', ['y', 'x', 'x'])]);
  assert.equal(await original.reserve(), undefined);
  assert.ok(await other.reserve());
  assert.ok(await inserted.reserve());
});

test('WeChat quota follows the selected daemon account and refunds stay with the original account', async t => {
  const dir = await directory(t);
  registerMessager('quota-wechat', options => new WechatMessagerAdapter('fixture', options));
  const build = options => {
    const server = new ChatServer({ chats: [{ messager: { name: 'quota-wechat', replier: 'fixture/chat',
      apiTools: ['image_generation'], weeklyImageGenLimit: 1, localTools: [], options }, filters: [] }] }, dir);
    t.after(() => server.close());
    return server.buildChats({ get: () => ({}) })[0];
  };
  const auto = build({});
  auto.messager.account = 'A';
  const original = await auto.replier.imageGeneration.reserve();
  const explicit = build({ baseUrl: 'http://127.0.0.1:6174/v1/', accountId: 'A', timeoutMs: 5000 });
  assert.equal(await explicit.replier.imageGeneration.reserve(), undefined);
  auto.messager.account = 'B';
  await (await auto.replier.imageGeneration.reserve()).finish(1);
  await original.finish(0);
  assert.equal(await auto.replier.imageGeneration.reserve(), undefined);
  assert.ok(await explicit.replier.imageGeneration.reserve());
  const other = build({ baseUrl: 'http://127.0.0.1:6175', accountId: 'B' });
  assert.ok(await other.replier.imageGeneration.reserve());
});

test('confirmed memory links older generated images after their labels leave the prompt and after restart', async t => {
  t.mock.method(console, 'log', () => {});
  const dir = await directory(t);
  const server = new ChatServer({ chats: [] }, dir);
  await server.memory.start();
  let sends = 0;
  const chat = { name: 'fixture', memoryTokenLimit: 4000, filters: [], replierModel: 'fixture/model',
    replier: { replyTo: async source => ({ reply: { text: source.text, images: [image] }, memoryUpdates: { notes: [], forget: [] } }) },
    messager: { name: 'fixture', reply: async () => { sends++; } } };
  for (let index = 0; index < 12; index++) {
    assert.equal(await server.handleMessage({ chat, memoryKey: 'conversation', selfRevision: 0 }, {
      ...message, id: `message:${index}`, text: `Cat ${index}.`
    }, 0), true);
  }
  await server.close();
  const restarted = new ChatServer({ chats: [] }, dir);
  t.after(() => restarted.close());
  const access = restarted.images.forConversation('conversation');
  const memory = await restarted.memory.load('conversation', 4000);
  const snapshot = JSON.parse(await createConversationInput({ ...message, text: 'Describe the first cat.', imageAccess: access, memory }));
  assert.equal(snapshot.memory.replies.length, 12);
  const [, , caption, { imageIds }] = snapshot.memory.replies[0];
  assert.equal(caption, '[Generated 1 image(s)] Cat 0.');
  assert.equal(imageIds.length, 1);
  assert.ok(!snapshot.cachedImages.some(image => image.id === imageIds[0]));
  const result = await new ToolRunner([new ReadImageTool(access)])
    .execute('read_image', JSON.stringify({ imageId: imageIds[0] }));
  assert.equal(result.images[0].dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(result.images[0].deliveryStatus, 'sent');
  assert.equal(sends, 12);
});
