# dsh-subagent-cleanup (v0.6.5)

适配 **DSH NEXT** 的零依赖安全子代理清理插件：**设置页「子代理总览」+ 回收站一键恢复 + 定时轻量提醒 + 墓碑防重启回魂 + 零依赖 CLI 工具**。

## 0.6.5 兼容范围

| 来源 | 实测版本 |
| --- | --- |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/releases) | `0.2.3-alpha.4`；`0.3.0-alpha.1`、`0.3.0-rc.1` 至 `rc.5`；`0.4.0-alpha.1` 至 `alpha.3`、`0.4.0-rc.1`、`0.4.0-rc.2` |
| [DSH Desktop](https://github.com/anywhere-labs/dsh-desktop/releases) Windows x64 | `2.0.28-next`（内置 `0.3.0-rc.2`）、`2.0.29-next`（`0.3.0-rc.3`）、`2.0.30-beta.1`（`0.4.0-alpha.1`） |

在 Node.js 24.22.3 上，使用官方 npm 运行时组件和三个桌面包内的实际模块，分别验证 JSONL、SQLite 两种存储以及原生工具和 `run_code` 两个入口。以上 12 个官方版本另分别启动完整 Web 宿主，检查组合加载、认证、插件路由和 CLI。在 `0.3.0-rc.5`、`0.4.0-rc.1` 及 `0.4.0-rc.2` 上，还通过独立 Chrome 配置打开清理插件设置页，切换列表、回收站与提醒，验证刷新响应。使用隔离 profile、测试数据和模拟执行端，不涉及真实模型账号或 Electron 窗口操作。版本范围声明不代表其他未发布版本已验证。

**没有本地目录，不等于子代理已失效。** 在线检查会同时读取宿主投影、运行状态和持久化服务。外部执行、共享存储、未知模式或读失败的记录不会仅因缺少 UUID 目录而被清理。运行中的外部子代理同样会被锁定。

- **独立目录**：按批次移入回收站，支持恢复目录和缓存。
- **SQLite / 共享存储和外部执行**：手工选择时仅从父会话列表移除，保留底层数据；恢复时回填记录。此操作不释放共享数据库空间。按时间批量清理会跳过这些记录。
- **设置页**：在各版真实槽位组件、React 和 jsdom 中验证选择保护、移除、恢复。提醒使用宿主调度服务，更新失败时保留原配置。

## 为什么之前删不掉 / 重启又复活？

- 活会话使用宿主内存中的 `subagentCatalog` 投影。`storages/session_projcache/sessions/<父会话id>.json` 可能只是快照，并不适合作为唯一依据。
- 只移除子会话目录会留下点不开的条目；只编辑磁盘投影也可能被宿主写回。会话恢复时，宿主还可能重新折叠历史事件。
- 本插件会在 `storages/subagent-cleanup-tombstones.json` 维护一份**持久化墓碑表**：每次清理记录进墓碑，重启或恢复会话时自动滤除已清除条目，同时在前端 `ProjectionValueStore` 定点清除旧缓存并触发刷新（不修改主会话聊天日志）；在回收站点击**一键恢复**时会自动移除对应墓碑。请保留回收站批次，直到确认无需恢复。

---

## 核心功能

1. **设置 → 「子代理总览」图形界面**：
   - **子代理列表**：按父会话分组展示所有子代理（标题、创建时间、mode、占用体积、状态）。
   - **运行中保护**：正在 `RUNNING` 的子代理自动锁定，禁止误删。
   - **安全清除**：按存储类型处理所选条目，提交前复查活跃状态和目录归属，将可移动的目录及子缓存转入回收站，并同步宿主和界面。
   - **一键清幽灵**：只移除经检查确实缺失的条目；识别失败时保留。
2. **回收站 Tab（按批次恢复）**：
   - 列出历史 `subagent-trash-*` 批次清单，支持**一键恢复**（搬回所有目录与缓存，并按并集回填父会话投影行，不会覆盖之后新开的子代理）。
3. **定时轻量提醒 Tab（只读不自动删）**：
   - 对接 DSH 原生 `schedule` 服务，支持开启/关闭、每天或每周、指定时间（默认 `21:30`）、接收主会话、最小触发阈值（默认 `3` 条）。
   - 仅做只读检查并在达到阈值时简短提醒你来设置页手动处理，绝不擅自删除任何数据。
4. **安全边界**：
   - 模型侧注册的 `subagent_*` 工具**永不移动或删除任何目录**（`DIRECTORY_MUTATION = false`），目录移动仅限设置页人工点击或本机 CLI。
   - 零第三方运行时依赖，纯 Node.js（`>= 24`）原生模块实现。

---

## 安装方式

从仓库目录执行脚本时优先链接本地源码；单独下载或通过管道执行时默认下载 `main` 分支，不再固定到旧版。要安装指定的已发布标签，可使用独立脚本的 `-Tag vX.Y.Z` / `--tag vX.Y.Z`。先用 `-DryRun` / `--dry-run` 查看目标 profile，安装后完全退出并重新打开 DSH。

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

### 方式三：手动安装

1. 下载 [main 源码](https://github.com/Wz0xx/dsh-subagent-cleanup/archive/refs/heads/main.zip) 或 [已发布版本](https://github.com/Wz0xx/dsh-subagent-cleanup/releases)，解压并核对插件根目录的 `package.json` 版本。
2. 在目标 profile（如 `~/.dsh/profiles/desktop/package.json`）的 `dependencies` 中加入 `"dsh-subagent-cleanup": "link:<插件目录路径>"`，并在 `dsh.profile.bundles` 中加入 `"dsh-subagent-cleanup"`。
3. 在 `<profile>/node_modules/dsh-subagent-cleanup` 创建指向插件目录的软链接 / Windows Junction。
4. **重启 DSH NEXT**，打开左下角 **设置 → 子代理总览** 即可使用。

---

## 零依赖命令行工具（可选）

在插件目录下执行。清理默认预览，`--apply` 需要指定父会话 ID，`--restore` 直接执行恢复。建议使用在线默认回收站，由宿主核对清单后执行。`--offline` 只用于已完全停止的 DSH；连不上宿主不代表宿主已停止。

若 Web 宿主要求登录，优先使用已登录的设置页。也可在 PowerShell 7 中通过管道输入当前本机 Web 启动链接（不要把链接放进命令行、脚本或日志）。仅允许与插件端点同源的回环地址，登录信息只在本次进程中使用：

```powershell
Read-Host -MaskInput 'DSH Web 启动链接' | node cli/subagent-list.mjs --login-stdin --json
```

以下命令在不要求额外登录的环境可直接使用；需要登录时使用相同的管道方式并加 `--login-stdin`。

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

# 5. 从指定批次恢复
node cli/subagent-clean.mjs --restore "<trash目录路径>"
```

---

## 测试验证

```powershell
node test/test-cleanup.mjs
node test/test-purge.mjs
node test/test-cli.mjs
node test/test-client.mjs
node test/test-trash.mjs
node test/test-dsh030.mjs
node test/test-dsh040.mjs
```

## 致谢 / Contributors

- **[@myh157862](https://github.com/myh157862)（0AB）**：提供最初的可复现方案包与核心根因定位（`subagentCatalog` 进程内投影 cell 同步、目录安全分离与 CLI 清理架构）。
- **[@Wz0xx](https://github.com/Wz0xx)**：DSH NEXT 适配、设置页「子代理总览」与回收站一键恢复、持久化墓碑防重启回魂、定时轻量提醒及前端 `ProjectionValueStore` 实时刷新穿透。

## License

[MIT](./LICENSE)
