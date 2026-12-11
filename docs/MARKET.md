# 扩展市场与资料包发布

官方扩展发布在独立的 [羲和扩展市场仓库](https://github.com/wangzhiguan72-droid/xihe-agent-marketplace)。主程序 2.11.1 内置三项竞赛 Skill 和学术检索 MCP，市场提供相应的独立安装包。

## 导入自己的扩展

打开「设置 → 资料库与扩展市场 → 本机扩展」，选类型并填写绝对路径。桌面端也可用「选择目录」。

| 类型 | 选择的内容 | 生效入口 |
| --- | --- | --- |
| Skill | 含 `SKILL.md` 的目录，或发布工具生成的 JSON 包 | 项目方案选择该 Skill |
| 插件 | 含 `manifest.json` 和入口文件的目录，或插件 JSON 包 | 项目方案启用图表插件，外观设置选用壁纸 |
| MCP | 含 `mcp.json` 和相对 `.js` 入口的目录 | 本机 MCP 列表查看声明的工具并启用 |

本机导入保留已安装的同名用户扩展。启用的 MCP 以本机 Node 子进程运行，目前支持羲和的 `mcp-stdio` 包格式，同包可携带 JavaScript 依赖。完整的 MCP 清单示例见 [学术检索 MCP](../vendor/academic-search-mcp/mcp.json)。图表与壁纸插件的清单见 [内置插件](../plugins)。

羲和的市场只有三类条目：`skill`（技能包）、`plugin`（插件）、`mcp`（MCP 服务）。资料包走另一份清单 `packs/index.json`。全部是静态文件：https 下载地址 + SHA-256，不依赖自建服务器，也不产生按客户计费。

## 安装位置

| 类型 | 安装器 | 落盘位置 | 生效方式 |
| --- | --- | --- | --- |
| skill | `core/market_installer.js` | `data/.skills/<id>/` | 下一个项目方案可直接选；项目根同名 Skill 优先 |
| plugin | 同上 | `data/.plugins/<id>/` | 在项目方案插件区启用；壁纸类在设置 → 外观选用 |
| mcp | 同上 | `data/mcp/<id>/` | 安装后仍需在设置里显式启用 |
| 资料包 | `core/pack_installer.js` | 清单 `dest` 指定（如 `data/papers/...`） | 解压即用，不改其他文件 |

下载全部先落暂存区，流式校验 SHA-256，再备份旧版本并原子切换；安装阶段不执行包内代码。

## 发布一个条目

```bash
# 1. 生成签名密钥（只做一次；私钥不要进仓库、不要进便携包）
node scripts/publisher_key.js --key-id xihe-main --out D:/keys
# 把输出的 public_record 合并进 market/publisher_keys.json 的 keys 数组

# 2. 打包 + 算 SHA-256（没有 URL 时只产出草稿，不会写 published）
node scripts/publish_market.js \
  --kind skill --dir skills/contest-modeling-apmcm \
  --id contest-modeling-apmcm --name "亚太杯 APMCM 工作流" --version 1.0.0 \
  --out release/market

# 3. 上传第 2 步生成的资产（推荐 GitHub Release，公开免费）
#    拿到真实 https 地址后，带签名写清单
node scripts/publish_market.js \
  --kind skill --dir skills/contest-modeling-apmcm \
  --id contest-modeling-apmcm --name "亚太杯 APMCM 工作流" --version 1.0.0 \
  --url https://github.com/<owner>/<repo>/releases/download/<tag>/<file>.json \
  --sign-key D:/keys/xihe-main-private.pem --key-id xihe-main \
  --write
```

- `--write` 必须同时有 https 地址；没有地址时条目只能是 `planned`，不会用假地址占位。
- 签名覆盖 `(kind, id, version, bytes, sha256)`。安装器发现条目带 `signature` 时会用 `market/publisher_keys.json` 中的受信公钥校验；没有受信公钥或校验失败直接拒绝安装。
- 资料包额外需要 `--pack-kind knowledge|skills|templates|runtime`、`--dest`（白名单前缀：`vendor/ data/ knowledge/ skills/ templates/ contest_packages/`）、`--verify`（包内必须存在的路径）。
- 上传前先自查论文/图片里的姓名、学校、单位与研究数据；仓库是公开的，发布即公开。

## 清单自更新（可选，默认关闭）

设置 → 资料库与扩展市场 → 清单自更新。只更新清单，不下载资产，也不会自动应用。

远端文件格式（`update-manifest.json`）：

```json
{
  "schema_version": 1,
  "updated": "2026-11-26",
  "packs": { "schema_version": 1, "updated": "2026-11-26", "app_min": "2.11.0", "entries": [] },
  "market": { "schema_version": 1, "updated": "2026-11-26", "app_min": "2.11.0", "entries": [] }
}
```

- 地址只允许 https，不含账号信息，单文件 ≤ 1 MB，超时 15 秒。
- 开启“要求签名”时，所有 `published` 条目都必须带可校验的 Ed25519 签名，否则整份清单拒绝。
- 检查结果先进入待确认状态；点“应用更新”才备份 `packs/index.json` 与 `market/registry.json` 到 `data/market/backups/manifest/<时间>/` 并原子替换。
- 开启自动检查后，服务启动时最多每 6 小时检查一次；只刷新待确认状态，不自动改清单。

## 官方扩展与历史资料包

当前官方版本见 [扩展市场 Release](https://github.com/wangzhiguan72-droid/xihe-agent-marketplace/releases/latest)。包含 7 个 Skill、2 个插件和 1 个学术检索 MCP。签名清单的默认更新地址是市场仓库的 `releases/latest/download/update-manifest.json`。

维护者可用 `node scripts/build-market-catalog.js <市场仓库目录> <资产 HTTPS 根地址> <YYYY-MM-DD> <签名密钥路径> <key_id>` 从项目当前源码生成资产和签名清单。资产上传到对应版本的 Release 后，再替换内置 `market/registry.json`。

已发布到 GitHub Release [market-2026.11.26](https://github.com/wangzhiguan72-droid/xihe-agent-desktop/releases/tag/market-2026.11.26)，清单中为 `published` 且带 `xihe-main` 签名：

- `modeling-papers-samples-2026-2026.11.26.zip`：本人的三份 2026 建模论文 PDF（国赛 C、国赛 A、华数杯 C），2.15 MB，安装在 `data/papers`。
- `contest-modeling-apmcm-1.0.0.json`、`my-mathorcup-bigdata-2026.11.25.3.json`：两份技能包，安装到可写数据目录的技能市场。

同一 Release 内附各资产的 `.sha256` 文件。发布前已扫描论文与技能包，未包含姓名、学校、学号、邮箱、电话等个人身份信息。

网页搜索运行时仍通过主程序的资料包清单下载安装，安装时使用 `market/publisher_keys.json` 中的公钥校验。

## 故障排查

- **条目拒绝安装**：确认 `status=published` 且同时有 https 地址与 64 位 sha256；带签名时确认 key_id 在 `market/publisher_keys.json`。
- **签名失败**：签名内容限 `(kind,id,version,bytes,sha256)`；重打包后 bytes/sha 变化必须重签。
- **壁纸不显示**：确认插件 `capabilities` 恰为 `["ui.wallpaper"]`、`engine=static-asset`、入口是 `.png/.jpg/.jpeg/.webp`，四项权限全为 `false`。
- **清单应用后条目消失**：远端清单是整份替换，不是合并；先在待确认预览里看 `changes`，需要时从备份目录恢复。
