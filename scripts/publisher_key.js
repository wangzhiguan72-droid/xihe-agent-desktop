'use strict';
// 生成发布者 Ed25519 密钥对；私钥只落本机，公钥片段贴进 market/publisher_keys.json。
const fs = require('fs');
const path = require('path');
const signing = require('../core/signing');

const args = process.argv.slice(2);
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const keyId = arg('--key-id');
const outDir = path.resolve(arg('--out') || path.join(process.cwd(), '.keys'));
if (!keyId) {
  console.error('用法: node scripts/publisher_key.js --key-id <id> [--out <目录>]');
  process.exit(2);
}
try {
  const result = signing.generateKeyPair(outDir, keyId);
  const keysFile = process.env.XIHE_PUBLISHER_KEYS || path.resolve(__dirname, '..', 'market', 'publisher_keys.json');
  let current = { schema_version: 1, keys: [] };
  try { current = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch {}
  const exists = Array.isArray(current.keys) && current.keys.some(row => row.key_id === result.key_id);
  console.log(JSON.stringify({
    ok: true,
    key_id: result.key_id,
    private_file: result.private_file,
    public_file: result.public_file,
    public_record: { key_id: result.key_id, alg: 'ed25519', public_key: result.public_key },
    trusted_keys_file: keysFile,
    trusted: exists,
    next: exists ? '公钥已在受信列表。' : `把 public_record 合并进 ${keysFile} 的 keys 数组后才会校验签名。`,
  }, null, 2));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}