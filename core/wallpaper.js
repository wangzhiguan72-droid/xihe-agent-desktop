'use strict';
// 静态壁纸插件：只读图片资产，不执行任何代码。
const path = require('path');
const plugins = require('./plugins');

const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

function isWallpaper(bundle) {
  return Array.isArray(bundle?.manifest?.capabilities) && bundle.manifest.capabilities.length === 1
    && bundle.manifest.capabilities[0] === 'ui.wallpaper' && bundle.manifest.engine === 'static-asset';
}

function list({ appDir, options = {} } = {}) {
  return plugins.listAvailable(appDir, options)
    .filter(row => row.status === 'loaded' && row.capabilities.includes('ui.wallpaper'))
    .map(row => ({ id: row.id, label: row.label, version: row.version, source: row.source, sha256: row.sha256 }));
}

function readImage({ appDir, id, options = {} } = {}) {
  const { bundle, source } = plugins.getBundle(appDir, id, options);
  if (!isWallpaper(bundle)) throw new Error('该插件不是壁纸：' + id);
  const entry = bundle.manifest.entry;
  const file = bundle.files.find(row => row.path === entry);
  if (!file) throw new Error('壁纸文件缺失');
  const mime = MIME[path.extname(entry).toLowerCase()];
  if (!mime) throw new Error('壁纸格式不支持');
  return { id, label: bundle.manifest.label, version: bundle.manifest.version, source,
    sha256: bundle.sha256, mime, bytes: Buffer.from(file.content, 'base64') };
}

module.exports = { list, readImage, MIME };