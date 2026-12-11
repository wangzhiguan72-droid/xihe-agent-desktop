'use strict';
// 只读清单：结构、状态约束与“不下载”边界。不启动服务、不触碰用户目录。
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { load, validatePacks, validateMarket, PACKS_FILE, MARKET_FILE, MAX_BYTES } = require('./extensions');

const repo = path.resolve(__dirname, '..');
const data = load();

assert.equal(data.ok, true);
assert(data.packs.entries.length >= 6, '资料包至少 6 项');
assert(data.market.entries.length >= 2, '市场至少 2 项');

const packIds = data.packs.entries.map(e => e.id);
for (const id of ['kb-core', 'knowledge-cards', 'skills-core', 'contest-packages', 'templates-core', 'open-websearch-win-x64']) {
  assert(packIds.includes(id), '缺少资料包 ' + id);
}
const marketIds = data.market.entries.map(e => e.id);
for (const id of ['evidence-figures', 'academic-search', 'my-mathorcup-bigdata', 'contest-modeling-apmcm']) assert(marketIds.includes(id), '缺少市场条目 ' + id);

for (const e of data.packs.entries) {
  assert(!e.urls || e.urls.every(u => u.startsWith('https://')), e.id + ' 只允许 https');
  if (e.status === 'published') assert(e.urls.length && e.sha256, e.id + ' published 必须有地址和 sha256');
  else assert(!e.urls.length && !e.sha256, e.id + ' 非 published 不得带下载地址');
  if (e.status === 'bundled') {
    const target = path.join(repo, e.dest);
    assert(fs.existsSync(target), '已内置条目缺少实际目录：' + e.dest);
    const size = fs.statSync(target).isDirectory()
      ? fs.readdirSync(target, { recursive: true }).reduce((n, f) => {
        const p = path.join(target, f);
        return n + (fs.statSync(p).isFile() ? fs.statSync(p).size : 0);
      }, 0)
      : fs.statSync(target).size;
    assert(size > 0, e.dest + ' 为空');
  }
}
for (const e of data.market.entries) {
  assert(['skill', 'plugin', 'mcp'].includes(e.kind), e.id + ' kind 非法');
  assert(['bundled', 'published', 'planned'].includes(e.status), e.id + ' 状态非法');
  assert(e.capabilities.length > 0, e.id + ' 缺少能力声明');
  assert.equal(typeof e.permissions.network, 'boolean');
  assert.equal(typeof e.permissions.subprocess, 'boolean');
  if (e.status === 'published') {
    assert(e.urls.length && e.sha256, e.id + ' published 必须有地址和 sha256');
    assert(e.urls.every(u => u.startsWith('https://')), e.id + ' published 只允许 https');
  }
  if (e.status === 'planned') {
    assert(!e.urls.length && !e.sha256, e.id + ' planned 不得带下载地址');
    assert.equal(e.verified, false, e.id + ' planned 不能标为已验证');
  }
}
assert(fs.statSync(PACKS_FILE).size <= MAX_BYTES);
assert(fs.statSync(MARKET_FILE).size <= MAX_BYTES);

const header = { schema_version: 1, updated: '2026-11-26', app_min: '2.11.0', entries: [] };
const pack = extra => ({ id: 'demo', name: '演示', kind: 'knowledge', version: '1', status: 'bundled', bytes: 0, sha256: null, urls: [], dest: 'data/kb', description: 'd', min_app: '2.11.0', ...extra });
const shop = extra => ({ id: 'demo', name: '演示', kind: 'plugin', version: '1', status: 'bundled', capabilities: ['figures.render'], engine: 'guarded-python', permissions: { workspace_read: true, workspace_write: false, network: false, subprocess: false }, min_app: '2.11.0', verified: true, urls: [], sha256: null, description: 'd', ...extra });
const bad = (fn, label) => assert.throws(fn, /./, label);

validatePacks({ ...header, entries: [pack()] });
bad(() => validatePacks({ ...header, entries: [pack({ status: 'published' })] }), 'published 缺 sha 应拒绝');
bad(() => validatePacks({ ...header, entries: [pack({ status: 'planned', urls: ['https://example.com/a.zip'] })] }), 'planned 带地址应拒绝');
bad(() => validatePacks({ ...header, entries: [pack(), pack()] }), '重复 id 应拒绝');
bad(() => validatePacks({ ...header, entries: [pack({ urls: ['http://example.com/a.zip'] })] }), '非 https 应拒绝');
bad(() => validatePacks({ ...header, entries: [pack({ kind: 'plugin' })] }), '资料包 kind 应受限');

validateMarket({ ...header, entries: [shop()] });
bad(() => validateMarket({ ...header, entries: [shop({ permissions: { workspace_read: true } })] }), '权限字段缺失应拒绝');
bad(() => validateMarket({ ...header, entries: [shop({ capabilities: [] })] }), '空能力应拒绝');
bad(() => validateMarket({ ...header, entries: [shop({ status: 'planned', verified: true })] }), 'planned 不得标已验证');
bad(() => validateMarket({ ...header, entries: [shop({ status: 'published' })] }), 'published 缺地址/校验应拒绝');

const SHA = 'a'.repeat(64);
const pub = extra => shop({ status: 'published', entry: 'plugin.py', urls: ['https://example.com/plugin.json'], sha256: SHA, ...extra });
const pubMcp = extra => shop({ id: 'vmcp', kind: 'mcp', engine: 'mcp-stdio', entry: 'server.js', tools: ['search'], status: 'published', urls: ['https://example.com/mcp.zip'], sha256: SHA, ...extra });
const pubSkill = extra => shop({ id: 'vskill', kind: 'skill', engine: 'skill-bundle', entry: 'SKILL.md', status: 'published', urls: ['https://example.com/skill.json'], sha256: SHA, ...extra });
validateMarket({ ...header, entries: [pub(), pubMcp({ verified: true }), pubSkill({ verified: true })] });
bad(() => validateMarket({ ...header, entries: [pubSkill({ entry: 'README.md' })] }), 'published Skill 入口必须是 SKILL.md');
bad(() => validateMarket({ ...header, entries: [pub({ verified: false })] }), 'published 未验证应拒绝');
bad(() => validateMarket({ ...header, entries: [pub({ entry: '' })] }), 'published 插件缺 entry 应拒绝');
bad(() => validateMarket({ ...header, entries: [pub({ entry: 'plugin.js' })] }), '插件入口必须是 .py');
bad(() => validateMarket({ ...header, entries: [pubMcp({ entry: 'server.py' })] }), 'MCP 入口必须是 .js');
bad(() => validateMarket({ ...header, entries: [pubMcp({ tools: [] })] }), 'published MCP 必须声明工具');
bad(() => validateMarket({ ...header, entries: [pub({ entry: '../escape.py' })] }), 'entry 不得越界');
bad(() => validateMarket({ ...header, entries: [pub({ entry: 'C:/x.py' })] }), 'entry 不得带盘符');
bad(() => validateMarket({ ...header, entries: [pub({ tools: ['bad tool'] })] }), '工具名非法应拒绝');

console.log('extensions: ok', data.counts);