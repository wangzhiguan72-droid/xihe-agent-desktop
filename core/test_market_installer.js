'use strict';
// 市场安装：插件包、MCP 压缩包、用户插件根、显式启用与回滚。只使用临时目录和本地 HTTP。
const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const plugins = require('./plugins');
const skills = require('./skills');
const { createMarketInstaller } = require('./market_installer');

const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xihe-market-'));
const appDir = path.join(root, 'app');
const dataDir = path.join(root, 'data');
fs.mkdirSync(appDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

function pluginBundle(version, body) {
  const manifest = {
    schema_version: 1, id: 'demo-plugin', version, label: '演示插件',
    capabilities: ['figures.render'], engine: 'guarded-python', entry: 'draw.py',
    permissions: { workspace_read: true, workspace_write: true, network: false, subprocess: false },
  };
  return plugins.makeBundle(manifest, [{ path: 'draw.py', bytes: Buffer.from(body) }]);
}

function pluginEntry(bundle, url) {
  const buf = Buffer.from(JSON.stringify(bundle));
  return {
    id: 'demo-plugin', name: '演示插件', kind: 'plugin', version: bundle.manifest.version,
    status: 'published', capabilities: ['figures.render'], engine: 'guarded-python', entry: 'draw.py', tools: [],
    permissions: { workspace_read: true, workspace_write: true, network: false, subprocess: false },
    min_app: '2.11.0', verified: true, urls: [url], sha256: sha(buf), homepage: '', description: 'd',
  };
}

function skillBundle(version, body) {
  const dir = path.join(root, 'skill-src-' + version);
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: demo-skill\nversion: "${version}"\ndescription: fixture\n---\n${body}\n`);
  fs.writeFileSync(path.join(dir, 'references', 'ref.md'), 'ref\n');
  return skills.readSkillDir(dir);
}

function skillEntry(bundle, url) {
  const buf = Buffer.from(JSON.stringify(bundle));
  return {
    id: 'demo-skill', name: '演示技能', kind: 'skill', version: bundle.version, status: 'published',
    capabilities: ['modeling.contest'], engine: 'skill-bundle', entry: 'SKILL.md', tools: [],
    permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false },
    min_app: '2.11.0', verified: true, urls: [url], sha256: sha(buf), bytes: buf.length, homepage: '', description: 'd',
  };
}

const MCP_SERVER = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id == null) return;
  if (msg.id === 1) reply(1, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
  else if (msg.id === 2) reply(2, { tools: [{ name: 'echo' }] });
  else if (msg.id === 3) reply(3, { content: [{ type: 'text', text: JSON.stringify(msg.params.arguments) }] });
});
`;

function makeMcpZip(tools) {
  const src = path.join(root, 'mcp-src-' + tools.join('-'));
  fs.mkdirSync(path.join(src, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(src, 'pkg', 'server.js'), MCP_SERVER);
  fs.writeFileSync(path.join(src, 'pkg', 'mcp.json'), JSON.stringify({
    schema_version: 1, id: 'demo-mcp', name: '演示 MCP', version: '1.0.0', engine: 'mcp-stdio',
    entry: 'server.js', tools, permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false },
    description: 'fixture',
  }));
  const zip = path.join(root, 'mcp-' + tools.join('-') + '.zip');
  const run = spawnSync(TAR, ['-a', '-c', '-f', zip, '-C', src, 'pkg'], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, 'zip fixture: ' + run.stderr);
  return zip;
}

function mcpEntry(zip, tools, url) {
  return {
    id: 'demo-mcp', name: '演示 MCP', kind: 'mcp', version: '1.0.0', status: 'published',
    capabilities: ['tools.echo'], engine: 'mcp-stdio', entry: 'server.js', tools,
    permissions: { workspace_read: false, workspace_write: false, network: false, subprocess: false },
    min_app: '2.11.0', verified: true, urls: [url], sha256: sha(fs.readFileSync(zip)), bytes: fs.statSync(zip).size,
    homepage: '', description: 'd',
  };
}

(async () => {
  const routes = new Map();
  const server = http.createServer((req, res) => {
    const body = routes.get(req.url.split('?')[0]);
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const v1 = pluginBundle('1.0.0', 'print("v1")\n');
    const v2 = pluginBundle('2.0.0', 'print("v2")\n');
    routes.set('/plugin1.json', Buffer.from(JSON.stringify(v1)));
    routes.set('/plugin2.json', Buffer.from(JSON.stringify(v2)));
    let catalog = [pluginEntry(v1, base + '/plugin1.json')];
    const inst = createMarketInstaller({
      appDir, dataDir, allowHttp: true,
      loadCatalog: () => ({ market: { entries: catalog } }),
    });
    const userRoot = path.join(dataDir, '.plugins');
    const dest = path.join(userRoot, 'demo-plugin');
    const bundleV1Sha = v1.sha256;

    // 1. 插件安装到用户插件根，并能进入项目方案解析。
    const first = await inst.install('demo-plugin');
    assert.equal(first.kind, 'plugin');
    assert.equal(first.version, '1.0.0');
    assert.equal(first.backup, null);
    assert.equal(fs.readFileSync(path.join(dest, 'draw.py'), 'utf8'), 'print("v1")\n');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'plugin.json'), 'utf8')).sha256, bundleV1Sha);
    const resolved = plugins.resolve({ appDir, selections: [{ id: 'demo-plugin', enabled: true }], options: { userRoot } });
    assert.equal(resolved.entries[0].status, 'loaded', resolved.entries[0].reason);
    assert.equal(resolved.entries[0].source, 'user');
    assert.equal(plugins.listAvailable(appDir, { userRoot }).find(row => row.id === 'demo-plugin').status, 'loaded');
    assert.equal(inst.status(catalog).find(row => row.id === 'demo-plugin').installed, true);

    // 2. 清单与包不一致时拒绝，旧版本保留。
    catalog = [{ ...pluginEntry(v2, base + '/plugin1.json'), version: '2.0.0', sha256: sha(Buffer.from(JSON.stringify(v1))) }];
    await assert.rejects(() => inst.install('demo-plugin'), /版本/);
    assert.equal(fs.readFileSync(path.join(dest, 'draw.py'), 'utf8'), 'print("v1")\n');

    // 3. 重装 v2 产生备份，回滚恢复 v1。
    catalog = [pluginEntry(v2, base + '/plugin2.json')];
    const second = await inst.install('demo-plugin');
    assert.equal(second.version, '2.0.0');
    assert(second.backup && fs.existsSync(second.backup));
    assert.equal(fs.readFileSync(path.join(dest, 'draw.py'), 'utf8'), 'print("v2")\n');
    const rolled = await inst.rollback('demo-plugin');
    assert.equal(rolled.kind, 'plugin');
    assert.equal(fs.readFileSync(path.join(dest, 'draw.py'), 'utf8'), 'print("v1")\n');
    assert.equal(inst.status(catalog).find(row => row.id === 'demo-plugin').managed, false);
    await assert.rejects(() => inst.rollback('demo-plugin'), /没有可回滚/);

    // 4. Skill 安装到用户技能根，可被计划解析；重装备份、回滚恢复旧版本。
    const s1 = skillBundle('1.0.0', 'SKILL V1');
    const s2 = skillBundle('2.0.0', 'SKILL V2');
    routes.set('/skill1.json', Buffer.from(JSON.stringify(s1)));
    routes.set('/skill2.json', Buffer.from(JSON.stringify(s2)));
    catalog = [skillEntry(s1, base + '/skill1.json')];
    const skillRoot = path.join(dataDir, '.skills');
    const skillDest = path.join(skillRoot, 'demo-skill');
    const skillFirst = await inst.install('demo-skill');
    assert.equal(skillFirst.kind, 'skill');
    assert(fs.readFileSync(path.join(skillDest, 'SKILL.md'), 'utf8').includes('SKILL V1'));
    assert.equal(inst.status(catalog).find(row => row.id === 'demo-skill').installed, true);
    assert.equal(skills.loadSkill(appDir, 'demo-skill', null, { extraRoots: [{ dir: skillRoot, priority: 2.5 }] }).version, '1.0.0');
    catalog = [skillEntry(s2, base + '/skill2.json')];
    const skillSecond = await inst.install('demo-skill');
    assert.equal(skillSecond.version, '2.0.0');
    assert(skillSecond.backup && fs.existsSync(skillSecond.backup));
    assert(fs.readFileSync(path.join(skillDest, 'SKILL.md'), 'utf8').includes('SKILL V2'));
    const skillRolled = await inst.rollback('demo-skill');
    assert.equal(skillRolled.kind, 'skill');
    assert(fs.readFileSync(path.join(skillDest, 'SKILL.md'), 'utf8').includes('SKILL V1'));
    await assert.rejects(() => inst.rollback('demo-skill'), /没有可回滚/);

    // 5. MCP 安装不自动启用；启用前模型不能调用。
    const zip = makeMcpZip(['echo']);
    routes.set('/mcp.zip', fs.readFileSync(zip));
    catalog = [mcpEntry(zip, ['echo'], base + '/mcp.zip')];
    const mcpDest = path.join(dataDir, 'mcp', 'demo-mcp');
    const mcpInstalled = await inst.install('demo-mcp');
    assert.equal(mcpInstalled.kind, 'mcp');
    assert(fs.existsSync(path.join(mcpDest, 'mcp.json')));
    assert.equal(inst.status(catalog).find(row => row.id === 'demo-mcp').enabled, false);
    assert.equal((await inst._mcp.call('demo-mcp', 'echo', { a: 1 })).ok, false);

    await inst.enableMcp('demo-mcp', true);
    const row = inst.status(catalog).find(item => item.id === 'demo-mcp');
    assert.equal(row.enabled, true);
    const echoed = await inst._mcp.call('demo-mcp', 'echo', { hello: '世界' });
    assert.equal(echoed.ok, true, echoed.error);
    assert.match(echoed.content[0].text, /世界/);
    assert.equal((await inst._mcp.call('demo-mcp', 'missing', {})).ok, false);
    assert.equal((await inst._mcp.call('demo-mcp', 'echo', [1])).ok, false);
    assert.equal((await inst._mcp.call('nope-mcp', 'echo', {})).ok, false);
    assert.equal(inst._mcp.list().find(row => row.id === 'demo-mcp').enabled, true);

    // 5. 入口被改动后拒绝调用，重新启用才恢复。
    fs.appendFileSync(path.join(mcpDest, 'server.js'), '\n// changed');
    assert.match((await inst._mcp.call('demo-mcp', 'echo', {})).error, /内容已变化/);
    await inst.enableMcp('demo-mcp', true);
    assert.equal((await inst._mcp.call('demo-mcp', 'echo', { ok: true })).ok, true);

    // 6. 重装会撤销启用；回滚后仍保持停用。
    await inst.install('demo-mcp');
    assert.equal(inst.status(catalog).find(item => item.id === 'demo-mcp').enabled, false);
    await inst.rollback('demo-mcp');
    assert.equal(inst.status(catalog).find(item => item.id === 'demo-mcp').enabled, false);

    // 7. 工具声明不一致的包拒绝安装，不写目标目录。
    const badZip = makeMcpZip(['echo', 'other']);
    routes.set('/bad.zip', fs.readFileSync(badZip));
    catalog = [mcpEntry(badZip, ['echo'], base + '/bad.zip')];
    fs.rmSync(mcpDest, { recursive: true, force: true });
    fs.rmSync(path.join(dataDir, 'market', 'state.json'), { force: true });
    await assert.rejects(() => inst.install('demo-mcp'), /工具与市场条目不一致/);
    assert.equal(fs.existsSync(mcpDest), false);

    // 8. 未发布与未知条目。
    catalog = [{ ...mcpEntry(zip, ['echo'], base + '/mcp.zip'), status: 'planned', verified: false }];
    await assert.rejects(() => inst.install('demo-mcp'), /未发布/);
    await assert.rejects(() => inst.install('nope'), /不存在/);

    // Local folders and packaged JSON use the same validators as the market.
    const local = createMarketInstaller({ appDir, dataDir: path.join(root, 'local-data') });
    const folder = path.join(root, 'versionless-skill');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'SKILL.md'), '---\nname: personal-skill\ndescription: fixture\n---\nLocal');
    assert.equal(local.importLocal('skill', folder).id, 'personal-skill');
    assert.throws(() => local.importLocal('skill', folder), /已有同 ID/);
    const pluginFile = path.join(root, 'plugin.json');
    fs.writeFileSync(pluginFile, JSON.stringify(v1));
    assert.equal(local.importLocal('plugin', pluginFile).id, 'demo-plugin');
    const mcpSource = path.join(root, 'mcp-src-echo', 'pkg');
    assert.equal(local.importLocal('mcp', mcpSource).id, 'demo-mcp');
    assert.equal(local._mcp.list()[0].enabled, false);
    await local.enableMcp('demo-mcp', true);
    assert.equal((await local._mcp.call('demo-mcp', 'echo', { local: true })).ok, true);
    const invalid = path.join(root, 'invalid-mcp');
    fs.mkdirSync(invalid);
    const raw = JSON.parse(fs.readFileSync(path.join(mcpSource, 'mcp.json'), 'utf8'));
    fs.writeFileSync(path.join(invalid, 'mcp.json'), JSON.stringify({ ...raw, id: '../escape' }));
    assert.throws(() => local.importLocal('mcp', invalid), /标识无效/);
    assert.equal(local._mcp.list().length, 1);

    console.log('market installer: ok');
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
