'use strict';
// 发布器：把本地目录变成可上传资产，计算 SHA-256，并生成/校验市场或资料包条目。
// 本模块不上传、不执行包内代码，也不把没有真实 https 地址的条目写成 published。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const skills = require('./skills');
const plugins = require('./plugins');
const extensions = require('./extensions');
const marketMcp = require('./market_mcp');
const signing = require('./signing');

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const DEST_PREFIXES = ['vendor', 'data', 'knowledge', 'skills', 'templates', 'contest_packages'];
const DEFAULT_MIN_APP = '2.11.0';

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function assertNoLinks(root) {
  const realRoot = fs.realpathSync(root);
  const walk = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) fail(`目录包含链接，不能发布：${path.relative(root, full)}`);
      if (!inside(realRoot, fs.realpathSync(full))) fail('目录真实路径越界');
      if (ent.isDirectory()) walk(full);
      else if (!ent.isFile()) fail('目录包含非普通文件');
    }
  };
  walk(root);
}

function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function safeVersion(value) {
  if (typeof value !== 'string' || !VERSION_RE.test(value)) fail('版本号非法');
  return value;
}

function safeId(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) fail('ID 非法');
  return value;
}

function safeAssetName(id, version, ext) {
  const clean = String(version).replace(/[^A-Za-z0-9._+-]/g, '_');
  return `${id}-${clean}.${ext}`;
}

function tarBin() {
  const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(systemTar) ? systemTar : 'tar';
}

function zipDir(source, outFile) {
  if (fs.existsSync(outFile)) fs.rmSync(outFile, { force: true });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const parent = path.dirname(source);
  const base = path.basename(source);
  if (process.platform === 'win32') {
    const run = spawnSync(tarBin(), ['-a', '-c', '-f', outFile, '-C', parent, base], { windowsHide: true, encoding: 'utf8' });
    if (run.status !== 0) fail(`打包失败：${(run.stderr || run.stdout || '').slice(0, 500)}`, 500);
    return;
  }
  const run = spawnSync('zip', ['-qr', outFile, '.'], { cwd: source, windowsHide: true, encoding: 'utf8' });
  if (run.status !== 0) fail(`打包失败：${(run.stderr || run.stdout || '').slice(0, 500)}`, 500);
}

function readDirSource(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) fail('源目录须为绝对路径');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail('源目录不存在');
  if (fs.lstatSync(dir).isSymbolicLink()) fail('源目录不能是链接');
  assertNoLinks(dir);
  return fs.realpathSync(dir);
}

function skillAsset(id, dir, options) {
  const bundle = skills.readSkillDir(dir);
  if (options.id && options.id !== bundle.name) fail(`Skill 名称 ${bundle.name} 与 --id ${options.id} 不一致`);
  if (options.version && options.version !== bundle.version) fail(`Skill 版本 ${bundle.version} 与 --version ${options.version} 不一致`);
  if (!ID_RE.test(bundle.name)) fail('Skill 名称必须是小写 ID 形式，才能作为市场 ID');
  const capabilities = options.capabilities?.length ? options.capabilities : ['modeling.contest'];
  const entry = {
    id: bundle.name,
    name: options.name || bundle.name,
    kind: 'skill',
    version: bundle.version,
    status: 'published',
    capabilities,
    engine: 'skill-bundle',
    entry: 'SKILL.md',
    tools: [],
    permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false },
    min_app: options.minApp || DEFAULT_MIN_APP,
    verified: true,
    urls: [],
    sha256: null,
    homepage: options.homepage || '',
    description: options.description || `Skill：${bundle.name}`,
  };
  return { bundle, entry, assetExt: 'json', content: JSON.stringify(bundle, null, 2) + '\n' };
}

function pluginAsset(id, dir, options) {
  const bundle = plugins.readDirBundle(dir);
  const manifest = bundle.manifest;
  if (options.id && options.id !== manifest.id) fail(`插件 ID ${manifest.id} 与 --id ${options.id} 不一致`);
  if (options.version && options.version !== manifest.version) fail(`插件版本 ${manifest.version} 与 --version ${options.version} 不一致`);
  const entry = {
    id: manifest.id,
    name: options.name || manifest.label,
    kind: 'plugin',
    version: manifest.version,
    status: 'published',
    capabilities: manifest.capabilities.slice(),
    engine: manifest.engine,
    entry: manifest.entry,
    tools: [],
    permissions: { ...manifest.permissions },
    min_app: options.minApp || DEFAULT_MIN_APP,
    verified: true,
    urls: [],
    sha256: null,
    homepage: options.homepage || '',
    description: options.description || `插件：${manifest.label}`,
  };
  return { bundle, entry, assetExt: 'json', content: JSON.stringify(bundle, null, 2) + '\n' };
}

function mcpAsset(id, dir, options) {
  const root = readDirSource(dir);
  const manifestFile = path.join(root, 'mcp.json');
  if (!fs.existsSync(manifestFile) || !fs.statSync(manifestFile).isFile()) fail('MCP 源目录缺少 mcp.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { fail('mcp.json 无法解析'); }
  marketMcp.validateManifest(raw, raw.id);
  if (options.id && options.id !== raw.id) fail(`MCP ID ${raw.id} 与 --id ${options.id} 不一致`);
  if (options.version && options.version !== raw.version) fail(`MCP 版本 ${raw.version} 与 --version ${options.version} 不一致`);
  const entryFile = path.resolve(root, ...raw.entry.split('/'));
  if (!inside(root, entryFile) || !fs.existsSync(entryFile) || !fs.statSync(entryFile).isFile()) fail('MCP 入口文件缺失');
  const capabilities = options.capabilities?.length ? options.capabilities : ['mcp.tools'];
  const entry = {
    id: raw.id,
    name: options.name || raw.name,
    kind: 'mcp',
    version: raw.version,
    status: 'published',
    capabilities,
    engine: 'mcp-stdio',
    entry: raw.entry,
    tools: raw.tools.slice(),
    permissions: { ...raw.permissions },
    min_app: options.minApp || DEFAULT_MIN_APP,
    verified: true,
    urls: [],
    sha256: null,
    homepage: options.homepage || '',
    description: options.description || raw.description || `MCP：${raw.name}`,
  };
  return { bundle: raw, entry, assetExt: 'zip', source: root };
}

function packAsset(id, dir, options) {
  const root = readDirSource(dir);
  if (!options.packKind || !['knowledge', 'skills', 'templates', 'runtime'].includes(options.packKind)) fail('资料包 --pack-kind 必须是 knowledge/skills/templates/runtime');
  if (!options.dest || typeof options.dest !== 'string') fail('资料包需要 --dest');
  if (path.isAbsolute(options.dest) || /^[A-Za-z]:/.test(options.dest) || options.dest.split('/').some(part => !part || part === '.' || part === '..')) fail('--dest 必须是安全的相对路径');
  if (!DEST_PREFIXES.some(prefix => options.dest === prefix || options.dest.startsWith(prefix + '/'))) fail('--dest 不在可安装目录白名单内');
  if (options.dest === 'data') fail('--dest 不能是 data 根目录');
  const verify = options.verify?.length ? options.verify : ['.'];
  for (const rel of verify) {
    const target = rel === '.' ? root : path.resolve(root, rel);
    if (!inside(root, target) || !fs.existsSync(target)) fail(`资料包缺少 --verify 内容：${rel}`);
  }
  const entry = {
    id: safeId(id),
    name: options.name || id,
    kind: options.packKind,
    version: safeVersion(options.version || '1'),
    bytes: 0,
    sha256: null,
    urls: [],
    dest: options.dest,
    verify,
    platform: options.platform || '',
    status: 'published',
    license: options.license || '',
    description: options.description || `资料包：${id}`,
  };
  return { bundle: null, entry, assetExt: 'zip', source: root };
}

function buildAsset(options = {}) {
  const kind = String(options.kind || '');
  if (!['skill', 'plugin', 'mcp', 'pack'].includes(kind)) fail('--kind 必须是 skill/plugin/mcp/pack');
  const outDir = path.resolve(options.outDir || path.join(process.cwd(), 'release', 'market'));
  fs.mkdirSync(outDir, { recursive: true });
  let result;
  if (kind === 'skill') result = skillAsset(options.id, readDirSource(options.dir), options);
  else if (kind === 'plugin') result = pluginAsset(options.id, readDirSource(options.dir), options);
  else if (kind === 'mcp') result = mcpAsset(options.id, options.dir, options);
  else result = packAsset(options.id, options.dir, options);
  const id = result.entry.id;
  const version = result.entry.version;
  const assetName = safeAssetName(id, version, result.assetExt);
  const assetFile = path.join(outDir, assetName);
  if (result.content != null) {
    if (fs.existsSync(assetFile)) fs.rmSync(assetFile, { force: true });
    fs.writeFileSync(assetFile, result.content, 'utf8');
  } else {
    zipDir(result.source, assetFile);
  }
  const assetBytes = fs.statSync(assetFile).size;
  const assetSha = shaFile(assetFile);
  result.entry.bytes = assetBytes;
  result.entry.sha256 = assetSha;
  if (!SHA_RE.test(result.entry.sha256)) fail('SHA-256 计算失败', 500);
  result.entry.urls = Array.isArray(options.urls) ? options.urls.slice() : (options.url ? [options.url] : []);
  if (result.entry.urls.length) {
    for (const url of result.entry.urls) {
      let parsed;
      try { parsed = new URL(url); } catch { fail('下载地址无效'); }
      if (parsed.protocol !== 'https:') fail('下载地址只允许 https');
    }
  }
  const registryReady = result.entry.urls.length > 0;
  if (options.signKey) {
    if (!registryReady) fail('草稿条目没有 https 地址，不能签名');
    let privateKey;
    try { privateKey = crypto.createPrivateKey(fs.readFileSync(path.resolve(options.signKey))); }
    catch (e) { fail(`签名私钥无法读取：${e.message}`); }
    const publicKey = crypto.createPublicKey(privateKey);
    const keyId = options.signKeyId || signing.keyIdOfPublic(publicKey);
    result.entry.signature = signing.signEntry(result.entry, privateKey, keyId);
    result.signer = { key_id: keyId, public_key: signing.exportPublicKey(publicKey) };
  }
  const uploadEntry = registryReady ? result.entry : {
    ...result.entry, status: 'planned', verified: false, sha256: null, bytes: 0,
  };
  const summary = {
    ok: true,
    kind,
    id,
    version,
    asset: assetFile,
    asset_bytes: assetBytes,
    asset_sha256: assetSha,
    registry_ready: registryReady,
    registry_entry: uploadEntry,
    ...(result.signer ? { signer: result.signer } : {}),
    upload: registryReady ? { urls: result.entry.urls } : { required: '上传后传入 --url <https地址> 再写清单' },
  };
  const checksumFile = assetFile + '.sha256';
  fs.writeFileSync(checksumFile, `${assetSha}  ${assetName}\n`, 'utf8');
  summary.checksum = checksumFile;
  return summary;
}

function registryForKind(kind) {
  return kind === 'pack' ? 'packs' : 'market';
}

function validateEntry(kind, entry) {
  const raw = { schema_version: 1, updated: new Date().toISOString().slice(0, 10),
    app_min: entry.min_app || DEFAULT_MIN_APP, entries: [entry] };
  if (kind === 'pack') extensions.validatePacks(raw);
  else extensions.validateMarket(raw);
  return true;
}

function upsertRegistry({ appDir, kind, entry, file }) {
  const target = path.resolve(file || path.join(appDir, registryForKind(kind) === 'packs' ? 'packs/index.json' : 'market/registry.json'));
  let raw;
  try { raw = JSON.parse(fs.readFileSync(target, 'utf8')); } catch (e) { fail(`清单无法读取：${e.message}`, 500); }
  if (!raw || !Array.isArray(raw.entries)) fail('清单 entries 无效', 500);
  const next = raw.entries.filter(row => row.id !== entry.id);
  next.push(entry);
  const candidate = { ...raw, updated: new Date().toISOString().slice(0, 10), entries: next };
  try {
    if (kind === 'pack') extensions.validatePacks(candidate);
    else extensions.validateMarket(candidate);
  } catch (e) { fail(`清单校验失败：${e.message}`, 422); }
  const backup = `${target}.bak-${stamp()}`;
  fs.copyFileSync(target, backup);
  const tmp = `${target}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(candidate, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(tmp, target);
  return { file: target, backup };
}

module.exports = { buildAsset, upsertRegistry, validateEntry, zipDir, DEST_PREFIXES };