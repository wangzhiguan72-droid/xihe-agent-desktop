'use strict';
// 发布者签名：Ed25519 覆盖 (kind,id,version,bytes,sha256)，安装前用受信公钥校验。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const APP_PATHS = require('./paths');

const KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_RE = /^[a-f0-9]{64}$/;

function fail(message) { throw new Error(message); }

function trustedKeysFile(appDir) {
  return path.join(path.resolve(appDir || APP_PATHS.APP_DIR), 'market', 'publisher_keys.json');
}

function loadKeys(file) {
  if (!fs.existsSync(file)) return new Map();
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024) fail('发布者公钥文件无效或超过 64KB');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail('发布者公钥文件无法解析：' + e.message); }
  if (!raw || raw.schema_version !== 1 || !Array.isArray(raw.keys) || raw.keys.length > 16) fail('发布者公钥文件格式无效');
  const keys = new Map();
  for (const row of raw.keys) {
    if (!row || row.alg !== 'ed25519' || !KEY_ID_RE.test(String(row.key_id || ''))
        || typeof row.public_key !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(row.public_key)) fail('发布者公钥条目无效');
    if (keys.has(row.key_id)) fail('发布者公钥 key_id 重复：' + row.key_id);
    const der = Buffer.from(row.public_key, 'base64');
    if (!der.length || der.length > 256) fail('发布者公钥长度无效');
    try { keys.set(row.key_id, crypto.createPublicKey({ key: der, format: 'der', type: 'spki' })); }
    catch { fail('发布者公钥无法解析：' + row.key_id); }
  }
  return keys;
}

function payload({ kind, id, version, bytes, sha256 }) {
  if (typeof kind !== 'string' || !kind || typeof id !== 'string' || !id || typeof version !== 'string' || !version) fail('签名内容缺少 kind/id/version');
  if (!Number.isInteger(bytes) || bytes < 0) fail('签名内容 bytes 必须是非负整数');
  if (!SHA_RE.test(String(sha256 || ''))) fail('签名内容 sha256 无效');
  return `xihe-asset-v1\n${kind}\n${id}\n${version}\n${bytes}\n${sha256}`;
}

function keyIdOfPublic(publicKey) {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
}

function signEntry(entry, privateKey, keyId) {
  const value = crypto.sign(null, Buffer.from(payload(entry), 'utf8'), privateKey).toString('base64');
  return { alg: 'ed25519', key_id: keyId, value };
}

function verifyEntry(entry, { sha256, bytes, appDir, keysFile } = {}) {
  if (!entry || !entry.signature) return { status: 'unsigned' };
  const given = { kind: entry.kind, id: entry.id, version: entry.version, bytes: entry.bytes, sha256: entry.sha256 };
  if (given.sha256 !== sha256) fail('签名条目的 sha256 与下载内容不一致');
  if (bytes != null && given.bytes !== bytes) fail('签名条目的 bytes 与下载内容不一致');
  const file = keysFile || trustedKeysFile(appDir);
  const keys = loadKeys(file);
  if (!keys.size) fail('条目带有签名，但主程序没有受信发布者公钥');
  const key = keys.get(entry.signature.key_id);
  if (!key) fail('签名密钥不受信：' + entry.signature.key_id);
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(payload(given), 'utf8'), key, Buffer.from(entry.signature.value, 'base64')); } catch {}
  if (!ok) fail('发布者签名校验失败，未启用');
  return { status: 'signed', key_id: entry.signature.key_id };
}

function exportPublicKey(publicKey) {
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

function generateKeyPair(keyDir, keyId) {
  if (!KEY_ID_RE.test(String(keyId || ''))) fail('key_id 非法');
  fs.mkdirSync(keyDir, { recursive: true });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privateFile = path.join(keyDir, `${keyId}-private.pem`);
  const publicFile = path.join(keyDir, `${keyId}-public.json`);
  if (fs.existsSync(privateFile)) fail('私钥已存在，拒绝覆盖：' + privateFile);
  fs.writeFileSync(privateFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  const record = { key_id: keyId, alg: 'ed25519', public_key: exportPublicKey(publicKey) };
  fs.writeFileSync(publicFile, JSON.stringify({ schema_version: 1, keys: [record] }, null, 2) + '\n', { flag: 'wx' });
  return { private_file: privateFile, public_file: publicFile, ...record };
}

module.exports = { loadKeys, payload, keyIdOfPublic, signEntry, verifyEntry, exportPublicKey, generateKeyPair, trustedKeysFile };