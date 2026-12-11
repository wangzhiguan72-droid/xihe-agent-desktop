'use strict';
// 静态壁纸插件：清单约束、内置读取、用户根覆盖、非图片入口拒绝。
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const plugins = require('./plugins');
const wallpaper = require('./wallpaper');

const repo = path.resolve(__dirname, '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xihe-wallpaper-'));
const app = path.join(root, 'app');
const userRoot = path.join(root, 'user');
const cleanup = () => { assert.equal(path.dirname(root), os.tmpdir(), 'cleanup target must be the direct test directory'); fs.rmSync(root, { recursive: true, force: true }); };

const manifest = (patch = {}) => ({
  schema_version: 1, id: 'jinwu-wallpaper', version: '1.0.0', label: '金乌扶桑壁纸',
  capabilities: ['ui.wallpaper'], engine: 'static-asset', entry: 'wallpaper.jpg',
  permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false }, ...patch,
});

try {
  fs.mkdirSync(path.join(app, 'plugins', 'jinwu-wallpaper'), { recursive: true });
  const image = fs.readFileSync(path.join(repo, 'plugins', 'jinwu-wallpaper', 'wallpaper.jpg'));
  fs.writeFileSync(path.join(app, 'plugins', 'jinwu-wallpaper', 'manifest.json'), JSON.stringify(manifest()));
  fs.writeFileSync(path.join(app, 'plugins', 'jinwu-wallpaper', 'wallpaper.jpg'), image);

  // 清单：壁纸只允许静态图片与全关权限。
  assert.equal(plugins.validateManifest(manifest()).id, 'jinwu-wallpaper');
  assert.throws(() => plugins.validateManifest(manifest({ entry: 'wallpaper.svg' })), /插件清单无效/);
  assert.throws(() => plugins.validateManifest(manifest({ engine: 'guarded-python' })), /插件清单无效/);
  assert.throws(() => plugins.validateManifest(manifest({ permissions: { workspace_read: true, workspace_write: true, network: false, subprocess: false } })), /插件权限无效/);
  assert.throws(() => plugins.validateManifest(manifest({ capabilities: ['figures.render'], engine: 'static-asset', entry: 'wallpaper.jpg' })), /插件清单无效/);
  assert.throws(() => plugins.validateManifest(manifest({ source_skill: { name: 'x', file: 'x.py' } })), /插件清单字段无效/);

  // 内置插件无需 source_skill 也能取包。
  const builtin = plugins.getBundle(app, 'jinwu-wallpaper');
  assert.equal(builtin.source, 'builtin');
  assert.equal(builtin.bundle.files.length, 1);
  assert(builtin.bundle.files[0].path === 'wallpaper.jpg');

  // 列表与图片读取。
  assert.deepEqual(wallpaper.list({ appDir: app }).map(row => row.id), ['jinwu-wallpaper']);
  const img = wallpaper.readImage({ appDir: app, id: 'jinwu-wallpaper' });
  assert.equal(img.mime, 'image/jpeg');
  assert(img.bytes.equals(image));

  // 用户根安装的壁纸优先，且随用户根生效/回滚。
  const second = plugins.makeBundle(manifest({ id: 'user-wallpaper', version: '2.0.0', label: '用户壁纸', entry: 'bg.png' }),
    [{ path: 'bg.png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') }]);
  plugins.materialize(userRoot, [second]);
  const options = { userRoot: path.join(userRoot, '.plugins') };
  assert.deepEqual(wallpaper.list({ appDir: app, options }).map(row => row.id).sort(), ['jinwu-wallpaper', 'user-wallpaper']);
  assert.equal(wallpaper.readImage({ appDir: app, id: 'user-wallpaper', options }).mime, 'image/png');

  // 代码插件不能当壁纸读。
  fs.mkdirSync(path.join(app, 'plugins', 'plotter'));
  fs.writeFileSync(path.join(app, 'plugins', 'plotter', 'manifest.json'), JSON.stringify({
    schema_version: 1, id: 'plotter', version: '1.0.0', label: '绘图',
    capabilities: ['figures.render'], engine: 'guarded-python', entry: 'plot.py',
    permissions: { workspace_read: true, workspace_write: true, network: false, subprocess: false },
  }));
  fs.writeFileSync(path.join(app, 'plugins', 'plotter', 'plot.py'), 'print(1)\n');
  assert.throws(() => wallpaper.readImage({ appDir: app, id: 'plotter' }), /不是壁纸/);
  assert(!wallpaper.list({ appDir: app }).some(row => row.id === 'plotter'));

  console.log('wallpaper: ok');
} finally {
  cleanup();
}