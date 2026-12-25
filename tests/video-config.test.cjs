const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-video-config-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return async (replier = 'fixture/reply', filters = []) => {
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({ chats: [{
      messager: { name: 'wechat', replier }, filters
    }] }));
    return (await loadConfig(directory)).values.chats[0];
  };
}

test('config preserves legacy replier strings and accepts independent replier/filter frame rates', async t => {
  const load = await fixture(t);
  assert.equal((await load()).messager.replier, 'fixture/reply');
  const defaults = await load({ model: 'fixture/reply' }, [{ type: 'model', model: 'fixture/filter' }]);
  assert.equal(defaults.messager.replier.maxVideoFramesPerMinute, 4);
  assert.equal(defaults.filters[0].maxVideoFramesPerMinute, 4);
  const values = await load({ model: 'fixture/reply', maxVideoFramesPerMinute: 6 }, [
    { type: 'model', model: 'fixture/filter', maxVideoFramesPerMinute: 2 }
  ]);
  assert.equal(values.messager.replier.maxVideoFramesPerMinute, 6);
  assert.equal(values.filters[0].maxVideoFramesPerMinute, 2);
});

test('invalid video frame rates fail configuration validation before startup', async t => {
  const load = await fixture(t);
  for (const rate of [0, -1, 1.5, '4', null, true, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(load({ model: 'fixture/reply', maxVideoFramesPerMinute: rate }), /replier.maxVideoFramesPerMinute.*positive/);
    await assert.rejects(load('fixture/reply', [{ type: 'model', model: 'fixture/filter', maxVideoFramesPerMinute: rate }]), /maxVideoFramesPerMinute.*positive/);
  }
  await assert.rejects(load('fixture/reply', [{ type: 'ignore', maxVideoFramesPerMinute: 2 }]), /only supported for model filters/);
  await assert.rejects(load({ maxVideoFramesPerMinute: 2 }), /replier.model/);
});
