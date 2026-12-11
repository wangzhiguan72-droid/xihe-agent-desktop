'use strict';
// 资料包安装器：下载到暂存区 -> SHA-256 校验 -> 解包路径校验 -> 备份切换 -> 可回滚。
// 只处理清单里 status=published 且带固定地址/指纹的包；不执行包内脚本。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const APP_PATHS = require('./paths');
const extensions = require('./extensions');
const signing = require('./signing');

const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 200000;
const MAX_EXPANDED_BYTES = 16 * 1024 * 1024 * 1024;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DEST_PREFIXES = ['vendor', 'data', 'knowledge', 'skills', 'templates', 'contest_packages'];

function fail(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  throw error;
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function safeArchiveName(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 1000 || raw.includes('\0') || raw.includes('\\')) fail('压缩包内含非法路径');
  let name = raw;
  while (name.startsWith('./')) name = name.slice(2);
  if (!name) return '';
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) fail('压缩包内含绝对路径');
  const parts = name.replace(/\/+$/, '').split('/');
  if (parts.some(part => part === '..' || part === '')) fail(`压缩包路径越界：${raw.slice(0, 200)}`);
  return parts.join('/');
}

function tarBin() {
  const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(systemTar) ? systemTar : 'tar';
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

function assertNoLinks(root) {
  const realRoot = fs.realpathSync(root);
  const walk = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) fail('压缩包内含符号链接，拒绝安装');
      if (!inside(realRoot, fs.realpathSync(full))) fail('压缩包解出路径越界');
      if (ent.isDirectory()) walk(full);
      else if (!ent.isFile()) fail('压缩包内含非普通文件，拒绝安装');
    }
  };
  walk(root);
}

async function downloadToFile(url, file, maxBytes, opts = {}) {
  let parsed;
  try { parsed = new URL(url); } catch { fail('下载地址无效'); }
  const allowHttp = opts.allowHttp === true;
  const fetcher = opts.fetchImpl || globalThis.fetch;
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) fail('只允许 https 下载地址');
  let response;
  try { response = await fetcher(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }); }
  catch (e) { fail(`下载失败：${e.cause?.code || e.message}`, 502); }
  if (!response.ok || !response.body) fail(`下载失败：HTTP ${response.status}`, 502);
  const finalUrl = new URL(response.url || url);
  if (finalUrl.protocol !== 'https:' && !(allowHttp && finalUrl.protocol === 'http:')) fail('下载被重定向到非 https 地址', 502);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) fail(`文件超过上限（${declared} > ${maxBytes} 字节）`, 413);
  const hash = crypto.createHash('sha256');
  let total = 0;
  const meter = new Transform({
    transform(chunk, _enc, callback) {
      total += chunk.length;
      if (total > maxBytes) return callback(Object.assign(new Error('文件超过大小上限'), { statusCode: 413 }));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }));
  return { sha256: hash.digest('hex'), bytes: total };
}

function createInstaller(options = {}) {
  const appDir = path.resolve(options.appDir || APP_PATHS.APP_DIR);
  const dataDir = path.resolve(options.dataDir || APP_PATHS.DATA_DIR);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const allowHttp = options.allowHttp === true;
  const marketDir = path.join(dataDir, 'market');
  const stagingDir = path.join(marketDir, 'staging');
  const backupDir = path.join(marketDir, 'backups');
  const stateFile = path.join(marketDir, 'state.json');
  const locks = new Set();

  function stamp() {
    return new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
  }

  function resolveDest(dest) {
    if (typeof dest !== 'string' || !dest || dest.length > 300 || dest.includes('\0') || dest.includes('\\')) fail('资料包 dest 非法');
    if (path.isAbsolute(dest) || /^[A-Za-z]:/.test(dest)) fail('资料包 dest 必须是相对路径');
    if (dest.split('/').some(part => part === '..' || part === '' || part === '.')) fail('资料包 dest 越界');
    if (!DEST_PREFIXES.some(prefix => dest === prefix || dest.startsWith(prefix + '/'))) fail('资料包 dest 不在可安装目录白名单内');
    if (dest === 'data') fail('资料包 dest 不能是数据根目录');
    const underData = dest.startsWith('data/');
    const base = underData ? dataDir : appDir;
    const rel = underData ? dest.slice(5) : dest;
    const target = path.resolve(base, rel);
    if (!inside(base, target)) fail('资料包 dest 超出允许目录');
    if (target === base || target === appDir || target === dataDir) fail('资料包 dest 不能是根目录');
    return target;
  }

  function readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!raw || raw.version !== 1 || !raw.installs || typeof raw.installs !== 'object' || Array.isArray(raw.installs)) fail('安装状态文件无效', 500);
      return raw;
    } catch (e) {
      if (e.code === 'ENOENT') return { version: 1, installs: {} };
      if (e.statusCode) throw e;
      fail('安装状态文件无法解析', 500);
    }
  }

  function writeState(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = stateFile + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { flag: 'wx' });
    fs.renameSync(tmp, stateFile);
  }

  function shaFile(file) {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      fs.createReadStream(file)
        .on('data', chunk => hash.update(chunk))
        .on('error', reject)
        .on('end', () => resolve(hash.digest('hex')));
    });
  }

  async function download(url, file, maxBytes, opts = {}) {
    return downloadToFile(url, file, maxBytes, { allowHttp, ...opts, fetchImpl });
  }

  function listArchive(archive) {
    const list = spawnSync(tarBin(), ['-tf', archive], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (list.status !== 0) fail('压缩包无法读取', 422);
    const names = String(list.stdout || '').split(/\r?\n/).filter(Boolean);
    if (!names.length) fail('压缩包为空', 422);
    if (names.length > MAX_ENTRIES) fail('压缩包条目过多', 422);
    for (const name of names) safeArchiveName(name);
    const verbose = spawnSync(tarBin(), ['-tvf', archive], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (verbose.status !== 0) fail('压缩包无法读取', 422);
    let expanded = 0;
    for (const line of String(verbose.stdout || '').split(/\r?\n/)) {
      const row = line.trim();
      if (!row) continue;
      if (/^[lh]/.test(row)) fail('压缩包内含链接，拒绝安装');
      const size = /^[dlh?-][rwxstST-]{9}\s+\S+\s+\S+\s+\S+\s+(\d+)\s/.exec(row);
      if (size) expanded += Number(size[1]);
      if (expanded > MAX_EXPANDED_BYTES) fail('压缩包解压后体积超过上限', 413);
    }
  }

  function extractArchive(archive, work) {
    const unpacked = path.join(work, 'unpacked');
    fs.mkdirSync(unpacked, { recursive: true });
    listArchive(archive);
    const run = spawnSync(tarBin(), ['-xf', archive, '-C', unpacked], { encoding: 'utf8', windowsHide: true });
    if (run.status !== 0) fail('解包失败', 422);
    assertNoLinks(unpacked);
    return unpacked;
  }

  function packRoot(unpacked) {
    const entries = fs.readdirSync(unpacked, { withFileTypes: true }).filter(ent => ent.name !== '__MACOSX');
    if (entries.length === 1 && entries[0].isDirectory()) return path.join(unpacked, entries[0].name);
    return unpacked;
  }

  function checkVerify(root, verify) {
    for (const rel of verify || []) {
      const target = rel === '.' ? root : path.resolve(root, rel);
      if (!inside(root, target)) fail(`校验路径越界：${rel}`);
      if (!fs.existsSync(target)) fail(`压缩包缺少必需内容：${rel}`);
      if (fs.lstatSync(target).isSymbolicLink()) fail(`校验路径是链接：${rel}`);
    }
  }

  function swapIn(id, entry, root, dest) {
    const state = readState();
    const backup = path.join(backupDir, id, stamp());
    let movedOld = false;
    if (fs.existsSync(dest)) {
      movePath(dest, backup);
      movedOld = true;
    }
    try {
      movePath(root, dest);
    } catch (e) {
      if (movedOld && !fs.existsSync(dest)) {
        try { movePath(backup, dest); } catch {}
      }
      throw e;
    }
    state.installs[id] = {
      version: entry.version,
      sha256: entry.sha256,
      installed_at: new Date().toISOString(),
      dest,
      backup: movedOld ? backup : null,
    };
    writeState(state);
    return { backup: movedOld ? backup : null };
  }

  async function installFromArchive({ id, version, sha256, archive, verify, dest, validate }) {
    if (!ID_RE.test(String(id))) fail('资料包 ID 非法');
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) fail('缺少有效 SHA-256');
    const realSha = await shaFile(archive);
    if (realSha !== sha256) fail('SHA-256 校验失败，未启用');
    const destination = resolveDest(dest);
    const work = path.join(stagingDir, `${id}-${stamp()}`);
    fs.mkdirSync(work, { recursive: true });
    try {
      const root = packRoot(extractArchive(archive, work));
      checkVerify(root, verify);
      if (typeof validate === 'function') await validate(root);
      const entry = { version: String(version || '0'), sha256 };
      const result = swapIn(id, entry, root, destination);
      return { id, version: entry.version, dest: destination, backup: result.backup, sha256 };
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  async function installEntry(entry) {
    if (!entry || typeof entry !== 'object') fail('安装条目无效');
    const id = String(entry.id || '');
    if (!ID_RE.test(id)) fail('安装项 ID 非法');
    if (entry.status !== 'published') fail('该条目未发布下载，暂不可安装');
    if (!Array.isArray(entry.urls) || !entry.urls.length || !entry.sha256) fail('条目缺少下载地址或校验值');
    if (entry.platform && entry.platform !== `${process.platform}-${process.arch}`) fail(`该条目仅适用于 ${entry.platform}`);
    if (locks.has(id)) fail('该条目正在安装，请稍候', 409);
    const dest = resolveDest(entry.dest);
    locks.add(id);
    const work = path.join(stagingDir, `${id}-${stamp()}`);
    try {
      fs.mkdirSync(work, { recursive: true });
      const archive = path.join(work, 'pack.download');
      const cap = entry.bytes != null ? Math.min(MAX_ARCHIVE_BYTES, Math.ceil(entry.bytes * 1.05) + 65536) : MAX_ARCHIVE_BYTES;
      const got = await download(entry.urls[0], archive, cap);
      if (got.sha256 !== entry.sha256) fail('SHA-256 校验失败，未启用');
      signing.verifyEntry(entry, { sha256: got.sha256, bytes: got.bytes, appDir });
      const root = packRoot(extractArchive(archive, work));
      checkVerify(root, entry.verify);
      if (typeof entry.validate === 'function') await entry.validate(root);
      const result = swapIn(id, entry, root, dest);
      return { id, version: entry.version, dest, bytes: got.bytes, sha256: got.sha256, backup: result.backup };
    } finally {
      locks.delete(id);
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  async function install(id) {
    if (!ID_RE.test(String(id))) fail('资料包 ID 非法');
    let catalog;
    try { catalog = extensions.load(); } catch (e) { fail(e.message, 500); }
    const entry = catalog.packs.entries.find(row => row.id === id);
    if (!entry) fail('资料包不存在', 404);
    return installEntry(entry);
  }

  async function rollback(id) {
    if (!ID_RE.test(String(id))) fail('资料包 ID 非法');
    if (locks.has(id)) fail('该资料包正在安装，请稍候', 409);
    const state = readState();
    const record = state.installs[id];
    if (!record || !record.backup) fail('没有可回滚的备份');
    if (!fs.existsSync(record.backup)) fail('备份已不存在，无法回滚');
    const dest = record.dest;
    if (typeof dest !== 'string' || (!inside(appDir, dest) && !inside(dataDir, dest)) || dest === appDir || dest === dataDir) fail('备份目标目录不在允许范围', 500);
    const trash = path.join(backupDir, id, 'rollback-' + stamp());
    let movedCurrent = false;
    if (fs.existsSync(dest)) {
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
    return { id, dest };
  }

  function status(entries) {
    let state;
    try { state = readState(); } catch { state = { installs: {} }; }
    return (entries || []).map(entry => {
      let dest = '';
      let installed = false;
      try {
        dest = resolveDest(entry.dest);
        installed = fs.existsSync(dest);
      } catch {}
      const record = state.installs[entry.id];
      return {
        id: entry.id,
        installed,
        version: record?.version || null,
        managed: !!record,
        backup: !!(record?.backup && fs.existsSync(record.backup)),
        installing: locks.has(entry.id),
      };
    });
  }

  return {
    install,
    installEntry,
    rollback,
    status,
    resolveDest,
    _download: download,
    _installFromArchive: installFromArchive,
    _safeArchiveName: safeArchiveName,
    _stagingDir: stagingDir,
    _stateFile: stateFile,
  };
}

const installer = createInstaller();

module.exports = { createInstaller, installer, safeArchiveName, downloadToFile, MAX_ARCHIVE_BYTES };