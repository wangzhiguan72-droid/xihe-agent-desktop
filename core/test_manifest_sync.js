'use strict';
// 清单自更新：签名门槛、预览、人工应用、备份与 https 约束。
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const manifestSync = require('./manifest_sync');
const signing = require('./signing');

const repo = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xihe-manifest-sync-'));
const cleanup = () => { assert.equal(path.dirname(root), os.tmpdir(), 'cleanup target must be the direct test directory'); fs.rmSync(root, { recursive: true, force: true }); };
const json = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });

(async () => {
try {
  const app = path.join(root, 'app');
  const data = path.join(root, 'data');
  fs.mkdirSync(path.join(app, 'config'), { recursive: true });
  fs.mkdirSync(path.join(app, 'market'), { recursive: true });
  fs.mkdirSync(path.join(app, 'packs'), { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const seedMarket = JSON.parse(fs.readFileSync(path.join(repo, 'market', 'registry.json'), 'utf8'));
  // Simulate an older installation with one bundled entry.
  const wallpaper = seedMarket.entries.find(row => row.id === 'jinwu-wallpaper');
  seedMarket.entries = [{ ...wallpaper, status: 'bundled', bytes: null, sha256: null, urls: [], signature: null }];
  fs.writeFileSync(path.join(app, 'market', 'registry.json'), JSON.stringify(seedMarket, null, 2) + '\n');
  fs.cpSync(path.join(repo, 'packs', 'index.json'), path.join(app, 'packs', 'index.json'));

  const pair = signing.generateKeyPair(path.join(root, 'keys'), 'xihe-main');
  fs.writeFileSync(path.join(app, 'market', 'publisher_keys.json'), JSON.stringify({ schema_version: 1, keys: [{ key_id: pair.key_id, alg: 'ed25519', public_key: pair.public_key }] }, null, 2));
  const privateKey = crypto.createPrivateKey(fs.readFileSync(pair.private_file));

  const asset = Buffer.from('demo-asset');
  const sha256 = crypto.createHash('sha256').update(asset).digest('hex');
  const signed = { kind: 'plugin', id: 'signed-wallpaper', version: '1.0.0', bytes: asset.length, sha256 };
  signed.signature = signing.signEntry(signed, privateKey, pair.key_id);
  const entry = {
    id: 'signed-wallpaper', name: '签名壁纸', kind: 'plugin', version: '1.0.0', status: 'published',
    capabilities: ['ui.wallpaper'], engine: 'static-asset', entry: 'a.png', tools: [],
    permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false },
    min_app: '2.11.0', verified: true, urls: ['https://example.com/a.png'], sha256, bytes: asset.length,
    homepage: '', description: 'demo', signature: signed.signature,
  };
  const localMarket = JSON.parse(fs.readFileSync(path.join(app, 'market', 'registry.json'), 'utf8'));
  const bundle = {
    schema_version: 1, updated: '2026-11-26',
    market: { ...localMarket, updated: '2026-11-26', entries: [entry, ...localMarket.entries] },
  };
  const fetchImpl = async () => json(bundle);

  assert.throws(() => manifestSync.saveConfig(app, { enabled: true, manifest_url: 'http://example.com/x.json' }), /只允许 https/);
  manifestSync.saveConfig(app, { enabled: true, manifest_url: 'https://example.com/update.json', require_signature: true });

  const report = await manifestSync.check({ appDir: app, dataDir: data, fetchImpl });
  assert.equal(report.changed, true);
  assert.equal(report.signatures.signed, 1);
  assert.equal(report.market.changes.find(row => row.id === 'signed-wallpaper').action, 'add');
  assert(manifestSync.readState(data).pending);

  // 未签名 published 条目在要求签名时整单拒绝。
  await assert.rejects(manifestSync.check({ appDir: app, dataDir: data, fetchImpl: async () => json({
    schema_version: 1, updated: '2026-11-26',
    market: { ...localMarket, updated: '2026-11-26', entries: [{ ...entry, signature: undefined }, ...localMarket.entries] },
  }) }), /缺少发布者签名/);

  // 错误签名拒绝。
  await assert.rejects(manifestSync.check({ appDir: app, dataDir: data, fetchImpl: async () => json({
    schema_version: 1, updated: '2026-11-26',
    market: { ...localMarket, updated: '2026-11-26', entries: [{ ...entry, signature: { ...entry.signature, value: Buffer.alloc(64).toString('base64') } }, ...localMarket.entries] },
  }) }), /签名校验失败/);

  const applied = await manifestSync.apply({ appDir: app, dataDir: data, fetchImpl });
  assert.equal(applied.applied, true);
  const after = JSON.parse(fs.readFileSync(path.join(app, 'market', 'registry.json'), 'utf8'));
  assert.equal(after.entries.find(row => row.id === 'signed-wallpaper').signature.key_id, pair.key_id);
  assert(after.entries.some(row => row.id === 'jinwu-wallpaper'));
  assert(fs.existsSync(applied.backup));
  assert.equal(manifestSync.readState(data).pending, null);

  console.log('manifest sync: ok');
} finally {
  cleanup();
}
})().catch(e => { console.error(e); process.exitCode = 1; });
