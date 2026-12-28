const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const timers = require('node:timers/promises');
const { LOW_CONTEXT } = require('../src/context-limits');
const { modelInputTokens } = require('../src/models/input-budget');
const { loadConfig } = require('../src/config');
const { ChatServer, registerMessager } = require('../src/server');
const { ImageGenerationPolicy } = require('../src/models/image-generation');
const { createImage } = require('../src/models/images-client');
const { reportError } = require('../src/models/cli-support');
const { ModelRegistry } = require('../src/models/runtime');
const { runTestImageGen, runTestImageEdit } = require('../src/models/test-image');
const credentials = require('../src/models/credentials');
const store = require('../src/models/model-store');
const { GenerateImageTool } = require('../src/tools/generate-image');

const { pngChunk, pngFixture } = require('./png-fixture.cjs');
const bytes = pngFixture();
const png = bytes.toString('base64');
const image = { data: bytes, mimeType: 'image/png', filename: 'generated.png' };
const imageGen = { type: 'model', model: 'art/image-id' };
const imageResponse = () => Response.json({ data: [{ b64_json: png }] });
const call = (ids, id = '1') => ({ type: 'function_call', call_id: id, name: 'image_generation',
  arguments: JSON.stringify({ prompt: 'Paint a cat.', imageIds: ids }) });
const reply = JSON.stringify({ reply: true, text: '', memoryUpdates: { notes: [], forget: [] } });
const message = { id: 'msg', text: 'Draw a cat.', senderId: 'friend', timestamp: new Date().toISOString() };

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-image-model-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.method(store, 'loadModels', async () => ({ providers: [
    { provider: 'chat', baseUrl: 'http://chat.fixture/v1', models: [{ name: 'chat', id: 'chat' }] },
    { provider: 'art', baseUrl: 'http://art.fixture/v1/', models: [{ name: 'alias', id: 'image-id' }] }
  ] }));
  t.mock.method(credentials, 'getModelApiKey', async name => name + '-key');
  const args = ['--config_dir', dir, '--provider', 'art', '--name', 'alias'];
  return { dir, args };
}

/** Exercise a real converter process without requiring an installed image utility. */
async function imageConverter(dir, result = pngFixture(3, 1)) {
  const script = path.join(dir, 'convert image.cjs');
  const record = path.join(dir, 'converted.jsonl');
  const quote = value => process.platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(script, `
    const fs = require('node:fs');
    const [, , input, output, mode] = process.argv;
    const size = fs.statSync(input).size;
    fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ input, output, size, cwd: process.cwd() }) + '\\n');
    if (mode === 'fail') process.exit(7);
    if (mode === 'missing') process.exit(0);
    fs.writeFileSync(output, mode === 'invalid' ? 'invalid' : Buffer.from('${result.toString('base64')}', 'base64'));
    if (mode === 'large') fs.truncateSync(output, 5 * 1024 * 1024 + 1);
  `);
  return {
    command: `${quote(process.execPath)} ${quote(script)} {input} {output}`,
    runs: async () => (await fs.readFile(record, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  };
}

test('image model configuration validates model references, tool selection and edit limits', async t => {
  const { dir } = await fixture(t);
  const load = async (imageGen, fields = {}) => {
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify({ chats: [{
      messager: { name: 'wechat', replier: 'chat/chat', ...fields }, imageGen
    }] }));
    return (await loadConfig(dir)).values.chats[0];
  };
  const fields = { localTools: [{ type: 'image_generation' }] };
  assert.equal((await load(imageGen)).imageGen.maxEditRefs, undefined);
  assert.equal((await load(undefined, { apiTools: ['image_generation'] })).imageGen, undefined);
  for (const maxEditRefs of [0, 1, 20]) {
    const config = await load({ ...imageGen, maxEditRefs }, fields);
    assert.deepEqual(config.imageGen, { ...imageGen, maxEditRefs, randomSeed: false, preferredFormat: undefined, imageConversionCmd: undefined });
    assert.deepEqual(config.messager.localTools, ['image_generation']);
  }
  for (const maxEditRefs of [-1, 0.5, '1', null, false, 2 ** 53]) {
    await assert.rejects(load({ ...imageGen, maxEditRefs }), /imageGen\.maxEditRefs/);
  }
  for (const preferredFormat of ['png', 'jpeg']) {
    assert.equal((await load({ ...imageGen, preferredFormat })).imageGen.preferredFormat, preferredFormat);
  }
  for (const randomSeed of [true, false]) {
    assert.equal((await load({ ...imageGen, randomSeed })).imageGen.randomSeed, randomSeed);
  }
  for (const randomSeed of ['true', null, 1]) {
    await assert.rejects(load({ ...imageGen, randomSeed }), /imageGen\.randomSeed/);
  }
  for (const preferredFormat of ['jpg', 'PNG', 'webp', '', null, false, 0]) {
    await assert.rejects(load({ ...imageGen, preferredFormat }), /imageGen\.preferredFormat/);
  }
  const cmd = 'convert {input} {output}';
  assert.equal((await load({ ...imageGen, imageConversionCmd: cmd })).imageGen.imageConversionCmd, cmd);
  for (const imageConversionCmd of ['', 'convert {input}', 'convert {output}', 0, null]) {
    await assert.rejects(load({ ...imageGen, imageConversionCmd }), /imageGen\.imageConversionCmd/);
  }
  for (const invalid of [null, 'art/image-id', {}, { type: 'model' }, { ...imageGen, type: 'hosted' }, { ...imageGen, model: 'bad' }]) {
    await assert.rejects(load(invalid), /chats\[0\]\.imageGen/);
  }
  for (const legacy of [{ imageGenModel: 'art/image-id' }, { maxImageEditRefs: 0 }]) {
    await assert.rejects(load(undefined, legacy), /chat-level imageGen/);
  }
  await assert.rejects(load(undefined, fields), /imageGen is required/);
  await assert.rejects(load(undefined, { localTools: ['image_generation'] }), /imageGen is required/);
  for (const disabled of [{ dailyImageGenLimit: 0 }, { weeklyImageGenLimit: 0 }, { localTools: [] }]) {
    const policy = new ImageGenerationPolicy({ imageGen, ...fields, ...disabled }, ['image_generation']);
    assert.equal(policy.enabled, false);
    assert.deepEqual(policy.tools([{ type: 'image_generation' }]), []);
  }
});

test('the local image tool sends the configured format preference for both generation and editing', async t => {
  const { dir } = await fixture(t);
  const models = await ModelRegistry.load(dir, [imageGen.model]);
  const model = models.getImageModel(imageGen.model);
  const source = { imageAccess: { get: async () => ({ dataUrl: 'data:image/png;base64,' + png }) } };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    requests.push(body);
    return imageResponse();
  });
  for (const preferredFormat of [undefined, 'png', 'jpeg']) {
    const policy = new ImageGenerationPolicy({ imageGen: { ...imageGen, preferredFormat } });
    for (const imageIds of [[], ['source']]) {
      const tool = new GenerateImageTool(model, policy, source);
      assert.deepEqual((await tool.execute({ prompt: 'Paint', imageIds })).image, image);
    }
    const generation = JSON.parse(requests.shift());
    const edit = requests.shift();
    assert.equal(generation.output_format, preferredFormat);
    assert.equal(edit.get('output_format'), preferredFormat ?? null);
    assert.equal(generation.output_compression, preferredFormat === 'jpeg' ? 90 : undefined);
    assert.equal(edit.get('output_compression'), preferredFormat === 'jpeg' ? '90' : null);
  }
});

test('dedicated models only send a fresh seed per request when enabled', async t => {
  const { dir } = await fixture(t);
  const model = (await ModelRegistry.load(dir, [imageGen.model])).getImageModel(imageGen.model);
  const source = { imageAccess: { get: async () => ({ dataUrl: 'data:image/png;base64,' + png }) } };
  const seeds = [];
  let nextSeed = 0;
  t.mock.method(require('node:crypto'), 'randomInt', () => nextSeed++);
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    seeds.push(typeof body === 'string' ? JSON.parse(body).seed : body.get('seed'));
    return imageResponse();
  });
  for (const randomSeed of [undefined, false, true]) {
    const tool = new GenerateImageTool(model, new ImageGenerationPolicy({ imageGen: { ...imageGen, randomSeed } }));
    for (const imageIds of [[], ['source'], []]) {
      await tool.forMessage(source).execute({ prompt: 'Paint', imageIds });
    }
  }
  assert.deepEqual(seeds, [undefined, null, undefined, undefined, null, undefined, 0, '1', 2]);
});

test('local image generation uses the separate provider once, caches before retry and delivers one image', async t => {
  const { dir } = await fixture(t);
  t.mock.method(timers, 'setTimeout', async () => {});
  const requests = [];
  const images = [];
  const sent = [];
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(String(line)));
  registerMessager('image-model', () => ({ name: 'image-model', start() {}, close() {},
    reply: async (_, outgoing) => sent.push(outgoing) }));
  const server = new ChatServer({ chats: [{ messager: { name: 'image-model', replier: 'chat/chat',
    apiTools: ['image_generation'], dailyImageGenLimit: 1 },
  imageGen: { ...imageGen, maxEditRefs: 0 },
  filters: [{ type: 'model', model: 'chat/chat' }] }] }, dir);
  t.after(() => server.close());
  await server.start();
  const [chat] = server.started;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const request = JSON.parse(options.body);
    if (url === 'http://art.fixture/v1/images/generations') {
      images.push({ request, headers: options.headers });
      return imageResponse();
    }
    assert.equal(url, 'http://chat.fixture/v1/responses');
    requests.push(request);
    if (requests.length === 1) {
      return Response.json({ output_text: 'allowed', output: [] });
    }
    if (requests.length === 2) {
      return Response.json({ output: [call(undefined), call(undefined, '2')] });
    }
    if (requests.length === 3) {
      assert.equal((await server.images.forConversation('scope').list()).length, 1);
      return new Response('retry', { status: 503 });
    }
    return Response.json({ output_text: reply, output: [] });
  });
  await server.handleMessage({ chat, memoryKey: 'scope', selfRevision: 0 }, message, 0);
  assert.match(requests[0].instructions, /Ignore image editing/);
  assert.ok(!requests[0].tools?.some(tool => tool.name === 'image_generation'));
  assert.match(requests[1].instructions, /Editing is disabled/);
  assert.match(requests[1].instructions, /send at most one image per chat snapshot.*call image_generation only once/);
  assert.equal(requests[1].tools.some(tool => tool.type === 'image_generation'), false);
  const tool = requests[1].tools.find(tool => tool.name === 'image_generation');
  assert.equal(tool.type, 'function');
  assert.deepEqual(tool.parameters.required, ['prompt']);
  assert.equal(images.length, 1);
  assert.equal(images[0].headers.Authorization, 'Bearer art-key');
  assert.deepEqual(images[0].request, { model: 'image-id', prompt: 'Paint a cat.', n: 1, size: 'auto' });
  assert.equal(requests.length, 4);
  const results = requests[2].input.filter(item => item.type === 'function_call_output').map(item => JSON.parse(item.output));
  assert.deepEqual(results.map(result => result.ok), [true, false]);
  assert.match(results[1].error, /already made for this reply/);
  assert.match(warnings.join('\n'), /image_generation call=2 .*failed stage=already-attempted request=none/);
  assert.match(requests[3].instructions, /already generated/);
  assert.ok(requests.slice(2).every(r => !r.tools?.some(tool => tool.name === 'image_generation')));
  assert.ok(!JSON.stringify(requests).includes(png));
  assert.deepEqual(sent.map(m => m.images), [[image]]);
  assert.equal((await server.images.forConversation('scope').list())[0].deliveryStatus, 'sent');
  assert.equal(await chat.replier.imageGeneration.reserve(), undefined);
});

test('image diagnostics distinguish no call, local rejection and provider outcomes without logging payloads', async t => {
  const { dir } = await fixture(t);
  const lines = [];
  for (const level of ['log', 'warn']) {
    t.mock.method(console, level, line => lines.push(String(line)));
  }
  registerMessager('image-log', () => ({ name: 'image-log', start() {}, close() {}, reply() {} }));
  const server = new ChatServer({ chats: [{ messager: { name: 'image-log', replier: 'chat/chat',
    localTools: ['image_generation'], dailyImageGenLimit: 3 }, imageGen, filters: [] }] }, dir, true);
  t.after(() => server.close());
  await server.start();
  const [chat] = server.started;
  const replies = [];
  const responses = [
    () => new Response('private response', { status: 400 }),
    () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('private host'), { code: 'UND_ERR_SOCKET' }) }); },
    () => Response.json({ data: [{ b64_json: pngFixture(1, 2048).toString('base64') }] }),
    imageResponse
  ];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/responses')) {
      return Response.json(replies.shift());
    }
    return responses.shift()();
  });
  async function run(...calls) {
    if (calls.length) {
      replies.push({ output: calls });
    }
    replies.push({ output: [], output_text: JSON.stringify({ reply: true, text: 'private reply',
      memoryUpdates: { notes: [], forget: [] } }) });
    await server.handleMessage({ chat, memoryKey: 'scope', selfRevision: 0 }, message, 0);
  }
  await run();
  await run({ ...call([]), arguments: '{"prompt":"private prompt" oops}' }, call(undefined, '2'), call(['private ref'], '3'));
  await run(call([]), call([], '2'));
  await run(call([]));
  await run(call([]));
  await run(call([]));
  await run(call([]));
  await server.close();
  assert.equal(responses.length, 0);
  const verbose = await fs.readFile(path.join(dir, 'chatserver-verbose.log'), 'utf8');
  for (const output of [lines.join('\n'), verbose]) {
    assert.match(output, /image_generation calls=0 request=none/);
    assert.match(output, /stage=invalid-json request=none/);
    assert.match(output, /stage=missing-image-ids request=none/);
    assert.match(output, /operation=edit refs=1 failed stage=reference-lookup request=none/);
    assert.match(output, /stage=http elapsedMs=\d+ http=400/);
    assert.match(output, /call=2 .*stage=already-attempted request=none/);
    assert.match(output, /stage=network .*cause=UND_ERR_SOCKET/);
    assert.match(output, /stage=dimensions .*http=200 size=1x2048/);
    assert.match(output, new RegExp('operation=generate refs=0 completed elapsedMs=\\d+ http=200 size=1x1 bytes=' + bytes.length));
    assert.match(output, /stage=quota request=none/);
    assert.equal(output.match(/request=started/g).length, 4);
    assert.doesNotMatch(output, /private|Paint a cat|art-key|chat-key|fixture\/v1/);
    assert.ok(!output.includes(png));
  }
});

test('completed local generation survives pruning even when the original request fills the budget', async t => {
  const { dir } = await fixture(t);
  const policy = new ImageGenerationPolicy({ imageGen });
  const generateImage = t.mock.fn(async () => image);
  const tool = new GenerateImageTool({ generateImage }, policy);
  const input = [{ role: 'user', content: 'Draw a cat.' }];
  const instructions = 'If the tool is unavailable, say so.';
  const limit = modelInputTokens(input, instructions, [tool.definition]);
  const models = await ModelRegistry.load(dir, ['chat/chat'], { ...LOW_CONTEXT, modelInputTokens: limit });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(JSON.parse(options.body));
    return requests.length === 1 ? Response.json({ output: [{ ...call([]),
      arguments: JSON.stringify({ prompt: ' red'.repeat(500), imageIds: [] }) }] })
      : Response.json({ output_text: reply, output: [] });
  });
  const delivered = [];
  await models.get('chat/chat').generate(input, instructions, undefined, {
    localTools: [tool], imageGeneration: policy, onImages: images => delivered.push(...images)
  });
  assert.equal(generateImage.mock.callCount(), 1);
  assert.deepEqual(delivered, [image]);
  assert.equal(requests.length, 2);
  const final = requests[1];
  assert.ok(!final.input.some(item => item.type === 'function_call_output'));
  assert.match(final.instructions, /already generated/);
  assert.ok(modelInputTokens(final.input, final.instructions, final.tools) <= limit);
  assert.equal(final.tools, undefined);
});

test('edit tool resolves ordered conversation IDs without read_image and uploads only selected bytes', async t => {
  const { dir } = await fixture(t);
  const converter = await imageConverter(dir);
  const models = await ModelRegistry.load(dir, ['chat/chat', 'art/image-id']);
  const sent = [];
  registerMessager('edit-model', () => ({ name: 'edit-model', reply: async (_, outgoing) => sent.push(outgoing) }));
  const server = new ChatServer({ chats: [{ messager: { name: 'edit-model', replier: 'chat/chat',
    localTools: ['image_generation'] }, imageGen: { ...imageGen, maxEditRefs: 2, imageConversionCmd: converter.command }, filters: [] }] }, dir);
  t.after(() => server.close());
  await server.memory.start();
  const [chat] = server.buildChats(models);
  const second = pngFixture(2, 1);
  const [a, b] = await server.images.saveGenerated('scope', [image, { ...image, data: second }]);
  const requests = [];
  const edits = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/responses')) {
      requests.push(JSON.parse(options.body));
      return requests.length === 1 ? Response.json({ output: [call([b, a])] }) : Response.json({ output: [], output_text: reply });
    }
    edits.push({ url, options });
    return imageResponse();
  });
  await server.handleMessage({ chat, memoryKey: 'scope', selfRevision: 0 }, message, 0);
  assert.equal(requests[0].tools[0].parameters.properties.imageIds.maxItems, 2);
  assert.equal(requests[0].store, false);
  assert.equal(requests[1].tools, undefined);
  assert.equal(requests[1].store, false);
  assert.ok(requests[1].input.some(item => item.type === 'function_call_output'));
  assert.ok(JSON.stringify(requests[0].input).includes(b));
  assert.equal(edits.length, 1);
  assert.equal(edits[0].url, 'http://art.fixture/v1/images/edits');
  const { body, headers } = edits[0].options;
  assert.equal(headers['Content-Type'], undefined);
  assert.equal(headers.Authorization, 'Bearer art-key');
  assert.equal(body.get('model'), 'image-id');
  assert.equal(body.get('prompt'), 'Paint a cat.');
  assert.equal(body.has('output_format'), false);
  assert.equal(body.has('output_compression'), false);
  const files = body.getAll('image[]');
  assert.deepEqual(await Promise.all(files.map(async file => Buffer.from(await file.arrayBuffer()))), [second, bytes]);
  assert.ok(!JSON.stringify(requests).includes(png));
  const converted = pngFixture(3, 1);
  assert.deepEqual(sent[0].images, [{ ...image, data: converted }]);
  assert.equal((await converter.runs()).length, 1);
  const cache = server.images.forConversation('scope');
  const cached = (await cache.list()).find(entry => entry.deliveryStatus === 'sent');
  assert.equal((await cache.get(cached.id)).dataUrl, 'data:image/png;base64,' + converted.toString('base64'));
});

test('edit-only cache access reuses filter downloads without enabling filter lookup tools', async t => {
  const { dir } = await fixture(t);
  registerMessager('edit-filter', () => ({ name: 'edit-filter', reply: async () => {} }));
  const server = new ChatServer({ chats: [{
    messager: { name: 'edit-filter', replier: 'chat/chat', localTools: ['image_generation'] },
    imageGen, filters: [{ type: 'model', model: 'chat/chat' }]
  }] }, dir);
  t.after(() => server.close());
  await server.memory.start();
  const [chat] = server.buildChats(await ModelRegistry.load(dir, ['chat/chat', 'art/image-id']));
  const requests = [];
  const edits = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/edits')) {
      edits.push(options.body);
      return imageResponse();
    }
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) {
      return Response.json({ output_text: 'allowed', output: [] });
    }
    return requests.length === 2 ? Response.json({ output: [call(['source'])] }) : Response.json({ output: [], output_text: reply });
  });
  let downloads = 0;
  const source = { id: 'source', load: async () => {
    downloads++;
    return 'data:image/png;base64,' + png;
  } };
  await server.handleMessage({ chat, memoryKey: 'scope', selfRevision: 0 }, { ...message, images: [source] }, 0);
  assert.equal(downloads, 1);
  assert.equal(requests[0].tools, undefined);
  assert.deepEqual(requests[1].tools.map(tool => tool.name), ['image_generation']);
  assert.equal(edits.length, 1);
  assert.deepEqual(Buffer.from(await edits[0].get('image').arrayBuffer()), bytes);
  assert.equal(requests[2].store, false);
});

test('edit-capable tools require explicit imageIds before charging for a new image', async () => {
  for (const maxEditRefs of [1, undefined]) {
    const policy = new ImageGenerationPolicy({ imageGen: { ...imageGen, maxEditRefs }, dailyImageGenLimit: 1 });
    let calls = 0;
    const tool = new GenerateImageTool({ generateImage: async () => { calls++; return image; } }, policy);
    await assert.rejects(tool.execute({ prompt: 'Edit the reference' }), /imageIds must be an array/);
    assert.equal(calls, 0);
    assert.deepEqual((await tool.execute({ prompt: 'Draw a cat', imageIds: [] })).image, image);
    assert.equal(calls, 1);
  }
});

test('zero, positive and omitted edit limits apply before lookup or quota reservation', async () => {
  const reads = [];
  const source = { imageAccess: { get: async id => {
    reads.push(id);
    return id === 'missing' ? undefined : { dataUrl: 'data:image/png;base64,' + png };
  } } };
  const model = { generateImage: async input => {
    assert.equal(input.references.length, 3);
    return image;
  } };
  for (const maxEditRefs of [0, 1, undefined]) {
    const policy = new ImageGenerationPolicy({ imageGen: { ...imageGen, maxEditRefs }, dailyImageGenLimit: 1 });
    const tool = new GenerateImageTool(model, policy, source);
    const args = { prompt: 'Paint', imageIds: ['a', 'b', 'c'] };
    if (maxEditRefs !== undefined) {
      await assert.rejects(tool.execute(args), /disabled|too many/i);
      assert.deepEqual(reads, []);
      assert.ok(await policy.reserve());
    } else {
      await assert.rejects(tool.execute({ ...args, imageIds: ['missing'] }), /unavailable/);
      assert.deepEqual((await tool.execute(args)).image, image);
      assert.deepEqual(reads, ['missing', 'a', 'b', 'c']);
      assert.equal(await policy.reserve(), undefined);
    }
  }
});

test('hosted generation leaves edit behavior to the provider regardless of image inputs', async t => {
  const { dir } = await fixture(t);
  const models = await ModelRegistry.load(dir, ['chat/chat']);
  const actions = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    actions.push(JSON.parse(options.body).tools[0].action);
    return Response.json({ output_text: 'ok', output: [] });
  });
  const part = { type: 'input_image', image_url: 'data:image/png;base64,' + png };
  for (const tool of ['image_generation', { type: 'image_generation', action: 'edit' }, { type: 'image_generation', action: 'auto' }]) {
    await models.get('chat/chat').generate([{ role: 'user', content: [part, part, part] },
      { type: 'function_call_output', output: [part, part] }], 'test', undefined, { apiTools: [tool] });
  }
  assert.deepEqual(actions, [undefined, 'edit', 'auto']);
});

test('a rejected Images request refunds quota while an ambiguous failure keeps it and cannot repeat', async t => {
  const { dir } = await fixture(t);
  const models = await ModelRegistry.load(dir, ['art/image-id']);
  const model = models.getImageModel('art/image-id');
  const policy = new ImageGenerationPolicy({ imageGen, dailyImageGenLimit: 1 });
  const tool = new GenerateImageTool(model, policy);
  let status = 400;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status }));
  const args = { prompt: 'a cat', imageIds: [] };
  await assert.rejects(tool.forMessage(message).execute(args), /HTTP 400/);
  status = 503;
  const retry = tool.forMessage(message);
  await assert.rejects(retry.execute(args), /HTTP 503/);
  await assert.rejects(retry.execute(args), /already made/);
  await assert.rejects(tool.forMessage(message).execute(args), /quota/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('image CLI validates both seeds up front, logs them and lets fixed seeds override random draws per stage', async t => {
  const { dir, args } = await fixture(t);
  const flags = [...args, '--output', path.join(dir, 'seed.png'), '--force'];
  const seeds = [];
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(line));
  let nextSeed = 100;
  t.mock.method(require('node:crypto'), 'randomInt', () => nextSeed++);
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    seeds.push(typeof body === 'string' ? JSON.parse(body).seed : body.get('seed'));
    return imageResponse();
  });
  for (const value of ['-1', '1.5', 'NaN', '', '9007199254740992']) {
    await assert.rejects(runTestImageEdit([...flags, '--edit-seed', value]), /--edit-seed/);
    await assert.rejects(runTestImageGen([...flags, '--seed', value]), /--seed/);
  }
  await assert.rejects(runTestImageGen([...flags, '--edit-seed', '1']), /Unknown option/);
  assert.deepEqual(seeds, []);
  await runTestImageGen([...flags, '--seed', '0']);
  await runTestImageEdit([...flags, '--seed', '42', '--edit-seed', '0']);
  await runTestImageEdit([...flags, '--random-seed']);
  await runTestImageEdit([...flags, '--seed', '42', '--random-seed']);
  await runTestImageEdit([...flags, '--edit-seed', '8', '--random-seed']);
  await runTestImageEdit([...flags, '--seed', '9']);
  assert.deepEqual(seeds, [0, 42, '0', 100, '101', 42, '102', 103, '8', 9, null]);
  assert.match(logs.join('\n'), /editing .*seed=102/);
});

test('image CLI uses the configured alias, generates first, and edits the saved bytes', async t => {
  const { dir, args } = await fixture(t);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return imageResponse();
  });
  await runTestImageGen(['--help']);
  await runTestImageEdit(['--help']);
  assert.equal(requests.length, 0);
  const output = path.join(dir, 'demo.png');
  const source = path.join(dir, 'demo-source.png');
  const flags = [...args, '--output', output, '--prompt', 'a bird'];
  await runTestImageGen(flags);
  assert.deepEqual(await fs.readFile(output), bytes);
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].options.body).size, '2048x2048');
  await assert.rejects(runTestImageEdit(flags), /already exists/);
  await fs.rename(output, source);
  await assert.rejects(runTestImageEdit(flags), /already exists/);
  assert.equal(requests.length, 1);
  await runTestImageEdit([...flags, '--force', '--edit-prompt', 'color it blue', '--width', '1536', '--length', '1024']);
  assert.deepEqual(requests.map(r => r.url), ['generations', 'generations', 'edits'].map(s => 'http://art.fixture/v1/images/' + s));
  assert.ok(requests.every(r => r.options.headers.Authorization === 'Bearer art-key'));
  assert.equal(typeof requests[1].options.dispatcher.dispatch, 'function');
  assert.equal(requests[1].options.dispatcher, requests[2].options.dispatcher);
  assert.equal(JSON.parse(requests[1].options.body).prompt, 'a bird');
  assert.equal(JSON.parse(requests[1].options.body).size, '1536x1024');
  const form = requests[2].options.body;
  assert.equal(form.get('size'), '1536x1024');
  assert.equal(form.get('model'), 'image-id');
  assert.equal(form.get('prompt'), 'color it blue');
  assert.equal(form.get('output_format'), 'png');
  assert.equal(form.has('output_compression'), false);
  assert.equal(form.get('image').type, 'image/png');
  assert.deepEqual(Buffer.from(await form.get('image').arrayBuffer()), await fs.readFile(source));
  assert.deepEqual(await fs.readFile(output), bytes);
});

test('image CLI accepts PNG for a JPEG preference and protects alternate filenames', async t => {
  const { dir, args } = await fixture(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    requests.push(options.body);
    return imageResponse();
  });
  const flags = [...args, '--output', path.join(dir, 'sample.jpeg')];
  await runTestImageEdit(flags);
  assert.equal(JSON.parse(requests[0]).output_format, 'jpeg');
  assert.equal(requests[1].get('image').type, 'image/png');
  assert.equal(requests[1].get('output_format'), 'jpeg');
  assert.equal(requests[1].get('output_compression'), '90');
  assert.deepEqual((await fs.readdir(dir)).sort(), ['sample-source.png', 'sample.png']);
  assert.deepEqual(await fs.readFile(path.join(dir, 'sample-source.png')), bytes);
  const alternate = path.join(dir, 'sample.png');
  assert.deepEqual(await fs.readFile(alternate), bytes);
  await fs.writeFile(alternate, 'keep');
  await assert.rejects(runTestImageGen([...flags, '--force']), { code: 'EEXIST' });
  assert.equal(await fs.readFile(alternate, 'utf8'), 'keep');
});

test('image testers and chat enforce the same byte limit for 2560x1440 PNGs', async t => {
  const { dir, args } = await fixture(t);
  const large = pngFixture(2560, 1440, 6 * 1024 * 1024);
  const payload = JSON.stringify({ data: [{ b64_json: large.toString('base64') }] });
  const oversize = () => new Response(payload, { headers: { 'Content-Length': String(payload.length) } });
  const fetch = t.mock.method(globalThis, 'fetch', oversize);
  const flags = [...args, '--width', '2560', '--length', '1440', '--output', path.join(dir, 'large.png')];
  await assert.rejects(runTestImageGen(flags), /Content-Length.*5 MiB/);
  await assert.rejects(runTestImageEdit(flags), /Content-Length.*5 MiB/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(await fs.readdir(dir), []);
  await assert.rejects(createImage({ baseUrl: 'http://fixture', prompt: 'test', model: 'id', apiKey: 'key',
    sizeLimit: '2560x1440', references: [] }), /Content-Length.*5 MiB/);
  fetch.mock.mockImplementation(async url => url.endsWith('/edits') ? oversize() : imageResponse());
  await assert.rejects(runTestImageEdit(flags), /Content-Length.*5 MiB/);
  assert.deepEqual(await fs.readdir(dir), ['large-source.png']);
});

test('image testers convert every result before saving and reusing the edit source', async t => {
  const { dir, args } = await fixture(t);
  const converted = pngFixture(3, 1);
  const converter = await imageConverter(dir, converted);
  const large = pngFixture(2560, 1440, 6 * 1024 * 1024);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    requests.push(body);
    return requests.length === 2 ? Response.json({ data: [{ b64_json: large.toString('base64') }] }) : imageResponse();
  });
  const flags = [...args, '--width', '2560', '--length', '1440', '--image-conversion-cmd', converter.command];
  await runTestImageGen([...flags, '--output', path.join(dir, 'gen.png')]);
  await runTestImageEdit([...flags, '--output', path.join(dir, 'edit.png')]);
  for (const file of ['gen.png', 'edit-source.png', 'edit.png']) {
    assert.deepEqual(await fs.readFile(path.join(dir, file)), converted);
  }
  assert.equal(JSON.parse(requests[1]).output_format, undefined);
  assert.equal(requests[2].has('output_format'), false);
  assert.deepEqual(Buffer.from(await requests[2].get('image').arrayBuffer()), converted);
  const runs = await converter.runs();
  assert.deepEqual(runs.map(run => run.size), [bytes.length, large.length, bytes.length]);
  for (const run of runs) {
    assert.equal(run.input, 'input.png');
    assert.equal(run.output, 'output.jpg');
    await assert.rejects(fs.stat(run.cwd), { code: 'ENOENT' });
  }
});

test('conversion errors never save or upload the unconverted source', async t => {
  const { dir, args } = await fixture(t);
  const converter = await imageConverter(dir);
  const fetch = t.mock.method(globalThis, 'fetch', imageResponse);
  const flags = [...args, '--output', path.join(dir, 'fail.png'), '--image-conversion-cmd'];
  await assert.rejects(runTestImageEdit([...flags, 'bad {output}']), /--image-conversion-cmd/);
  assert.equal(fetch.mock.callCount(), 0);
  for (const [mode, expected] of [['fail', /exit 7/], ['missing', /did not create/],
    ['invalid', /Only PNG/], ['large', /5 MiB/]]) {
    await assert.rejects(runTestImageEdit([...flags, converter.command + ' ' + mode]), expected);
  }
  await assert.rejects(runTestImageEdit([...flags, converter.command, '--width', '2']), /imageWidthLimit/);
  assert.equal(fetch.mock.callCount(), 5);
  assert.ok(!(await fs.readdir(dir)).some(file => file.endsWith('.png')));
  for (const run of await converter.runs()) {
    await assert.rejects(fs.stat(run.cwd), { code: 'ENOENT' });
  }
});

test('image responses distinguish missing, empty and oversized bodies', async t => {
  const { dir, args } = await fixture(t);
  const flags = [...args, '--output', path.join(dir, 'test.png')];
  const responses = [
    new Response(null, { status: 204 }), new Response(''),
    new Response('x', { headers: { 'Content-Length': '40000000' } }),
    new Response(Buffer.alloc(7 * 1024 * 1024))
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  await assert.rejects(runTestImageGen(flags), /no body .*204/);
  await assert.rejects(runTestImageGen(flags), /body is empty .*200/);
  await assert.rejects(runTestImageGen(flags), /Content-Length of 40000000 bytes.*5 MiB/);
  await assert.rejects(createImage({ baseUrl: 'http://fixture', prompt: 'test', model: 'id', apiKey: 'key',
    sizeLimit: '2560x1440', references: [] }), /at least 7340032 bytes.*5 MiB/);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('image CLI defaults dimensions independently and checks sizes before editing', async t => {
  const { dir, args } = await fixture(t);
  const sizes = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    sizes.push(JSON.parse(options.body).size);
    const oversized = sizes.length === 1 ? pngFixture(2049, 1) : pngFixture(1025, 1025);
    return Response.json({ data: [{ b64_json: oversized.toString('base64') }] });
  });
  const flags = [...args, '--output', path.join(dir, 'test.png')];
  for (const invalid of [['--width', '0'], ['--length', '1.5'], ['--width', '16385'], ['--length', 'auto']]) {
    await assert.rejects(runTestImageEdit([...flags, ...invalid]), /--width and --length/);
  }
  assert.deepEqual(sizes, []);
  await assert.rejects(runTestImageEdit(flags), /imageWidthLimit/);
  await assert.rejects(runTestImageGen([...flags, '--width', '1024']), /imageWidthLimit/);
  await assert.rejects(runTestImageEdit([...flags, '--length', '1024']), /imageHeightLimit/);
  assert.deepEqual(sizes, ['2048x2048', '1024x2048', '2048x1024']);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('image CLI reports request timing and the underlying fetch cause without dumping request data', async t => {
  const { args, dir } = await fixture(t);
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  const lines = [];
  t.mock.method(console, 'error', line => lines.push(line));
  const cause = Object.assign(new Error('Headers Timeout Error'), {
    code: 'UND_ERR_HEADERS_TIMEOUT', headers: { Authorization: 'Bearer art-key' }
  });
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed', { cause }); });
  await runTestImageGen([...args, '--output', path.join(dir, 'test.png'), '--timeout', '600000']).catch(reportError);
  assert.equal(process.exitCode, 1);
  assert.match(lines[1], /failed after \d+ ms \(configured timeout 600000 ms\)/);
  assert.deepEqual(lines.slice(2), [
    '[models] fetch failed',
    '[models] Caused by: Headers Timeout Error [UND_ERR_HEADERS_TIMEOUT]'
  ]);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('model error reporting handles multiple addresses and circular causes', t => {
  const previous = process.exitCode;
  t.after(() => { process.exitCode = previous; });
  const lines = [];
  t.mock.method(console, 'error', line => lines.push(line));
  const first = new Error('connect ECONNREFUSED ::1');
  const cause = new AggregateError([first, new Error('connect ETIMEDOUT 127.0.0.1')]);
  first.cause = cause;
  reportError(new TypeError('fetch failed', { cause }));
  assert.deepEqual(lines, [
    '[models] fetch failed', '[models] Caused by: AggregateError',
    '[models] Caused by: connect ECONNREFUSED ::1', '[models] Caused by: connect ETIMEDOUT 127.0.0.1'
  ]);
});

test('invalid generation stops the edit tester and oversized results are rejected', async t => {
  const { dir, args } = await fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ url: 'http://invalid/' }] }));
  const output = path.join(dir, 'bad.png');
  await assert.rejects(runTestImageEdit([...args, '--output', output]), /b64_json/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(dir), []);
  // Recompute the IDAT checksum so only the zlib stream is truncated.
  const incomplete = Buffer.concat([bytes.subarray(0, 33), pngChunk('IDAT', bytes.subarray(41, -17)), bytes.subarray(-12)]);
  const indexedHeader = Buffer.from(bytes.subarray(16, 29));
  indexedHeader[9] = 3;
  const missingPalette = Buffer.concat([bytes.subarray(0, 8), pngChunk('IHDR', indexedHeader), bytes.subarray(33)]);
  for (const bad of [bytes.subarray(0, 24), incomplete, missingPalette]) {
    const before = fetch.mock.callCount();
    fetch.mock.mockImplementation(async () => Response.json({ data: [{ b64_json: bad.toString('base64') }] }));
    await assert.rejects(runTestImageEdit([...args, '--output', output]), /PNG/);
    assert.equal(fetch.mock.callCount(), before + 1);
    assert.deepEqual(await fs.readdir(dir), []);
  }
  const large = pngFixture(1025, 1);
  fetch.mock.mockImplementation(async () => Response.json({ data: [{ b64_json: large.toString('base64') }] }));
  await assert.rejects(createImage({ baseUrl: 'http://fixture', prompt: 'a', model: 'id', apiKey: 'key',
    format: 'png', sizeLimit: '1024x1024', references: [] }), /imageWidthLimit/);
});
