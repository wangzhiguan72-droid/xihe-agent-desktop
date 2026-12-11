'use strict';
// Ed25519 发布者签名：签名、受信公钥、篡改与未知密钥拒绝。
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const signing = require('./signing');
const extensions = require('./extensions');
const publisher = require('./publisher');

const repo = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xihe-signing-'));
const cleanup = () => { assert.equal(path.dirname(root), os.tmpdir(), 'cleanup target must be the direct test directory'); fs.rmSync(root, { recursive: true, force: true }); };

try {
  const app = path.join(root, 'app');
  fs.mkdirSync(path.join(app, 'market'), { recursive: true });
  const keyDir = path.join(root, 'keys');
  const pair = signing.generateKeyPair(keyDir, 'xihe-main');
  fs.writeFileSync(path.join(app, 'market', 'publisher_keys.json'), JSON.stringify({ schema_version: 1, keys: [{ key_id: pair.key_id, alg: 'ed25519', public_key: pair.public_key }] }, null, 2));
  const privateKey = crypto.createPrivateKey(fs.readFileSync(pair.private_file));

  const asset = Buffer.from('{"demo":true}\n');
  const sha256 = crypto.createHash('sha256').update(asset).digest('hex');
  const entry = { kind: 'plugin', id: 'demo', version: '1.0.0', bytes: asset.length, sha256 };
  entry.signature = signing.signEntry(entry, privateKey, pair.key_id);

  assert.equal(signing.verifyEntry(entry, { sha256, bytes: asset.length, appDir: app }).status, 'signed');
  assert.throws(() => signing.verifyEntry(entry, { sha256, bytes: asset.length + 1, appDir: app }), /bytes 与下载内容不一致/);
  assert.throws(() => signing.verifyEntry(entry, { sha256: '0'.repeat(64), bytes: asset.length, appDir: app }), /sha256 与下载内容不一致/);
  assert.throws(() => signing.verifyEntry({ ...entry, sha256: '0'.repeat(64) }, { sha256: '0'.repeat(64), bytes: asset.length, appDir: app }), /签名校验失败/);
  assert.throws(() => signing.verifyEntry({ ...entry, signature: { ...entry.signature, key_id: 'other' } }, { sha256, bytes: asset.length, appDir: app }), /签名密钥不受信/);
  assert.throws(() => signing.verifyEntry({ ...entry, signature: { ...entry.signature, value: Buffer.alloc(64).toString('base64') } }, { sha256, bytes: asset.length, appDir: app }), /签名校验失败/);
  assert.throws(() => signing.verifyEntry(entry, { sha256, bytes: asset.length, keysFile: path.join(root, 'missing.json') }), /没有受信发布者公钥/);
  assert.equal(signing.verifyEntry({ kind: 'plugin', id: 'demo', version: '1', bytes: 0, sha256: null }, { appDir: app }).status, 'unsigned');

  // 清单结构接受签名并保留字段。
  const marketEntry = {
    id: 'demo', name: 'Demo', kind: 'plugin', version: '1.0.0', status: 'published',
    capabilities: ['ui.wallpaper'], engine: 'static-asset', entry: 'a.png', tools: [],
    permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false },
    min_app: '2.11.0', verified: true, urls: ['https://example.com/a.png'], sha256, bytes: asset.length,
    homepage: '', description: 'demo', signature: entry.signature,
  };
  const validated = extensions.validateMarket({ schema_version: 1, updated: '2026-11-26', app_min: '2.11.0', entries: [marketEntry] });
  assert.equal(validated.entries[0].signature.key_id, pair.key_id);
  assert.throws(() => extensions.validateMarket({ schema_version: 1, updated: '2026-11-26', app_min: '2.11.0', entries: [{ ...marketEntry, signature: { alg: 'ed25519', key_id: 'x', value: 'bad' } }] }), /signature.value/);

  // 发布器：带真实 https 地址与私钥时直接产出可校验签名。
  const outDir = path.join(root, 'out');
  const built = publisher.buildAsset({ kind: 'plugin', dir: path.join(repo, 'plugins', 'jinwu-wallpaper'),
    urls: ['https://example.com/jinwu-wallpaper.zip'], outDir, signKey: pair.private_file, signKeyId: pair.key_id });
  assert.equal(built.registry_entry.signature.key_id, pair.key_id);
  assert.equal(built.signer.public_key, pair.public_key);
  publisher.validateEntry('plugin', built.registry_entry);
  assert.equal(signing.verifyEntry(built.registry_entry, { sha256: built.asset_sha256, bytes: built.asset_bytes, appDir: app }).status, 'signed');

  console.log('signing: ok');
} finally {
  cleanup();
}