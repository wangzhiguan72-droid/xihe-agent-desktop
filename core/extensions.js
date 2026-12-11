'use strict';
// 扩展清单：解析 packs/index.json 与 market/registry.json，只做结构校验。
// 本模块不下载、不安装、不执行；下载由 pack_installer，插件/MCP 安装由 market_installer。
const fs = require('fs');
const path = require('path');
const APP_PATHS = require('./paths');

const PACKS_FILE = path.join(APP_PATHS.APP_DIR, 'packs', 'index.json');
const MARKET_FILE = path.join(APP_PATHS.APP_DIR, 'market', 'registry.json');
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 200;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const CAP_RE = /^[a-z][a-z0-9.-]{0,63}$/;
const PACK_KINDS = new Set(['knowledge', 'skills', 'templates', 'runtime']);
const MARKET_KINDS = new Set(['skill', 'plugin', 'mcp']);
const STATUSES = new Set(['bundled', 'published', 'planned']);

function fail(message) { throw new Error(message); }

function readManifest(file, label) {
  let stat;
  try { stat = fs.statSync(file); } catch { fail(`${label}清单缺失：${file}`); }
  if (!stat.isFile() || stat.size <= 0) fail(`${label}清单不是有效文件：${file}`);
  if (stat.size > MAX_BYTES) fail(`${label}清单超过 ${MAX_BYTES} 字节上限`);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`${label}清单无法解析：${e.message}`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${label}清单必须是 JSON 对象`);
  return raw;
}

function checkHeader(raw, label) {
  if (raw.schema_version !== 1) fail(`${label}清单 schema_version 必须为 1`);
  if (typeof raw.updated !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.updated)) fail(`${label}清单 updated 必须是 YYYY-MM-DD`);
  if (typeof raw.app_min !== 'string' || !raw.app_min) fail(`${label}清单 app_min 缺失`);
  if (raw.note != null && typeof raw.note !== 'string') fail(`${label}清单 note 必须是字符串`);
  if (!Array.isArray(raw.entries)) fail(`${label}清单 entries 必须是数组`);
  if (raw.entries.length > MAX_ENTRIES) fail(`${label}清单条目超过 ${MAX_ENTRIES} 个`);
}

function text(value, field, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) fail(`${label} ${field} 必须是 1–2000 字符的字符串`);
  return value;
}

function idOf(value, label) {
  if (typeof value !== 'string' || !ID_RE.test(value)) fail(`${label} id 非法：${String(value).slice(0, 80)}`);
  return value;
}

function common(entry, label, kinds, minApp) {
  idOf(entry.id, label);
  text(entry.name, 'name', label);
  text(entry.version, 'version', label);
  if (!kinds.has(entry.kind)) fail(`${label} ${entry.id} kind 非法`);
  if (!STATUSES.has(entry.status)) fail(`${label} ${entry.id} status 非法`);
  text(entry.description, 'description', label);
  text(entry.min_app == null ? minApp : entry.min_app, 'min_app', label);
  if (!Array.isArray(entry.urls) || entry.urls.length > 5) fail(`${label} ${entry.id} urls 必须是 ≤5 的数组`);
  for (const url of entry.urls) {
    let parsed;
    try { parsed = new URL(url); } catch { fail(`${label} ${entry.id} 含非法 URL`); }
    if (parsed.protocol !== 'https:') fail(`${label} ${entry.id} 只允许 https 下载地址`);
  }
  if (entry.sha256 != null && (typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256))) {
    fail(`${label} ${entry.id} sha256 必须是 64 位小写十六进制或 null`);
  }
  if (entry.status === 'published' && (!entry.urls.length || !entry.sha256)) fail(`${label} ${entry.id} published 必须同时有 https 地址和 sha256`);
  if (entry.status !== 'published' && (entry.urls.length || entry.sha256 != null)) fail(`${label} ${entry.id} ${entry.status} 不得带下载地址或 sha256`);
}

function signatureOf(entry, label) {
  if (entry.signature == null) return null;
  const sig = entry.signature;
  if (!sig || typeof sig !== 'object' || Array.isArray(sig)) fail(`${label} ${entry.id} signature 必须是对象`);
  if (Object.keys(sig).some(key => !['alg', 'key_id', 'value'].includes(key))) fail(`${label} ${entry.id} signature 字段无效`);
  if (sig.alg !== 'ed25519') fail(`${label} ${entry.id} signature.alg 只支持 ed25519`);
  if (typeof sig.key_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sig.key_id)) fail(`${label} ${entry.id} signature.key_id 非法`);
  if (typeof sig.value !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sig.value)
      || Buffer.from(sig.value, 'base64').length !== 64) fail(`${label} ${entry.id} signature.value 必须是 64 字节 Ed25519 签名`);
  return { alg: 'ed25519', key_id: sig.key_id, value: sig.value };
}

function validatePacks(raw) {
  checkHeader(raw, '资料包');
  const seen = new Set();
  const entries = raw.entries.map((entry, index) => {
    const label = `资料包条目 #${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`${label} 必须是对象`);
    common(entry, label, PACK_KINDS, raw.app_min);
    const signature = signatureOf(entry, label);
    if (seen.has(entry.id)) fail(`资料包 id 重复：${entry.id}`);
    seen.add(entry.id);
    if (entry.bytes != null && (!Number.isInteger(entry.bytes) || entry.bytes < 0)) fail(`${label} ${entry.id} bytes 必须是非负整数或 null`);
    const verify = entry.verify == null ? [] : entry.verify;
    if (!Array.isArray(verify) || verify.length > 50) fail(`${label} ${entry.id} verify 必须是最多 50 项的数组`);
    for (const rel of verify) {
      if (typeof rel !== 'string' || rel.length > 300 || rel.includes('\\') || rel.includes('\0')) fail(`${label} ${entry.id} verify 路径非法`);
      if (rel !== '.' && rel.split('/').some(part => !part || part === '..' || part === '.')) fail(`${label} ${entry.id} verify 路径非法：${rel}`);
    }
    const platform = entry.platform == null ? '' : entry.platform;
    if (typeof platform !== 'string' || !/^[a-z0-9-]{0,40}$/.test(platform)) fail(`${label} ${entry.id} platform 非法`);
    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      version: entry.version,
      status: entry.status,
      bytes: entry.bytes == null ? null : entry.bytes,
      sha256: entry.sha256 || null,
      urls: entry.urls.slice(),
      dest: text(entry.dest, 'dest', label),
      verify: verify.slice(),
      platform,
      license: entry.license == null || entry.license === '' ? '' : text(entry.license, 'license', label),
      description: entry.description,
      signature,
    };
  });
  return { schema_version: 1, updated: raw.updated, app_min: raw.app_min, note: raw.note || '', entries };
}

function validateMarket(raw) {
  checkHeader(raw, '扩展市场');
  const seen = new Set();
  const entries = raw.entries.map((entry, index) => {
    const label = `市场条目 #${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`${label} 必须是对象`);
    common(entry, label, MARKET_KINDS, raw.app_min);
    const signature = signatureOf(entry, label);
    if (seen.has(entry.id)) fail(`市场 id 重复：${entry.id}`);
    seen.add(entry.id);
    if (!Array.isArray(entry.capabilities) || !entry.capabilities.length || entry.capabilities.length > 16) fail(`${label} ${entry.id} capabilities 必须是 1–16 个能力`);
    for (const cap of entry.capabilities) if (typeof cap !== 'string' || !CAP_RE.test(cap)) fail(`${label} ${entry.id} 能力名非法：${String(cap).slice(0, 80)}`);
    const permissions = entry.permissions;
    if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) fail(`${label} ${entry.id} permissions 缺失`);
    for (const key of ['workspace_read', 'workspace_write', 'network', 'subprocess']) {
      if (typeof permissions[key] !== 'boolean') fail(`${label} ${entry.id} permissions.${key} 必须是布尔值`);
    }
    if (typeof entry.verified !== 'boolean') fail(`${label} ${entry.id} verified 必须是布尔值`);
    if (entry.status === 'planned' && entry.verified) fail(`${label} ${entry.id} planned 不能标为已验证`);
    if (entry.bytes != null && (!Number.isInteger(entry.bytes) || entry.bytes < 0)) fail(`${label} ${entry.id} bytes 必须是非负整数或 null`);
    text(entry.engine, 'engine', label);
    const entryPath = entry.entry == null ? '' : entry.entry;
    if (typeof entryPath !== 'string' || entryPath.length > 300 || entryPath.includes('\\') || entryPath.includes('\0')) fail(`${label} ${entry.id} entry 路径非法`);
    if (entryPath && entryPath.split('/').some(part => !part || part === '.' || part === '..' || /[:*?"<>|\x00-\x1f]/.test(part))) fail(`${label} ${entry.id} entry 路径非法：${entryPath}`);
    const tools = entry.tools == null ? [] : entry.tools;
    if (!Array.isArray(tools) || tools.length > 32) fail(`${label} ${entry.id} tools 必须是最多 32 项的数组`);
    for (const tool of tools) if (typeof tool !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tool)) fail(`${label} ${entry.id} 工具名非法`);
    if (entry.status === 'published') {
      if (!entry.verified) fail(`${label} ${entry.id} published 必须标记已验证`);
      if (!entryPath) fail(`${label} ${entry.id} published 必须声明 entry`);
      if (entry.kind === 'skill' && (entryPath !== 'SKILL.md' || entry.engine !== 'skill-bundle')) fail(`${label} ${entry.id} Skill 入口必须是 SKILL.md 且引擎为 skill-bundle`);
      if (entry.kind === 'plugin' && !/\.(?:py|png|jpe?g|webp)$/i.test(entryPath)) fail(`${label} ${entry.id} 插件入口必须是脚本或静态图片`);
      if (entry.kind === 'mcp' && (!entryPath.endsWith('.js') || !tools.length)) fail(`${label} ${entry.id} MCP 入口必须是 .js 且声明工具`);
    }
    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      version: entry.version,
      status: entry.status,
      capabilities: entry.capabilities.slice(),
      engine: entry.engine,
      entry: entryPath,
      tools: tools.slice(),
      permissions: {
        workspace_read: permissions.workspace_read,
        workspace_write: permissions.workspace_write,
        network: permissions.network,
        subprocess: permissions.subprocess,
      },
      min_app: entry.min_app,
      verified: entry.verified,
      bytes: entry.bytes == null ? null : entry.bytes,
      urls: entry.urls.slice(),
      sha256: entry.sha256 || null,
      homepage: entry.homepage == null || entry.homepage === '' ? '' : text(entry.homepage, 'homepage', label),
      description: entry.description,
      signature,
    };
  });
  return { schema_version: 1, updated: raw.updated, app_min: raw.app_min, note: raw.note || '', entries };
}

function load() {
  const packs = validatePacks(readManifest(PACKS_FILE, '资料包'));
  const market = validateMarket(readManifest(MARKET_FILE, '扩展市场'));
  return {
    ok: true,
    packs,
    market,
    counts: {
      packs: packs.entries.length,
      bundled: packs.entries.filter(e => e.status === 'bundled').length,
      published: packs.entries.filter(e => e.status === 'published').length,
      planned: packs.entries.filter(e => e.status === 'planned').length,
      market: market.entries.length,
    },
  };
}

module.exports = { load, validatePacks, validateMarket, PACKS_FILE, MARKET_FILE, MAX_BYTES };