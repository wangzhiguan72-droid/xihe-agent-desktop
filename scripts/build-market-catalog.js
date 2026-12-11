'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildAsset } = require('../core/publisher');
const { getBundle } = require('../core/plugins');
const { validateMarket } = require('../core/extensions');
const { verifyEntry } = require('../core/signing');

const root = path.resolve(__dirname, '..');
const [output, assetBase, updated, signKey, keyId] = process.argv.slice(2);
if (!output || !assetBase || !/^\d{4}-\d{2}-\d{2}$/.test(updated || '') || !signKey || !keyId) {
  throw new Error('用法：node scripts/build-market-catalog.js <市场仓库目录> <资产 HTTPS 根地址> <YYYY-MM-DD> <签名密钥路径> <key_id>');
}
const base = new URL(assetBase.endsWith('/') ? assetBase : assetBase + '/');
if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw new Error('请使用不含凭证的 HTTPS 资产目录');

const out = path.resolve(output);
const assets = path.join(out, 'assets');
const sources = [
  ['skill', 'contest-modeling-apmcm', '亚太杯 APMCM', '英文赛项的逐问建模、Summary Sheet 与 LaTeX 交付。'],
  ['skill', 'my-mathorcup-bigdata', '妈妈杯 MathorCup 大数据竞赛', '按当届赛道、字段和提交要求进行数据审计、建模复算及论文交付。'],
  ['skill', 'my-cumcm-xihe', '全国大学生数学建模竞赛', '国赛从选题、逐问计算到复核和论文交付的羲和专用工作流。'],
  ['skill', 'contest-modeling-generic', '通用数模竞赛工作流', '其他赛事的赛题、规则、建模、验证与交付。'],
  ['skill', 'xihe-research-methods', '羲和研究方法', '研究问题分解、方法选择与证据检查。'],
  ['skill', 'xihe-evidence-figures', '羲和证据图表', '根据建模结果生成和检查论文图表。'],
  ['skill', 'pde-award-solve', 'PDE 守恒求解', '有限体积离散、守恒检验和 Python/MATLAB 实现骨架。'],
  ['plugin', 'evidence-figures', '证据图渲染', '在隔离副本中渲染已声明的图件。'],
  ['plugin', 'jinwu-wallpaper', '金乌扶桑壁纸', '可在羲和外观设置中选用的静态壁纸。'],
  ['mcp', 'academic-search', '学术检索（MCP）', '检索 Crossref 与 arXiv，读取论文元数据并生成引用。'],
];
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'xihe-market-build-'));
try {
  const entries = sources.map(([kind, id, name, description]) => {
    let dir = path.join(root, 'skills', id);
    if (kind === 'plugin') {
      const { bundle } = getBundle(root, id);
      dir = path.join(temp, id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(bundle.manifest));
      for (const file of bundle.files) {
        const destination = path.join(dir, file.path);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, Buffer.from(file.content, 'base64'));
      }
    } else if (kind === 'mcp') {
      dir = path.join(root, 'vendor', id + '-mcp');
    }
    const version = kind === 'skill' ? require('../core/skills').readSkillDir(dir).version
      : JSON.parse(fs.readFileSync(path.join(dir, kind === 'mcp' ? 'mcp.json' : 'manifest.json'), 'utf8')).version;
    const assetName = `${id}-${version}.${kind === 'mcp' ? 'zip' : 'json'}`;
    const { registry_entry: entry, asset_bytes: bytes, asset_sha256: sha256 } = buildAsset({
      kind, id, dir, name, description, minApp: '2.11.1', outDir: assets,
      urls: [new URL(assetName, base).href], signKey, signKeyId: keyId,
      capabilities: kind === 'mcp' ? ['papers.search', 'papers.read', 'papers.citation'] : undefined,
    });
    verifyEntry(entry, { appDir: root, bytes, sha256 });
    return entry;
  });
  const market = { schema_version: 1, updated, app_min: '2.11.1',
    note: '羲和官方扩展的安装清单。实际安装前会校验 SHA-256 和发布者签名。', entries };
  validateMarket(market);
  fs.writeFileSync(path.join(out, 'update-manifest.json'), JSON.stringify({ schema_version: 1, updated, market }, null, 2) + '\n');
  fs.copyFileSync(path.join(root, 'market', 'publisher_keys.json'), path.join(out, 'publisher_keys.json'));
  console.log(`已生成 ${entries.length} 个已签名资产和更新清单。`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
