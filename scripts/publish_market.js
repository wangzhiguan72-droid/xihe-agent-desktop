'use strict';
// 选目录 -> 打包 -> 算 SHA-256 -> 校验清单 -> 输出可上传资产。
// 上传是人工步骤；没有真实 --url 时不会把条目写成 published。
const path = require('path');
const fs = require('fs');
const publisher = require('../core/publisher');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
function value(name, fallback = '') {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : fallback;
}
function flag(name) { return argv.includes(name); }
function list(name) {
  const raw = value(name);
  return raw ? raw.split(',').map(row => row.trim()).filter(Boolean) : [];
}
function usage() {
  console.log(`用法：node scripts/publish_market.js --kind <skill|plugin|mcp|pack> --dir <目录> [选项]

必填：
  --kind skill|plugin|mcp|pack
  --dir  要发布的本地目录（绝对或相对）

常用：
  --url <https地址>       上传后的真实下载地址；没有它只产出资产和草稿条目
  --write                 校验通过后写回 market/registry.json 或 packs/index.json
  --out <目录>            资产输出目录（默认 release/market）
  --id --name --version   覆盖/核对条目字段
  --description <文本>    清单描述
  --capabilities a,b      能力名（skill 默认 modeling.contest；mcp 默认 mcp.tools）
  --min-app 2.11.0        最低主程序版本
  --homepage <https地址>  项目主页
  --sign-key <私钥.pem>   Ed25519 私钥；published 条目写签名
  --key-id <id>           签名 key_id（默认取公钥 SHA-256 前16位）

pack 额外：
  --pack-kind knowledge|skills|templates|runtime
  --dest data/papers      安装目标（必须在资料包白名单内）
  --verify index.json,chunks
  --license <文本>
  --platform win32-x64

示例：
  node scripts/publish_market.js --kind skill --dir market-assets/apmcm --url https://... --write
  node scripts/publish_market.js --kind pack --dir papers --pack-kind knowledge --dest data/papers --id modeling-papers-sample --name 论文样例包 --version 1`);
}
function main() {
  if (flag('--help') || flag('-h') || !argv.length) { usage(); return; }
  const kind = value('--kind');
  const dir = path.resolve(value('--dir'));
  if (!value('--dir')) throw new Error('缺少 --dir');
  if (!fs.existsSync(dir)) throw new Error('目录不存在：' + dir);
  const summary = publisher.buildAsset({
    kind,
    dir,
    id: value('--id') || undefined,
    name: value('--name') || undefined,
    version: value('--version') || undefined,
    description: value('--description') || undefined,
    urls: list('--url'),
    outDir: path.resolve(value('--out', path.join(ROOT, 'release', 'market'))),
    capabilities: list('--capabilities'),
    minApp: value('--min-app') || undefined,
    homepage: value('--homepage') || undefined,
    packKind: value('--pack-kind') || undefined,
    dest: value('--dest') || undefined,
    verify: list('--verify'),
    license: value('--license') || undefined,
    platform: value('--platform') || undefined,
    signKey: value('--sign-key') || undefined,
    signKeyId: value('--key-id') || undefined,
  });
  publisher.validateEntry(kind, summary.registry_entry);
  if (flag('--write')) {
    if (!summary.registry_ready) throw new Error('没有 --url 不能写 published 清单；先上传资产，再带真实 https 地址运行');
    const result = publisher.upsertRegistry({
      appDir: ROOT,
      kind,
      entry: summary.registry_entry,
      file: value('--registry') || undefined,
    });
    summary.registry = result;
  }
  console.log(JSON.stringify(summary, null, 2));
}

try { main(); } catch (error) {
  console.error(error.message || String(error));
  process.exitCode = 1;
}