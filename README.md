# dsh-subagent-cleanup (v0.6.3)

适配 **DSH NEXT** 的零依赖安全子代理清理插件：**设置页「子代理总览」+ 回收站一键恢复 + 定时轻量提醒 + 墓碑防重启回魂 + 零依赖 CLI 工具**。

## 为什么之前删不掉 / 重启又复活？

- DSH 的子代理列表真源在宿主进程内存的 `sessionProjections`（`subagentCatalog` cell）里，磁盘上的 `storages/session_projcache/sessions/<父会话id>.json` 只是定时快照（每 5 秒 / 200 事件 / `turn/end` 覆盖写回）。
- 只删子代理目录会产生点不开的“幽灵行”；只改磁盘 JSON 几秒内会被宿主内存写回；而当主会话在重启后被 `agents.resume()` 重新打开时，宿主会从聊天日志 `session.v4.jsonl.zstd` 从事件 0 重折出历史条目。
- 本插件会在 `storages/subagent-cleanup-tombstones.json` 维护一份**持久化墓碑表**：每次清理记录进墓碑，重启或恢复会话时自动滤除已清除条目，同时在前端 `ProjectionValueStore` 定点清除旧缓存并触发刷新（不修改主会话聊天日志）；在回收站点击**一键恢复**时会自动移除对应墓碑，100% 无损可逆。

---

## 核心功能

1. **设置 → 「子代理总览」图形界面**：
   - **子代理列表**：按父会话分组展示所有子代理（标题、创建时间、mode、占用体积、状态）。
   - **运行中保护**：正在 `RUNNING` 的子代理自动锁定，禁止误删。
   - **安全清除**：支持单条或批量勾选「移入回收站并清除」，先将目录、递归孙代与子缓存完整移入可撤回 trash，再同步宿主内存 cell 并实时刷新界面。
   - **一键清幽灵**：自动识别并清理目录已不存在的幽灵条目。
2. **回收站 Tab（100% 无损恢复）**：
   - 列出历史 `subagent-trash-*` 批次清单，支持**一键恢复**（搬回所有目录与缓存，并按并集回填父会话投影行，不会覆盖之后新开的子代理）。
3. **定时轻量提醒 Tab（只读不自动删）**：
   - 对接 DSH 原生 `schedule` 服务，支持开启/关闭、每天或每周、指定时间（默认 `21:30`）、接收主会话、最小触发阈值（默认 `3` 条）。
   - 仅做只读检查并在达到阈值时简短提醒你来设置页手动处理，绝不擅自删除任何数据。
4. **安全边界**：
   - 模型侧注册的 `subagent_*` 工具**永不移动或删除任何目录**（`DIRECTORY_MUTATION = false`），目录移动仅限设置页人工点击或本机 CLI。
   - 零第三方运行时依赖，纯 Node.js（`>= 24`）原生模块实现。

---

## 安装方式

### 方式一：Windows PowerShell 一键安装（推荐）

打开 PowerShell，直接运行：

```powershell
$s = (irm 'https://raw.githubusercontent.com/Wz0xx/dsh-subagent-cleanup/main/scripts/install.ps1').TrimStart([char]0xFEFF)
& ([scriptblock]::Create($s))
```

若已下载仓库或 Release 压缩包，解压后在插件目录中执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

> 常用参数：`-Profile desktop`（默认，可换其他 profile）、`-DryRun`（仅预览不修改）、`-Uninstall`（卸载并自动备份 `package.json`）。

### 方式二：macOS / Linux 一键安装

```bash
curl -fsSL https://raw.githubusercontent.com/Wz0xx/dsh-subagent-cleanup/main/scripts/install.sh | bash
```

或在本地插件目录中执行：

```bash
bash ./scripts/install.sh
```

### 方式三：手动从 Release 安装

1. 前往 [Releases](https://github.com/Wz0xx/dsh-subagent-cleanup/releases) 下载 `dsh-subagent-cleanup-v0.6.3.zip`（或 `.tgz`）并解压到任意本地目录（例如 `~/.dsh/plugins/dsh-subagent-cleanup`）。
2. 在目标 profile（如 `~/.dsh/profiles/desktop/package.json`）的 `dependencies` 中加入 `"dsh-subagent-cleanup": "link:<插件目录路径>"`，并在 `dsh.profile.bundles` 中加入 `"dsh-subagent-cleanup"`。
3. 在 `<profile>/node_modules/dsh-subagent-cleanup` 创建指向插件目录的软链接 / Windows Junction。
4. **重启 DSH NEXT**，打开左下角 **设置 → 子代理总览** 即可使用。

---

## 零依赖命令行工具（可选）

在插件目录下执行（默认全部 dry-run，不写任何字节）：

```powershell
# 1. 查看所有含子代理的会话
node cli/subagent-list.mjs

# 2. 查看某个父会话下的子代理明细
node cli/subagent-list.mjs <父会话id> --full

# 3. 定点安全删除（先预览，确认后再加 --apply）
node cli/subagent-clean.mjs --session <父会话id> --only <子代理id1,子代理id2>
node cli/subagent-clean.mjs --session <父会话id> --only <子代理id1,子代理id2> --apply

# 4. 按时间批量清理（例如 1 天前）
node cli/subagent-clean.mjs --session <父会话id> --older-than 1d --apply

# 5. 一键无损撤回
node cli/subagent-clean.mjs --restore "<trash目录路径>"
```

---

## 测试验证

```powershell
node test/test-cleanup.mjs
node test/test-purge.mjs
node test/test-cli.mjs
node test/test-client.mjs
```

## 致谢 / Contributors

- **[@myh157862](https://github.com/myh157862)（0AB）**：提供最初的可复现方案包与核心根因定位（`subagentCatalog` 进程内投影 cell 同步、目录安全分离与 CLI 清理架构）。
- **[@Wz0xx](https://github.com/Wz0xx)**：DSH NEXT 适配、设置页「子代理总览」与回收站一键恢复、持久化墓碑防重启回魂、定时轻量提醒及前端 `ProjectionValueStore` 实时刷新穿透。

## License

[MIT](./LICENSE)
