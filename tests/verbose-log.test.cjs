const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ChatServer } = require('../src/server');
const { ModelRegistry } = require('../src/models/runtime');
const { traceMessages } = require('../src/verbose-log');

test('verbose previews preserve a single grapheme and escape special characters', () => {
  const line = traceMessages([' \n\t', '"private', 'e\u0301private', '\u001bprivate'].map(text => ({ text })));
  assert.equal(line, 'messages=-,-,-,- firstChar=' + ['', '"', 'e\u0301', 'p'].map(value => JSON.stringify(value)).join(','));
});

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-verbose-'));
  t.mock.method(console, 'log', () => {});
  return { directory, file: path.join(directory, 'chatserver-verbose.log') };
}

test('diagnostics are opt-in, append on restart and tolerate an unavailable log file', async t => {
  const { directory, file } = await fixture(t);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const run = async verbose => {
    const server = new ChatServer({ chats: [] }, directory, verbose);
    await server.start();
    await server.close();
  };
  await run();
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await run(true);
  await run(true);
  assert.equal((await fs.readFile(file, 'utf8')).match(/stopped/g).length, 2);
  await fs.unlink(file);
  await fs.mkdir(file);
  const errors = t.mock.method(console, 'error', () => {});
  await run(true);
  assert.match(errors.mock.calls[0].arguments[0], /logging disabled/);
});

async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${label}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('one complete WeChat frame starts processing and an arrival during denial needs no third event', async t => {
  const { directory, file } = await fixture(t);
  const accountId = 'private-account';
  const threadId = 'private-thread';
  const snapshots = [];
  let stream;
  const daemon = http.createServer((request, response) => {
    const json = value => response.end(JSON.stringify(value));
    const url = request.url;
    if (url.endsWith('/' + accountId)) {
      json({ id: accountId, authenticated: true, ownUsername: 'private-self' });
    } else if (url.endsWith('/threads?limit=1')) {
      json({ items: [], nextCursor: null, asOfEventCursor: '10' });
    } else if (url.endsWith('/events/stream?after=10')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(': connected\n\n');
      stream = response;
    } else if (url.includes('/messages/')) {
      json({ id: url.split('/').at(-1), accountId, threadId, senderId: 'private-sender',
        direction: 'incoming', type: 1, body: url.endsWith('11') ? ' \n你private-body' : '👩🏽‍💻private-body', createdAt: sourceAt });
    } else if (url.includes('/contacts/')) {
      json({ displayName: 'private-name' });
    } else if (url.endsWith('/sends')) {
      json({ id: 'private-send', state: 'accepted', accountId, destination: threadId });
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => daemon.listen(0, '127.0.0.1', resolve));
  const send = cursor => {
    const event = { cursor, kind: 'message.committed', createdAt: eventAt,
      data: { threadId, messageId: 'private-message-' + cursor } };
    stream.write(`id: ${cursor}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  await fs.writeFile(path.join(directory, 'token'), 'private-token');
  const server = new ChatServer({ tokenUsageMode: 'low', chats: [{
    messager: { name: 'wechat', replier: 'provider/replier', localTools: [], options: {
      baseUrl: `http://127.0.0.1:${daemon.address().port}`, accountId, tokenEnv: 'CHATSERVER_TEST_UNUSED', tokenFile: 'token'
    } },
    filters: [{ type: 'model', model: 'provider/filter' }]
  }] }, directory, true);
  const gate = Promise.withResolvers();
  t.after(async () => {
    gate.resolve('denied');
    await server.close();
    daemon.closeAllConnections();
    daemon.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  // Skip just the intentional reply delay. Keep the real stream, ingestion and worker.
  t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {});
  t.mock.method(ModelRegistry, 'load', async () => ({
    get: name => ({ generate: async input => {
      if (name === 'provider/filter') {
        const { messages, ignoredMessages = [] } = JSON.parse(input);
        snapshots.push({ current: messages.map(message => message.id), ignored: ignoredMessages.map(message => message.id) });
        return snapshots.length === 1 ? gate.promise : 'allowed';
      }
      return JSON.stringify({ reply: true, text: 'private-reply', memoryUpdates: { notes: [], forget: [] } });
    } })
  }));
  await server.start();
  await waitFor(() => stream, 'stream');
  const sourceAt = new Date().toISOString();
  const eventAt = new Date(Date.parse(sourceAt) + 45000).toISOString();
  send('11');
  await waitFor(() => snapshots.length === 1, 'first filter invocation');
  send('11');
  send('12');
  await waitFor(() => [...server.conversations.values()][0]?.revision === 2, 'second arrival');
  gate.resolve('denied');
  await waitFor(() => server.deliveries === 1 && !server.processing, 'reply');
  await server.close();
  assert.deepEqual(snapshots, [
    { current: ['message:private-message-11'], ignored: [] },
    { current: ['message:private-message-12'], ignored: ['message:private-message-11'] }
  ]);
  const log = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(log, /private-/);
  assert.match(log, /wechat message\.committed cursor=11 eventAt=\d{4}-/);
  assert.match(log, /eventAgeMs=-?\d+/);
  assert.match(log, /sourceToEventMs=45000/);
  assert.match(log, /skipped replay cursor=11 checkpoint=11/);
  assert.match(log, /wechat read cursor=11 type=1 direction=incoming sourceAt=\d{4}-/);
  const id = log.match(/wechat dispatch message=(\w+)/)[1];
  assert.ok(log.includes(`received thread=${log.match(/reading cursor=11 thread=(\w+)/)[1]} messages=${id} firstChar="你"`));
  assert.match(log, /processing messages=\w+,\w+ firstChar="你","👩🏽‍💻"/);
  assert.match(log, /waiting for reply slot waitMs=\d+/);
  assert.match(log, /filter 1 started[\s\S]*checkpoint cursor=12[\s\S]*filter 1 outcome=denied/);
  assert.match(log, /retained=2 requeued=true/);
  assert.match(log, /filter 1 outcome=allowed[\s\S]*delivery confirmed[\s\S]*retained=0 requeued=false/);
});
