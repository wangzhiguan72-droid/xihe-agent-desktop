'use strict';
// 可选清单自更新：拉取签名后的资料包/市场清单，校验后仅人工确认才落盘。
// 只更新清单，不下载任何资产；已发布条目必须带受信 Ed25519 签名。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const APP_PATHS = require('./paths');
const extensions = require('./extensions');
const signing = require('./signing');

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 15000;
const AUTO_INTERVAL_MS = 6 * 60 * 60 * 1000;

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function pathsOf(appDir, dataDir) {
  return {
    app: path.resolve(appDir || APP_PATHS.APP_DIR),
    data: path.resolve(dataDir || APP_PATHS.DATA_DIR),
  };
}
const configFile = appDir => path.join(pathsOf(appDir, APP_PATHS.DATA_DIR).app, 'config', 'update.json');
const stateFile = dataDir => path.join(pathsOf(APP_PATHS.APP_DIR, dataDir).data, 'market', 'manifest_sync.json');

function readJson(file, label, max = MAX_BYTES) {
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  if (!stat.isFile() || stat.size <= 0 || stat.size > max) fail(`${label}文件无效或过大`);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`${label}无法解析：${e.message}`); }
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  fs.renameSync(tmp, file);
}

function normalizeConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('更新配置必须是对象');
  const enabled = input.enabled === true;
  const requireSignature = input.require_signature !== false;
  const url = input.manifest_url == null ? '' : input.manifest_url;
  if (typeof url !== 'string' || url.length > 500) fail('清单地址过长或类型错误');
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch { fail('清单地址无效'); }
    if (parsed.protocol !== 'https:') fail('清单地址只允许 https');
    if (parsed.username || parsed.password) fail('清单地址不得包含账号信息');
  }
  if (enabled && !url) fail('启用自更新前必须填写清单地址');
  return { enabled, manifest_url: url, require_signature: requireSignature };
}

function readConfig(appDir) {
  const file = configFile(appDir);
  try { return normalizeConfig(readJson(file, '更新配置', 16 * 1024) || {}); }
  catch { return { enabled: false, manifest_url: '', require_signature: true }; }
}

function saveConfig(appDir, input) {
  const config = normalizeConfig(input);
  atomicWrite(configFile(appDir), JSON.stringify(config, null, 2) + '\n');
  return config;
}

function readState(dataDir) {
  const file = stateFile(dataDir);
  try { return readJson(file, '清单同步状态', 256 * 1024) || {}; }
  catch { return {}; }
}

function writeState(dataDir, patch) {
  const next = { ...readState(dataDir), ...patch, at: Date.now() };
  atomicWrite(stateFile(dataDir), JSON.stringify(next, null, 2) + '\n');
  return next;
}

async function download(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await (fetchImpl || globalThis.fetch)(url, {
      signal: controller.signal, redirect: 'follow',
      headers: { Accept: 'application/json', 'User-Agent': 'xihe-agent-manifest/1' },
    });
    if (!response.ok) fail(`清单下载失败：HTTP ${response.status}`, 502);
    const length = Number(response.headers.get('content-length') || 0);
    if (length > MAX_BYTES) fail('清单超过 1MB 上限', 422);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) fail('清单为空', 422);
    if (buffer.length > MAX_BYTES) fail('清单超过 1MB 上限', 422);
    try { return JSON.parse(buffer.toString('utf8')); } catch (e) { fail('清单无法解析：' + e.message, 422); }
  } catch (e) {
    if (e.name === 'AbortError') fail('清单下载超时', 504);
    throw e;
  } finally { clearTimeout(timer); }
}

function parseBundle(raw, appDir, config) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schema_version !== 1) fail('更新清单必须是 schema_version=1 的对象', 422);
  if (typeof raw.updated !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.updated)) fail('更新清单 updated 非法', 422);
  const packs = raw.packs == null ? null : extensions.validatePacks(raw.packs);
  const market = raw.market == null ? null : extensions.validateMarket(raw.market);
  if (!packs && !market) fail('更新清单必须包含 packs 或 market', 422);
  const signatures = { signed: 0, unsigned: 0, keys: [] };
  for (const [label, manifest] of [['资料包', packs], ['市场', market]]) {
    if (!manifest) continue;
    for (const entry of manifest.entries) {
      if (entry.status !== 'published') continue;
      if (!entry.signature) {
        if (config.require_signature) fail(`${label}条目 ${entry.id} 缺少发布者签名`, 422);
        signatures.unsigned++;
        continue;
      }
      const result = signing.verifyEntry(entry, { sha256: entry.sha256, bytes: entry.bytes, appDir });
      signatures.signed++;
      if (!signatures.keys.includes(result.key_id)) signatures.keys.push(result.key_id);
    }
  }
  return { schema_version: 1, updated: raw.updated, packs, market, signatures };
}

function localManifest(appDir, which) {
  const file = path.join(pathsOf(appDir, APP_PATHS.DATA_DIR).app, which === 'packs' ? 'packs/index.json' : 'market/registry.json');
  try {
    const raw = readJson(file, which === 'packs' ? '本地资料包清单' : '本地市场清单');
    return raw ? (which === 'packs' ? extensions.validatePacks(raw) : extensions.validateMarket(raw)) : null;
  } catch { return null; }
}

function digestOf(manifest) {
  if (!manifest) return '';
  return crypto.createHash('sha256').update(JSON.stringify(manifest.entries)).digest('hex');
}

function diff(before, after) {
  const old = new Map((before?.entries || []).map(row => [row.id, row]));
  const rows = (after?.entries || []).map(row => {
    const prev = old.get(row.id);
    old.delete(row.id);
    if (!prev) return { id: row.id, action: 'add', version: row.version, status: row.status };
    const same = prev.version === row.version && prev.status === row.status && prev.sha256 === row.sha256;
    return same ? null : { id: row.id, action: 'update', version: row.version, status: row.status };
  }).filter(Boolean);
  for (const id of old.keys()) rows.push({ id, action: 'remove' });
  return rows;
}

function preview(bundle, appDir) {
  const result = { remote_updated: bundle.updated, signatures: bundle.signatures, changed: false, packs: null, market: null };
  for (const which of ['packs', 'market']) {
    const remote = bundle[which];
    if (!remote) continue;
    const before = localManifest(appDir, which);
    const rows = diff(before, remote);
    const changed = digestOf(before) !== digestOf(remote) || (before?.updated || '') !== remote.updated;
    result[which] = { updated: remote.updated, entries: remote.entries.length, changed, changes: rows.slice(0, 50) };
    if (changed) result.changed = true;
  }
  return result;
}

async function check({ appDir, dataDir, config, fetchImpl } = {}) {
  const app = pathsOf(appDir, dataDir).app;
  const cfg = config ? normalizeConfig(config) : readConfig(app);
  if (!cfg.manifest_url) fail('未配置清单地址');
  const raw = await download(cfg.manifest_url, fetchImpl);
  const bundle = parseBundle(raw, app, cfg);
  const report = preview(bundle, app);
  writeState(dataDir, { last_checked: new Date().toISOString(), remote_updated: bundle.updated,
    manifest_url: cfg.manifest_url, pending: report.changed ? report : null, signatures: bundle.signatures });
  return { config: cfg, ...report, pending: report.changed };
}

function apply({ appDir, dataDir, config, fetchImpl } = {}) {
  return (async () => {
    const checked = await check({ appDir, dataDir, config, fetchImpl });
    const cfg = checked.config;
    if (!checked.changed) return { applied: false, reason: '清单没有变化', ...checked };
    const raw = await download(cfg.manifest_url, fetchImpl);
    const bundle = parseBundle(raw, pathsOf(appDir).app, cfg);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(pathsOf(appDir, dataDir).data, 'market', 'backups', 'manifest', stamp);
    const app = pathsOf(appDir, dataDir).app;
    const written = [];
    for (const which of ['packs', 'market']) {
      if (!bundle[which]) continue;
      const file = path.join(app, which === 'packs' ? 'packs/index.json' : 'market/registry.json');
      if (fs.existsSync(file)) {
        fs.mkdirSync(backupDir, { recursive: true });
        fs.copyFileSync(file, path.join(backupDir, path.basename(path.dirname(file)) + '-' + path.basename(file)));
      }
      atomicWrite(file, JSON.stringify(bundle[which], null, 2) + '\n');
      written.push(which);
    }
    const state = writeState(dataDir, { last_applied: new Date().toISOString(), pending: null, applied_updated: bundle.updated });
    return { applied: true, written, backup: backupDir, preview: { packs: checked.packs, market: checked.market }, state };
  })();
}

async function maybeAutoCheck({ appDir, dataDir, fetchImpl } = {}) {
  const cfg = readConfig(appDir);
  if (!cfg.enabled || !cfg.manifest_url) return { skipped: 'disabled' };
  const state = readState(dataDir);
  const last = Date.parse(state.last_checked || '');
  if (Number.isFinite(last) && Date.now() - last < AUTO_INTERVAL_MS) return { skipped: 'recent' };
  try { return { ok: true, report: await check({ appDir, dataDir, config: cfg, fetchImpl }) }; }
  catch (e) {
    writeState(dataDir, { last_error: e.message || '检查失败' });
    return { ok: false, error: e.message || '检查失败' };
  }
}

module.exports = { readConfig, saveConfig, readState, check, apply, maybeAutoCheck, normalizeConfig, MAX_BYTES };