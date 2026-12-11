'use strict';
// 市场安装器：插件走可校验的 JSON 包，MCP 走带 mcp.json 的压缩包。
// 只处理 status=published 且未被静态清单验证拦截的条目；安装期间不执行包内代码。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const APP_PATHS = require('./paths');
const extensions = require('./extensions');
const plugins = require('./plugins');
const skills = require('./skills');
const packInstaller = require('./pack_installer');
const marketMcp = require('./market_mcp');
const signing = require('./signing');

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_PLUGIN_BUNDLE_BYTES = 10 * 1024 * 1024;
const MAX_SKILL_BUNDLE_BYTES = 10 * 1024 * 1024;
const MAX_MCP_MANIFEST_BYTES = 64 * 1024;
const MAX_LOCAL_MCP_BYTES = 10 * 1024 * 1024;

function copyMcpSource(source, target) {
  let bytes = 0;
  let entries = 0;
  function copy(dir, dest) {
    fs.mkdirSync(dest);
    for (const name of fs.readdirSync(dir)) {
      if (++entries > 300) fail('本地 MCP 包最多包含 300 个文件和目录');
      if (/[<>:"/\\|?*\x00-\x1f]/.test(name) || /[ .]$/.test(name)) fail('本地 MCP 包含不兼容的文件名');
      const from = path.join(dir, name), to = path.join(dest, name);
      const stat = fs.lstatSync(from);
      if (stat.isSymbolicLink()) fail('本地 MCP 包不能包含链接');
      if (stat.isDirectory()) { copy(from, to); continue; }
      if (!stat.isFile() || (bytes += stat.size) > MAX_LOCAL_MCP_BYTES) fail('本地 MCP 包文件无效或超过 10 MB');
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    }
  }
  copy(source, target);
}

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function plain(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function movePath(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.renameSync(src, dst); }
  catch (e) {
    if (e.code !== 'EXDEV' && e.code !== 'EPERM') throw e;
    fs.cpSync(src, dst, { recursive: true, dereference: false });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function sameSet(a, b) {
  const left = [...a].sort(), right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function samePermissions(a, b) {
  return ['workspace_read', 'workspace_write', 'network', 'subprocess'].every(key => a[key] === b[key]);
}

function versionAtLeast(current, minimum) {
  const split = value => String(value).split('.').slice(0, 3).map(part => parseInt(part, 10) || 0);
  const a = split(current), b = split(minimum);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}

function readJsonFile(file, maxBytes, label) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { fail(label + '缺失', 422); }
  if (!stat.isFile()) fail(label + '不是普通文件', 422);
  if (stat.size <= 0 || stat.size > maxBytes) fail(label + '大小无效', 422);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail(label + '无法解析', 422); }
}

function createMarketInstaller(options = {}) {
  const appDir = path.resolve(options.appDir || APP_PATHS.APP_DIR);
  const dataDir = path.resolve(options.dataDir || APP_PATHS.DATA_DIR);
  const loadCatalog = options.loadCatalog || (() => extensions.load());
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const allowHttp = options.allowHttp === true;
  const userRoot = path.join(dataDir, '.plugins');
  const userSkillRoot = path.join(dataDir, '.skills');
  const marketDir = path.join(dataDir, 'market');
  const stagingDir = path.join(marketDir, 'staging');
  const backupDir = path.join(marketDir, 'backups');
  const stateFile = path.join(marketDir, 'market-state.json');
  const pack = packInstaller.createInstaller({ appDir, dataDir, fetchImpl, allowHttp });
  const mcp = marketMcp.createMarketMcp({ dataDir });
  const locks = new Set();

  function stamp() {
    return new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
  }

  function readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!plain(raw) || raw.version !== 1 || !plain(raw.installs)) fail('市场安装状态无效', 500);
      return raw;
    } catch (e) {
      if (e.code === 'ENOENT') return { version: 1, installs: {} };
      if (e.statusCode) throw e;
      fail('市场安装状态无法解析', 500);
    }
  }

  function writeState(state) {
    fs.mkdirSync(marketDir, { recursive: true });
    const tmp = stateFile + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { flag: 'wx' });
    fs.renameSync(tmp, stateFile);
  }

  function entryOf(id) {
    if (!ID_RE.test(String(id))) fail('市场条目 ID 非法');
    let catalog;
    try { catalog = loadCatalog(); } catch (e) { fail(e.message, 500); }
    const entry = catalog.market.entries.find(row => row.id === id);
    if (!entry) fail('市场条目不存在', 404);
    return entry;
  }

  function checkPublished(entry, kind) {
    const label = kind === 'skill' ? 'Skill' : kind === 'plugin' ? '插件' : 'MCP';
    if (entry.kind !== kind) fail(`该条目不是${label}`);
    if (entry.status !== 'published') fail('该条目未发布下载，暂不可安装');
    if (!entry.urls.length || !entry.sha256) fail('条目缺少下载地址或校验值');
    let appVersion = '';
    try { appVersion = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version || ''; } catch {}
    if (appVersion && entry.min_app && !versionAtLeast(appVersion, entry.min_app)) fail(`该条目要求主程序 ${entry.min_app} 或更高`);
  }

  function pluginDest(id) {
    const dest = path.join(userRoot, id);
    if (!inside(userRoot, dest) || dest === userRoot) fail('插件目标目录越界', 500);
    return dest;
  }

  function mcpDest(id) {
    const dest = path.join(dataDir, 'mcp', id);
    if (!inside(path.join(dataDir, 'mcp'), dest)) fail('MCP 目标目录越界', 500);
    return dest;
  }

  function skillDest(id) {
    const dest = path.join(userSkillRoot, id);
    if (!inside(userSkillRoot, dest) || dest === userSkillRoot) fail('Skill 目标目录越界', 500);
    return dest;
  }

  function matchPlugin(bundle, entry) {
    const manifest = bundle.manifest;
    if (manifest.id !== entry.id) fail('插件包 ID 与清单不一致', 422);
    if (manifest.version !== entry.version) fail(`插件包版本 ${manifest.version} 与清单 ${entry.version} 不一致`, 422);
    if (manifest.engine !== entry.engine) fail('插件包执行引擎与清单不一致', 422);
    if (manifest.entry !== entry.entry) fail('插件包入口与清单不一致', 422);
    if (!sameSet(manifest.capabilities, entry.capabilities)) fail('插件包能力与清单不一致', 422);
    if (!samePermissions(manifest.permissions, entry.permissions)) fail('插件包权限与清单不一致', 422);
  }

  function matchSkill(bundle, entry) {
    if (bundle.name !== entry.id) fail('Skill 包名称与清单 ID 不一致', 422);
    if (bundle.version !== entry.version) fail(`Skill 包版本 ${bundle.version} 与清单 ${entry.version} 不一致`, 422);
    if (entry.engine !== 'skill-bundle' || entry.entry !== 'SKILL.md') fail('Skill 清单引擎或入口不规范', 422);
  }

  function matchMcp(raw, entry, root) {
    if (!plain(raw) || raw.schema_version !== 1 || raw.id !== entry.id) fail('MCP 清单标识与市场条目不一致', 422);
    if (raw.name !== entry.name) fail('MCP 名称与市场条目不一致', 422);
    if (raw.version !== entry.version) fail('MCP 版本与市场条目不一致', 422);
    if (raw.engine !== 'mcp-stdio') fail('MCP 引擎必须是 mcp-stdio', 422);
    if (raw.entry !== entry.entry) fail('MCP 入口与市场条目不一致', 422);
    if (!Array.isArray(raw.tools) || !sameSet(raw.tools.map(String), entry.tools)) fail('MCP 工具与市场条目不一致', 422);
    if (!plain(raw.permissions) || !samePermissions(raw.permissions, entry.permissions)) fail('MCP 权限与市场条目不一致', 422);
    const target = path.resolve(root, ...entry.entry.split('/'));
    if (!inside(root, target)) fail('MCP 入口越界', 422);
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.size <= 0) fail('MCP 入口缺失或非法', 422);
  }

  async function installPlugin(entry) {
    const id = entry.id;
    const work = path.join(stagingDir, `plugin-${id}-${stamp()}`);
    fs.mkdirSync(work, { recursive: true });
    const dest = pluginDest(id);
    const backup = path.join(backupDir, 'plugins', id, stamp());
    let movedOld = false;
    try {
      const file = path.join(work, 'plugin.download');
      const cap = entry.bytes != null ? Math.min(MAX_PLUGIN_BUNDLE_BYTES, Math.ceil(entry.bytes * 1.05) + 65536) : MAX_PLUGIN_BUNDLE_BYTES;
      const got = await packInstaller.downloadToFile(entry.urls[0], file, cap, { fetchImpl, allowHttp });
      if (got.sha256 !== entry.sha256) fail('SHA-256 校验失败，未启用', 422);
      signing.verifyEntry(entry, { sha256: got.sha256, bytes: got.bytes, appDir });
      const raw = readJsonFile(file, MAX_PLUGIN_BUNDLE_BYTES, '插件包');
      let bundle;
      try { bundle = plugins.validateBundle(raw); } catch (e) { fail('插件包无效：' + e.message, 422); }
      matchPlugin(bundle, entry);
      if (fs.existsSync(dest)) {
        if (fs.lstatSync(dest).isSymbolicLink()) fail('已有插件目录为链接，拒绝覆盖', 422);
        movePath(dest, backup);
        movedOld = true;
      }
      try {
        plugins.materialize(dataDir, [bundle]);
        const state = readState();
        state.installs[id] = { kind: 'plugin', version: bundle.manifest.version, sha256: bundle.sha256,
          downloaded_sha256: got.sha256, installed_at: new Date().toISOString(), dest, backup: movedOld ? backup : null };
        writeState(state);
      } catch (e) {
        if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
        if (movedOld && !fs.existsSync(dest)) {
          try { movePath(backup, dest); } catch {}
        }
        throw e;
      }
      return { id, kind: 'plugin', version: bundle.manifest.version, dest, sha256: bundle.sha256, backup: movedOld ? backup : null };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  async function installSkill(entry) {
    const id = entry.id;
    const work = path.join(stagingDir, `skill-${id}-${stamp()}`);
    fs.mkdirSync(work, { recursive: true });
    const dest = skillDest(id);
    const backup = path.join(backupDir, 'skills', id, stamp());
    let movedOld = false;
    try {
      const file = path.join(work, 'skill.download');
      const cap = entry.bytes != null ? Math.min(MAX_SKILL_BUNDLE_BYTES, Math.ceil(entry.bytes * 1.05) + 65536) : MAX_SKILL_BUNDLE_BYTES;
      const got = await packInstaller.downloadToFile(entry.urls[0], file, cap, { fetchImpl, allowHttp });
      if (got.sha256 !== entry.sha256) fail('SHA-256 校验失败，未启用', 422);
      signing.verifyEntry(entry, { sha256: got.sha256, bytes: got.bytes, appDir });
      const raw = readJsonFile(file, MAX_SKILL_BUNDLE_BYTES, 'Skill 包');
      let bundle;
      try { bundle = skills.validateBundle(raw); } catch (e) { fail('Skill 包无效：' + e.message, 422); }
      matchSkill(bundle, entry);
      if (fs.existsSync(dest)) {
        if (fs.lstatSync(dest).isSymbolicLink()) fail('已有 Skill 目录为链接，拒绝覆盖', 422);
        movePath(dest, backup);
        movedOld = true;
      }
      try {
        skills.materializeBundles(userSkillRoot, [bundle]);
        const state = readState();
        state.installs[id] = { kind: 'skill', version: bundle.version, sha256: bundle.sha256,
          downloaded_sha256: got.sha256, installed_at: new Date().toISOString(), dest, backup: movedOld ? backup : null };
        writeState(state);
      } catch (e) {
        if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
        if (movedOld && !fs.existsSync(dest)) {
          try { movePath(backup, dest); } catch {}
        }
        throw e;
      }
      return { id, kind: 'skill', version: bundle.version, dest, sha256: bundle.sha256, backup: movedOld ? backup : null };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  async function installMcp(entry) {
    const id = entry.id;
    const dest = mcpDest(id);
    const synthetic = {
      id, kind: 'mcp', version: entry.version, urls: entry.urls.slice(), sha256: entry.sha256, bytes: entry.bytes,
      signature: entry.signature, status: 'published', dest: `data/mcp/${id}`, platform: '', verify: ['mcp.json', entry.entry],
      validate: async root => matchMcp(readJsonFile(path.join(root, 'mcp.json'), MAX_MCP_MANIFEST_BYTES, 'MCP 清单'), entry, root),
    };
    const result = await pack.installEntry(synthetic);
    try { mcp.disable(id); } catch {}
    return { id, kind: 'mcp', version: result.version, dest, sha256: result.sha256, backup: result.backup };
  }

  async function install(id) {
    if (!ID_RE.test(String(id))) fail('市场条目 ID 非法');
    const entry = entryOf(id);
    if (!['skill', 'plugin', 'mcp'].includes(entry.kind)) fail('不支持的扩展类型');
    checkPublished(entry, entry.kind);
    if (locks.has(id)) fail('该条目正在安装，请稍候', 409);
    locks.add(id);
    try {
      if (entry.kind === 'skill') return await installSkill(entry);
      return entry.kind === 'plugin' ? await installPlugin(entry) : await installMcp(entry);
    } finally {
      locks.delete(id);
    }
  }

  function rollbackPlugin(id) {
    const state = readState();
    const record = state.installs[id];
    if (!record || record.kind !== 'plugin' || !record.backup) fail('没有可回滚的插件备份');
    if (!fs.existsSync(record.backup)) fail('插件备份已不存在，无法回滚');
    const dest = pluginDest(id);
    const trash = path.join(backupDir, 'plugins', id, 'rollback-' + stamp());
    let movedCurrent = false;
    if (fs.existsSync(dest)) {
      if (fs.lstatSync(dest).isSymbolicLink()) fail('当前插件目录为链接，拒绝回滚', 500);
      movePath(dest, trash);
      movedCurrent = true;
    }
    try {
      movePath(record.backup, dest);
    } catch (e) {
      if (movedCurrent && !fs.existsSync(dest)) {
        try { movePath(trash, dest); } catch {}
      }
      throw e;
    }
    fs.rmSync(trash, { recursive: true, force: true });
    delete state.installs[id];
    writeState(state);
    return { id, kind: 'plugin', dest };
  }

  async function rollbackMcp(id) {
    const result = await pack.rollback(id);
    try { mcp.disable(id); } catch {}
    return { id, kind: 'mcp', dest: result.dest };
  }

  function rollbackSkill(id) {
    const state = readState();
    const record = state.installs[id];
    if (!record || record.kind !== 'skill' || !record.backup) fail('没有可回滚的 Skill 备份');
    if (!fs.existsSync(record.backup)) fail('Skill 备份已不存在，无法回滚');
    const dest = skillDest(id);
    const trash = path.join(backupDir, 'skills', id, 'rollback-' + stamp());
    let movedCurrent = false;
    if (fs.existsSync(dest)) {
      if (fs.lstatSync(dest).isSymbolicLink()) fail('当前 Skill 目录为链接，拒绝回滚', 500);
      movePath(dest, trash);
      movedCurrent = true;
    }
    try {
      movePath(record.backup, dest);
    } catch (e) {
      if (movedCurrent && !fs.existsSync(dest)) {
        try { movePath(trash, dest); } catch {}
      }
      throw e;
    }
    fs.rmSync(trash, { recursive: true, force: true });
    delete state.installs[id];
    writeState(state);
    return { id, kind: 'skill', dest };
  }

  async function rollback(id) {
    if (!ID_RE.test(String(id))) fail('市场条目 ID 非法');
    if (locks.has(id)) fail('该条目正在安装，请稍候', 409);
    let kind = '';
    try { kind = entryOf(id).kind; } catch (e) { if (e.statusCode !== 404) throw e; }
    if (!kind) {
      try { kind = readState().installs[id]?.kind || ''; } catch {}
    }
    if (kind === 'skill') return rollbackSkill(id);
    if (kind === 'plugin') return rollbackPlugin(id);
    if (kind === 'mcp') return rollbackMcp(id);
    fail('该条目没有可回滚的安装记录');
  }

  function status(marketEntries) {
    let state;
    try { state = readState(); } catch { state = { installs: {} }; }
    const mcpEntries = (marketEntries || []).filter(entry => entry.kind === 'mcp');
    const mcpRows = new Map(pack.status(mcpEntries.map(entry => ({ id: entry.id, dest: `data/mcp/${entry.id}` }))).map(row => [row.id, row]));
    return (marketEntries || []).map(entry => {
      if (entry.kind === 'skill') {
        const store = state.installs[entry.id];
        let installed = false;
        try { installed = fs.existsSync(path.join(skillDest(entry.id), 'SKILL.md')); } catch {}
        return { id: entry.id, kind: 'skill', installed, version: store?.version || null,
          managed: !!store, backup: !!(store?.backup && fs.existsSync(store.backup)), installing: locks.has(entry.id),
          enabled: false, valid: installed };
      }
      if (entry.kind === 'mcp') {
        const row = mcpRows.get(entry.id) || {};
        const mcpState = mcp.status(entry.id);
        return { id: entry.id, kind: 'mcp', installed: !!row.installed, version: row.version || null,
          managed: !!row.managed, backup: !!row.backup, installing: !!row.installing || locks.has(entry.id),
          enabled: !!mcpState.enabled, valid: !!mcpState.installed };
      }
      const record = state.installs[entry.id];
      let installed = false;
      try { installed = fs.existsSync(pluginDest(entry.id)); } catch {}
      return { id: entry.id, kind: 'plugin', installed, version: record?.version || null,
        managed: !!record, backup: !!(record?.backup && fs.existsSync(record.backup)), installing: locks.has(entry.id),
        enabled: false, valid: installed };
    });
  }

  async function enableMcp(id, enabled) {
    if (typeof enabled !== 'boolean') fail('enabled 必须是布尔值');
    return enabled ? mcp.enable(id) : mcp.disable(id);
  }

  function importLocal(kind, source) {
    if (!['skill', 'plugin', 'mcp'].includes(kind)) fail('请选择扩展类型');
    if (typeof source !== 'string' || !path.isAbsolute(source)) fail('请填写扩展的绝对路径');
    let stat;
    try { stat = fs.lstatSync(source); } catch { fail('扩展源路径不存在', 404); }
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || kind === 'mcp'))) {
      fail('请选择扩展目录，Skill 和插件也可以选择 JSON 包');
    }
    const realSource = fs.realpathSync(source);
    if (stat.isDirectory() && inside(realSource, stagingDir)) fail('请选择扩展自己的子目录');
    fs.mkdirSync(stagingDir, { recursive: true });
    const work = fs.mkdtempSync(path.join(stagingDir, 'local-'));
    try {
      let id, version, staged;
      if (kind === 'skill') {
        const bundle = stat.isDirectory() ? skills.readSkillDir(realSource, { requireVersion: false })
          : skills.validateBundle(readJsonFile(realSource, MAX_SKILL_BUNDLE_BYTES, 'Skill 包'));
        id = bundle.name;
        version = bundle.version;
        staged = path.join(work, id);
        skills.materializeBundles(work, [bundle]);
      } else if (kind === 'plugin') {
        const bundle = stat.isDirectory() ? plugins.readDirBundle(realSource)
          : plugins.validateBundle(readJsonFile(realSource, MAX_PLUGIN_BUNDLE_BYTES, '插件包'));
        ({ id, version } = bundle.manifest);
        staged = path.join(work, '.plugins', id);
        plugins.materialize(work, [bundle]);
      } else {
        const manifest = readJsonFile(path.join(realSource, 'mcp.json'), MAX_MCP_MANIFEST_BYTES, 'MCP 清单');
        ({ id, version } = marketMcp.validateManifest(manifest, manifest.id));
        staged = path.join(work, 'mcp', id);
        fs.mkdirSync(path.dirname(staged));
        copyMcpSource(realSource, staged);
        marketMcp.createMarketMcp({ dataDir: work })._readManifest(id);
      }
      const dest = kind === 'skill' ? skillDest(id) : kind === 'plugin' ? pluginDest(id) : mcpDest(id);
      if (locks.has(id)) fail('该扩展正在安装', 409);
      const parent = path.dirname(dest);
      fs.mkdirSync(parent, { recursive: true });
      if (fs.lstatSync(parent).isSymbolicLink()) fail('扩展安装目录不能是链接', 422);
      // Do not overwrite either manual or market installations.
      try { fs.lstatSync(dest); fail('已有同 ID 的用户扩展，请先移走旧目录', 409); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (kind === 'mcp') mcp.disable(id);
      fs.renameSync(staged, dest);
      return { id, kind, version, dest };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  return { install, rollback, status, enableMcp, importLocal, _userRoot: userRoot, _userSkillRoot: userSkillRoot, _stateFile: stateFile, _mcp: mcp, _pack: pack };
}

const installer = createMarketInstaller();

module.exports = { createMarketInstaller, installer, MAX_PLUGIN_BUNDLE_BYTES };
