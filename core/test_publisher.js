'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const publisher = require('./publisher');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xihe-publisher-'));
const out = path.join(root, 'out');
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function put(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
function tarList(file) {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const r = spawnSync(fs.existsSync(tar) ? tar : 'tar', ['-tf', file], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
try {
  const app = path.join(root, 'app');
  fs.mkdirSync(path.join(app, 'market'), { recursive: true });
  fs.mkdirSync(path.join(app, 'packs'), { recursive: true });
  put(path.join(app, 'market/registry.json'), JSON.stringify({ schema_version: 1, updated: '2026-01-01', app_min: '2.11.0', entries: [] }, null, 2));
  put(path.join(app, 'packs/index.json'), JSON.stringify({ schema_version: 1, updated: '2026-01-01', app_min: '2.11.0', entries: [] }, null, 2));

  const skillDir = path.join(root, 'skill-src');
  put(path.join(skillDir, 'SKILL.md'), '---\nname: market-skill\nversion: "1.2.3"\ndescription: fixture\n---\nbody\n');
  put(path.join(skillDir, 'references/ref.md'), 'reference\n');
  const skill = publisher.buildAsset({ kind: 'skill', dir: skillDir, outDir: out, url: 'https://example.test/market-skill.json', name: '市场技能', description: 'fixture skill' });
  assert.equal(skill.id, 'market-skill');
  assert.equal(skill.registry_ready, true);
  assert.equal(skill.asset_sha256, sha(skill.asset));
  assert.equal(skill.registry_entry.kind, 'skill');
  assert.equal(skill.registry_entry.entry, 'SKILL.md');
  assert(fs.readFileSync(skill.checksum, 'utf8').includes(skill.asset_sha256));
  publisher.validateEntry('skill', skill.registry_entry);

  const pluginDir = path.join(root, 'plugin-src');
  put(path.join(pluginDir, 'manifest.json'), JSON.stringify({ schema_version: 1, id: 'market-plugin', version: '1.0.0', label: 'Fixture', capabilities: ['figures.render'], engine: 'guarded-python', entry: 'render.py', permissions: { workspace_read: true, workspace_write: true, network: false, subprocess: false } }, null, 2));
  put(path.join(pluginDir, 'render.py'), 'print("ok")\n');
  const plugin = publisher.buildAsset({ kind: 'plugin', dir: pluginDir, outDir: out, url: 'https://example.test/market-plugin.json' });
  assert.equal(plugin.registry_entry.kind, 'plugin');
  assert.equal(plugin.registry_entry.version, '1.0.0');
  const pluginBundle = JSON.parse(fs.readFileSync(plugin.asset, 'utf8'));
  assert.equal(pluginBundle.manifest.id, 'market-plugin');
  publisher.validateEntry('plugin', plugin.registry_entry);

  const mcpDir = path.join(root, 'mcp-src');
  put(path.join(mcpDir, 'mcp.json'), JSON.stringify({ schema_version: 1, id: 'market-mcp', name: 'Fixture MCP', version: '1.0.0', engine: 'mcp-stdio', entry: 'server.js', tools: ['lookup'], permissions: { workspace_read: false, workspace_write: false, network: true, subprocess: false }, description: 'fixture' }, null, 2));
  put(path.join(mcpDir, 'server.js'), 'process.stdin.resume();\n');
  const mcp = publisher.buildAsset({ kind: 'mcp', dir: mcpDir, outDir: out, url: 'https://example.test/market-mcp.zip', capabilities: ['papers.search'] });
  assert.equal(mcp.registry_entry.kind, 'mcp');
  assert.equal(mcp.registry_entry.entry, 'server.js');
  assert(tarList(mcp.asset).includes('mcp-src/mcp.json'));
  publisher.validateEntry('mcp', mcp.registry_entry);

  const packDir = path.join(root, 'pack-src');
  put(path.join(packDir, 'index.json'), '{}\n');
  put(path.join(packDir, 'chunks/a.jsonl'), '{}\n');
  const pack = publisher.buildAsset({ kind: 'pack', dir: packDir, outDir: out, url: 'https://example.test/papers.zip', id: 'modeling-papers-fixture', name: '论文样例', version: '1', packKind: 'knowledge', dest: 'data/papers', verify: ['index.json', 'chunks'] });
  assert.equal(pack.registry_entry.kind, 'knowledge');
  assert.equal(pack.registry_entry.dest, 'data/papers');
  assert(tarList(pack.asset).includes('pack-src/index.json'));
  publisher.validateEntry('pack', pack.registry_entry);

  const draft = publisher.buildAsset({ kind: 'skill', dir: skillDir, outDir: out });
  assert.equal(draft.registry_ready, false);
  assert.equal(draft.registry_entry.status, 'planned');
  assert.equal(draft.registry_entry.sha256, null);
  publisher.validateEntry('skill', draft.registry_entry);

  assert.throws(() => publisher.buildAsset({ kind: 'skill', dir: skillDir, outDir: out, id: 'other' }), /不一致/);
  assert.throws(() => publisher.buildAsset({ kind: 'plugin', dir: skillDir, outDir: out }), /manifest\.json|SKILL/);
  assert.throws(() => publisher.buildAsset({ kind: 'pack', dir: packDir, outDir: out, url: 'https://example.test/x.zip', id: 'x', packKind: 'knowledge', dest: '../escape' }), /dest/);
  const badManifest = path.join(root, 'mcp-bad');
  put(path.join(badManifest, 'mcp.json'), JSON.stringify({ schema_version: 1, id: 'bad', name: 'bad', version: '1', engine: 'mcp-stdio', entry: '../x.js', tools: ['a'], permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false } }));
  assert.throws(() => publisher.buildAsset({ kind: 'mcp', dir: badManifest, outDir: out }), /入口/);

  publisher.upsertRegistry({ appDir: app, kind: 'skill', entry: skill.registry_entry });
  const registry = JSON.parse(fs.readFileSync(path.join(app, 'market/registry.json'), 'utf8'));
  assert.equal(registry.entries.length, 1);
  assert.equal(registry.entries[0].id, 'market-skill');
  assert(fs.readdirSync(path.join(app, 'market')).some(name => name.includes('.bak-')));
  publisher.upsertRegistry({ appDir: app, kind: 'pack', entry: pack.registry_entry });
  const packs = JSON.parse(fs.readFileSync(path.join(app, 'packs/index.json'), 'utf8'));
  assert.equal(packs.entries.length, 1);
  assert.equal(packs.entries[0].dest, 'data/papers');

  assert.throws(() => publisher.upsertRegistry({ appDir: app, kind: 'skill', entry: { ...draft.registry_entry, status: 'published' } }), /清单校验失败/);
  console.log('PASS publisher: skill/plugin/mcp/pack assets, sha256, registry validation, draft refusal, traversal rejection');
} finally {
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true });
}