'use strict';
// 市场 MCP 运行时：只运行显式启用、入口指纹未变的已安装服务。
// 模型不能指定命令、参数、工作目录或环境变量；只能调用 mcp.json 声明的工具名。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const APP_PATHS = require('./paths');

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOOL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
const MAX_ARGS_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 45000;
const PROTOCOL_VERSION = '2024-11-05';
const MANIFEST_KEYS = ['schema_version', 'id', 'name', 'version', 'engine', 'entry', 'tools', 'permissions', 'description'];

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

function safeRel(value) {
  if (typeof value !== 'string' || !value || value.length > 300 || value.includes('\\') || value.includes('\0')) return false;
  return value.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\/:*?"<>|\x00-\x1f]/.test(part));
}

function fileHash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 纯清单校验：发布器在打包前就能用，不依赖安装目录。
function validateManifest(raw, id) {
  if (!plain(raw) || Object.keys(raw).some(key => !MANIFEST_KEYS.includes(key))) fail('MCP 清单字段无效', 422);
  if (typeof id !== 'string' || !ID_RE.test(id) || raw.schema_version !== 1 || raw.id !== id || raw.engine !== 'mcp-stdio') fail('MCP 清单标识无效', 422);
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 100) fail('MCP 清单名称无效', 422);
  if (typeof raw.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(raw.version)) fail('MCP 清单版本无效', 422);
  if (raw.description != null && (typeof raw.description !== 'string' || raw.description.length > 2000)) fail('MCP 清单描述无效', 422);
  if (!safeRel(raw.entry) || !raw.entry.endsWith('.js')) fail('MCP 入口必须是相对 .js 路径', 422);
  if (!Array.isArray(raw.tools) || !raw.tools.length || raw.tools.length > 32) fail('MCP 工具清单必须是 1–32 项', 422);
  const seen = new Set();
  for (const tool of raw.tools) {
    if (typeof tool !== 'string' || !TOOL_RE.test(tool) || seen.has(tool)) fail('MCP 工具名非法或重复', 422);
    seen.add(tool);
  }
  if (!plain(raw.permissions)) fail('MCP 权限缺失', 422);
  for (const key of ['workspace_read', 'workspace_write', 'network', 'subprocess']) {
    if (typeof raw.permissions[key] !== 'boolean') fail('MCP 权限字段无效', 422);
  }
  return raw;
}

function childEnv() {
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR',
    'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'COMSPEC'];
  const env = {};
  for (const key of keep) if (typeof process.env[key] === 'string') env[key] = process.env[key];
  env.ELECTRON_RUN_AS_NODE = '1';
  env.NO_COLOR = '1';
  return env;
}

function createMarketMcp(options = {}) {
  const dataDir = path.resolve(options.dataDir || APP_PATHS.DATA_DIR);
  const mcpDir = path.join(dataDir, 'mcp');
  const enabledFile = path.join(mcpDir, 'enabled.json');

  function rootOf(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) fail('MCP ID 非法');
    const root = path.join(mcpDir, id);
    let real;
    try { real = fs.realpathSync(root); } catch { fail('MCP 未安装：' + id, 404); }
    if (!inside(fs.realpathSync(mcpDir), real) || real === fs.realpathSync(mcpDir)) fail('MCP 目录越界', 500);
    if (!fs.statSync(real).isDirectory()) fail('MCP 目录无效', 500);
    return real;
  }

  function checkFile(root, rel, maxBytes, label) {
    if (!safeRel(rel)) fail(label + '路径非法');
    let file;
    try { file = fs.realpathSync(path.join(root, ...rel.split('/'))); } catch { fail(label + '缺失', 422); }
    if (!inside(root, file)) fail(label + '越界', 422);
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) fail(label + '不是普通文件', 422);
    if (stat.size <= 0 || stat.size > maxBytes) fail(label + '大小无效', 422);
    return file;
  }

  function readManifest(id) {
    const root = rootOf(id);
    const manifestFile = checkFile(root, 'mcp.json', MAX_MANIFEST_BYTES, 'MCP 清单');
    let raw;
    try { raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { fail('MCP 清单无法解析', 422); }
    validateManifest(raw, id);
    const entry = checkFile(root, raw.entry, MAX_ENTRY_BYTES, 'MCP 入口');
    return { id, root, manifestFile, manifest: raw, entry, entrySha256: fileHash(entry) };
  }

  function readEnabled() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(enabledFile, 'utf8')); } catch { return { version: 1, servers: {} }; }
    if (!plain(raw) || raw.version !== 1 || !plain(raw.servers)) return { version: 1, servers: {} };
    return raw;
  }

  function writeEnabled(state) {
    fs.mkdirSync(mcpDir, { recursive: true });
    const tmp = enabledFile + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { flag: 'wx' });
    fs.renameSync(tmp, enabledFile);
  }

  function enabledRecord(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const record = readEnabled().servers[id];
    if (!plain(record) || typeof record.version !== 'string' || typeof record.entry !== 'string'
        || typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) return null;
    return record;
  }

  function isEnabled(installed, id) {
    const record = enabledRecord(id);
    return !!(record && installed && record.version === installed.manifest.version
      && record.entry === installed.manifest.entry && record.sha256 === installed.entrySha256);
  }

  function list() {
    let names = [];
    try {
      names = fs.readdirSync(mcpDir, { withFileTypes: true })
        .filter(ent => ent.isDirectory() && ID_RE.test(ent.name)).map(ent => ent.name).sort();
    } catch { /* 没有安装目录 */ }
    return names.map(id => {
      try {
        const installed = readManifest(id);
        return { id, name: installed.manifest.name, version: installed.manifest.version, entry: installed.manifest.entry,
          tools: installed.manifest.tools.slice(), permissions: { ...installed.manifest.permissions },
          enabled: isEnabled(installed, id), valid: true, reason: '' };
      } catch (e) {
        return { id, name: id, version: '', entry: '', tools: [], permissions: null, enabled: false, valid: false, reason: e.message };
      }
    });
  }

  function status(id) {
    try {
      const installed = readManifest(id);
      return { id, installed: true, enabled: isEnabled(installed, id), version: installed.manifest.version,
        tools: installed.manifest.tools.slice() };
    } catch (e) {
      return { id, installed: false, enabled: false, version: '', tools: [], reason: e.message };
    }
  }

  function enable(id) {
    const installed = readManifest(id);
    const state = readEnabled();
    state.version = 1;
    state.servers[id] = { version: installed.manifest.version, entry: installed.manifest.entry, sha256: installed.entrySha256 };
    writeEnabled(state);
    return { id, enabled: true, version: installed.manifest.version, tools: installed.manifest.tools.slice() };
  }

  function disable(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) fail('MCP ID 非法');
    const state = readEnabled();
    if (state.servers[id]) {
      delete state.servers[id];
      writeEnabled(state);
    }
    return { id, enabled: false };
  }

  async function call(id, tool, args = {}) {
    const record = enabledRecord(id);
    if (!record) return { ok: false, error: 'MCP 未启用：' + id };
    let installed;
    try { installed = readManifest(id); } catch (e) { return { ok: false, error: e.message }; }
    if (!isEnabled(installed, id)) return { ok: false, error: 'MCP 内容已变化，请重新启用：' + id };
    if (typeof tool !== 'string' || !installed.manifest.tools.includes(tool)) return { ok: false, error: 'MCP 未声明该工具：' + String(tool).slice(0, 80) };
    if (args == null) args = {};
    if (!plain(args)) return { ok: false, error: 'MCP 工具参数必须是对象' };
    let payload;
    try { payload = JSON.stringify(args); } catch { return { ok: false, error: 'MCP 工具参数无法序列化' }; }
    if (Buffer.byteLength(payload, 'utf8') > MAX_ARGS_BYTES) return { ok: false, error: 'MCP 工具参数过大' };
    return new Promise(resolve => {
      let child;
      try {
        child = spawn(process.execPath, [installed.entry], {
          cwd: installed.root, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: childEnv(),
        });
      } catch { resolve({ ok: false, error: 'MCP 无法启动' }); return; }
      let settled = false, buffer = '', bytes = 0, stage = 0;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.stdin.destroy(); } catch {}
        try { child.kill(); } catch {}
        resolve(result);
      };
      const send = (rid, method, params) => {
        if (child.stdin.destroyed) return;
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...(rid == null ? {} : { id: rid }), method, ...(params == null ? {} : { params }) }) + '\n');
        } catch { finish({ ok: false, error: 'MCP 输入通道关闭' }); }
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'MCP 响应超时' }), TIMEOUT_MS);
      child.on('error', () => finish({ ok: false, error: 'MCP 无法启动' }));
      child.on('close', () => finish({ ok: false, error: 'MCP 提前退出' }));
      child.stdin.on('error', () => finish({ ok: false, error: 'MCP 输入通道关闭' }));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        bytes += Buffer.byteLength(chunk, 'utf8');
        if (bytes > MAX_OUTPUT_BYTES) { finish({ ok: false, error: 'MCP 返回内容过大' }); return; }
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0 && !settled) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let response;
          try { response = JSON.parse(line); } catch { finish({ ok: false, error: 'MCP 协议响应无效' }); break; }
          if (!plain(response) || response.jsonrpc !== '2.0') { finish({ ok: false, error: 'MCP 协议响应无效' }); break; }
          if (stage === 0 && response.id === 1) {
            if (response.error || typeof response.result?.protocolVersion !== 'string'
                || !plain(response.result?.capabilities) || !response.result.capabilities.tools) {
              finish({ ok: false, error: 'MCP 初始化失败或不支持工具' }); break;
            }
            stage = 1;
            send(null, 'notifications/initialized');
            send(2, 'tools/list');
          } else if (stage === 1 && response.id === 2) {
            if (!Array.isArray(response.result?.tools) || !response.result.tools.some(row => row?.name === tool)) {
              finish({ ok: false, error: 'MCP 运行时未提供该工具' }); break;
            }
            stage = 2;
            send(3, 'tools/call', { name: tool, arguments: args });
          } else if (stage === 2 && response.id === 3) {
            if (response.error || !plain(response.result) || response.result.isError) { finish({ ok: false, error: 'MCP 工具调用失败' }); break; }
            finish({ ok: true, server: id, tool, content: Array.isArray(response.result.content) ? response.result.content : [],
              structuredContent: plain(response.result.structuredContent) ? response.result.structuredContent : null });
          }
        }
      });
      send(1, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'xihe-agent', version: '2.11.0' } });
    });
  }

  return { list, status, enable, disable, call, _mcpDir: mcpDir, _enabledFile: enabledFile, _readManifest: readManifest };
}

const mcp = createMarketMcp();

module.exports = { createMarketMcp, validateManifest, mcp, MAX_OUTPUT_BYTES, TIMEOUT_MS };
