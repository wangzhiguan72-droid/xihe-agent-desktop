'use strict';
// 资料包安装器：校验、解包边界、备份切换与回滚。不访问真实用户目录、不联网下载真实包。
const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createInstaller, safeArchiveName } = require('./pack_installer');

const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xihe-installer-'));
const appDir = path.join(root, 'app');
const dataDir = path.join(root, 'data');
fs.mkdirSync(appDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = file => fs.readFileSync(file, 'utf8');

function makeZip(name, content, dirName = 'pkg') {
  const src = path.join(root, 'src-' + name);
  fs.mkdirSync(path.join(src, dirName, 'build'), { recursive: true });
  fs.writeFileSync(path.join(src, dirName, 'build', 'index.js'), content);
  const zip = path.join(root, name + '.zip');
  const run = spawnSync(TAR, ['-a', '-c', '-f', zip, '-C', src, dirName], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, 'zip fixture: ' + run.stderr);
  return zip;
}

(async () => {
  try {
    const inst = createInstaller({ appDir, dataDir });
    const zipA = makeZip('a', 'A');
    const zipB = makeZip('b', 'B');
    const dest = path.join(appDir, 'vendor', 'demo');

    assert.throws(() => safeArchiveName('../evil'), /越界/);
    assert.throws(() => safeArchiveName('/abs'), /绝对/);
    assert.throws(() => safeArchiveName('a\\b'), /非法/);

    const first = await inst._installFromArchive({ id: 'demo', version: '1', sha256: sha(zipA), archive: zipA, verify: ['build/index.js'], dest: 'vendor/demo' });
    assert.equal(first.backup, null);
    assert.equal(read(path.join(dest, 'build', 'index.js')), 'A');
    let state = inst.status([{ id: 'demo', dest: 'vendor/demo' }])[0];
    assert.equal(state.installed, true);
    assert.equal(state.version, '1');
    assert.equal(state.managed, true);
    assert.equal(state.backup, false);

    const second = await inst._installFromArchive({ id: 'demo', version: '2', sha256: sha(zipB), archive: zipB, verify: ['build/index.js'], dest: 'vendor/demo' });
    assert(second.backup && fs.existsSync(second.backup), '升级前应备份旧版本');
    assert.equal(read(path.join(dest, 'build', 'index.js')), 'B');
    state = inst.status([{ id: 'demo', dest: 'vendor/demo' }])[0];
    assert.equal(state.version, '2');
    assert.equal(state.backup, true);

    await inst.rollback('demo');
    assert.equal(read(path.join(dest, 'build', 'index.js')), 'A');
    state = inst.status([{ id: 'demo', dest: 'vendor/demo' }])[0];
    assert.equal(state.managed, false);
    assert.equal(state.backup, false);
    await assert.rejects(inst.rollback('demo'), /没有可回滚/);

    await assert.rejects(
      inst._installFromArchive({ id: 'demo', version: '3', sha256: '0'.repeat(64), archive: zipB, verify: ['build/index.js'], dest: 'vendor/demo' }),
      /SHA-256/,
    );
    assert.equal(read(path.join(dest, 'build', 'index.js')), 'A');

    await assert.rejects(
      inst._installFromArchive({ id: 'demo', version: '3', sha256: sha(zipB), archive: zipB, verify: ['node_modules'], dest: 'vendor/demo' }),
      /缺少必需内容/,
    );
    assert.equal(read(path.join(dest, 'build', 'index.js')), 'A', '校验失败不得改动现有目录');

    await assert.rejects(
      inst._installFromArchive({ id: 'demo', version: '3', sha256: sha(zipB), archive: zipB, verify: [], dest: '../outside' }),
      /dest/,
    );
    await assert.rejects(
      inst._installFromArchive({ id: 'demo', version: '3', sha256: sha(zipB), archive: zipB, verify: [], dest: 'core' }),
      /白名单/,
    );

    const evilZip = path.join(root, 'evil.zip');
    const py = spawnSync('python', ['-c', `import zipfile;z=zipfile.ZipFile(r'${evilZip}','w');z.writestr('../evil.txt','x');z.close()`], { encoding: 'utf8' });
    assert.equal(py.status, 0, 'evil zip fixture: ' + py.stderr);
    await assert.rejects(
      inst._installFromArchive({ id: 'evil', version: '1', sha256: sha(evilZip), archive: evilZip, verify: [], dest: 'vendor/evil' }),
      /越界|非法/,
    );
    assert.equal(fs.existsSync(path.join(root, 'evil.txt')), false, '越界文件不得落盘');

    let requests = 0;
    const server = http.createServer((req, res) => {
      requests++;
      const body = Buffer.alloc(100, 7);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
      res.end(body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const url = `http://127.0.0.1:${port}/pack`;
    const dl = path.join(root, 'download.bin');
    const got = await inst._download(url, dl, 1000, { allowHttp: true });
    assert.equal(got.bytes, 100);
    assert.equal(got.sha256, crypto.createHash('sha256').update(Buffer.alloc(100, 7)).digest('hex'));
    const dl2 = path.join(root, 'download2.bin');
    await assert.rejects(inst._download(url, dl2, 50, { allowHttp: true }), /超过上限|大小上限/);
    await assert.rejects(inst._download(url, path.join(root, 'download3.bin'), 1000), /https/);
    await new Promise(resolve => server.close(resolve));
    assert.equal(requests, 2);

    console.log('installer: ok');
  } finally {
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });