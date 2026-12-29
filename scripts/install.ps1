<#
.SYNOPSIS
  dsh-subagent-cleanup 一键安装 / 卸载脚本（Windows PowerShell 5.1+ / pwsh）
.DESCRIPTION
  将 dsh-subagent-cleanup 挂载到指定 DSH NEXT profile（默认 desktop）：
  1. 若未指定 -SourceDir：
     - 若脚本位于已解压的插件目录内，则直接使用该目录；
     - 否则下载 main 源码（-Tag 可选历史版本），安装到 $DSH_HOME\plugins 下的新目录。
  2. 备份 <profile>\package.json，并幂等写入 dependencies 与 dsh.profile.bundles。
  3. 创建 <profile>\node_modules\dsh-subagent-cleanup 目录联接（Junction）。
  不会自动重启 DSH NEXT，安装完成后请手动重启 DSH NEXT 生效。
#>
param(
  [string]$Profile = 'desktop',
  [string]$SourceDir = '',
  [string]$Tag = 'main',
  [switch]$DryRun,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$PkgName = 'dsh-subagent-cleanup'
$Repo = 'Wz0xx/dsh-subagent-cleanup'

function Say([string]$msg)  { Write-Host "[dsh-subagent-cleanup] $msg" -ForegroundColor Green }
function Warn([string]$msg) { Write-Host "[warn] $msg" -ForegroundColor Yellow }
function Die([string]$msg)  { Write-Host "[error] $msg" -ForegroundColor Red; exit 1 }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Die '未找到 node，请先安装 Node.js (>= 24) 并确保在 PATH 中。'
}

if ((& node -p "Number(process.versions.node.split('.')[0])") -as [int] -lt 24) { Die '需要 Node.js 24 或更高版本' }
if ($Profile -notmatch '^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$') { Die '无效的 profile 名' }

$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.dsh' } else { Join-Path $HOME '.dsh' }
$ProfileDir = Join-Path $DshHome ("profiles\" + $Profile)
$ProfilePkg = Join-Path $ProfileDir 'package.json'
$NodeModulesDir = Join-Path $ProfileDir 'node_modules'
$LinkPath = Join-Path $NodeModulesDir $PkgName

if (-not (Test-Path -LiteralPath $ProfilePkg)) {
  Die "未找到 profile 配置文件：$ProfilePkg（可通过 -Profile 指定其他 profile）"
}

function Backup-ProfilePkg {
  $stamp = (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6)
  $bak = "$ProfilePkg.bak-$stamp"
  if ($DryRun) {
    Say "[dry-run] 备份 $ProfilePkg -> $bak"
  } else {
    Copy-Item -LiteralPath $ProfilePkg -Destination $bak
    Say "已备份 profile package.json -> $bak"
  }
}

function Patch-ProfilePkg([string]$Mode, [string]$TargetPosix) {
  $js = @'
const fs = require('fs');
const pkgPath = process.argv[2];
const mode = process.argv[3];
const pkgName = process.argv[4];
const targetPosix = process.argv[5];

const raw = fs.readFileSync(pkgPath, 'utf8');
const pkg = JSON.parse(raw.replace(/^\uFEFF/, ''));

if (mode === 'install') {
  pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  pkg.dependencies[pkgName] = `link:${targetPosix}`;
  pkg.dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {};
  pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === 'object' ? pkg.dsh.profile : {};
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  if (!bundles.includes(pkgName)) bundles.push(pkgName);
  pkg.dsh.profile.bundles = bundles;
} else if (mode === 'uninstall') {
  if (pkg.dependencies && typeof pkg.dependencies === 'object') {
    delete pkg.dependencies[pkgName];
  }
  if (pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== pkgName);
  }
}

const tmp = pkgPath + '.dshsc-' + process.pid;
fs.writeFileSync(tmp, JSON.stringify(pkg, null, 2) + '\n', { flag: 'wx' });
fs.renameSync(tmp, pkgPath);
'@
  $tmpJs = Join-Path $env:TEMP ("dshsc-patch-" + [guid]::NewGuid().ToString('N') + '.js')
  Set-Content -LiteralPath $tmpJs -Value $js -Encoding UTF8
  try {
    & node $tmpJs $ProfilePkg $Mode $PkgName $TargetPosix
    if ($LASTEXITCODE -ne 0) { throw "更新 $ProfilePkg 失败（node exit $LASTEXITCODE）" }
  } finally {
    Remove-Item -LiteralPath $tmpJs -Force -ErrorAction SilentlyContinue
  }
}

function Check-Source([string]$Path) {
  $pkg = Get-Content -LiteralPath (Join-Path $Path 'package.json') -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($pkg.name -ne $PkgName) { throw "插件名称不符：$Path" }
  foreach ($file in @('index.js', 'client.js', 'cordis.patch.yml', 'lib\trash-ops.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Path $file) -PathType Leaf)) { throw "插件缺少 $file" }
  }
}

# Only replace a link; never recursively remove an existing package directory.
$ExistingLink = Get-Item -LiteralPath $LinkPath -Force -ErrorAction SilentlyContinue
if ($ExistingLink -and ($ExistingLink.LinkType -notin @('Junction', 'SymbolicLink') -or -not $ExistingLink.PSIsContainer)) {
  Die "目标不是目录链接，请先手动备份并移开：$LinkPath"
}
$OldTarget = if ($ExistingLink) { @($ExistingLink.Target)[0] }
if ($ExistingLink -and -not $OldTarget) { Die "不能确认原链接目标：$LinkPath" }

function Set-PluginLink([string]$Destination) {
  if ($ExistingLink) { [IO.Directory]::Delete($LinkPath, $false) }
  $made = $false
  try {
    if ($Destination) {
      New-Item -ItemType Junction -Path $LinkPath -Target $Destination -ErrorAction Stop | Out-Null
      $made = $true
      Patch-ProfilePkg 'install' ($Destination -replace '\\', '/')
    } else {
      Patch-ProfilePkg 'uninstall' ''
    }
  } catch {
    if ($made) { [IO.Directory]::Delete($LinkPath, $false) }
    if ($OldTarget) { New-Item -ItemType $ExistingLink.LinkType -Path $LinkPath -Target $OldTarget | Out-Null }
    throw
  }
}

if ($Uninstall) {
  Backup-ProfilePkg
  if ($DryRun) {
    Say "[dry-run] 卸载 $PkgName；仅移除链接和 profile 声明"
  } else {
    Set-PluginLink ''
    Say '卸载完成。保留源码、墓碑与回收站；请重启 DSH。'
  }
  return
}

# 解析插件源码目录
$TargetDir = ''
if (-not [string]::IsNullOrWhiteSpace($SourceDir)) {
  $TargetDir = (Resolve-Path -LiteralPath $SourceDir).Path
} elseif ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\package.json'))) {
  $localPkg = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\package.json') -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($localPkg.name -eq $PkgName) {
    $TargetDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
  }
}

if ([string]::IsNullOrWhiteSpace($TargetDir)) {
  $InstallRoot = Join-Path $DshHome 'plugins'
  if ($Tag -eq 'latest') {
    $Tag = (Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest").tag_name
  }
  if ($Tag -notmatch '^(main|v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$') { Die "无效 Tag: $Tag" }
  $Ref = if ($Tag -eq 'main') { 'heads/main' } else { "tags/$Tag" }
  $ZipUrl = "https://codeload.github.com/$Repo/zip/refs/$Ref"
  $TargetDir = Join-Path $InstallRoot ("$PkgName-$Tag-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  if ($DryRun) {
    Say "[dry-run] 将从 $ZipUrl 下载并解压到 $TargetDir"
  } else {
    if (-not (Test-Path -LiteralPath $InstallRoot)) { New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null }
    $tmpZip = Join-Path $env:TEMP ("$PkgName-" + [guid]::NewGuid().ToString('N') + '.zip')
    $tmpStage = Join-Path $env:TEMP ("$PkgName-stage-" + [guid]::NewGuid().ToString('N'))
    try {
      Say "正在下载 $ZipUrl ..."
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -Uri $ZipUrl -OutFile $tmpZip -UseBasicParsing
      # Windows PowerShell 5.1 can resolve an Archive module that expects a
      # newer .NET overload. This fresh staging path never needs overwrite.
      if (-not ('System.IO.Compression.ZipFile' -as [type])) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
      }
      if (Test-Path -LiteralPath $tmpStage) { throw '临时解压路径已存在' }
      [System.IO.Compression.ZipFile]::ExtractToDirectory($tmpZip, $tmpStage)
      $roots = @(Get-ChildItem -LiteralPath $tmpStage -Directory)
      if ($roots.Length -ne 1) { throw '下载目录结构异常' }
      $extracted = $roots[0].FullName
      Check-Source $extracted
      if (Test-Path -LiteralPath $TargetDir) { throw "安装目录已存在：$TargetDir" }
      Copy-Item -LiteralPath $extracted -Destination $TargetDir -Recurse
      Say "已解压插件至 $TargetDir"
    } finally {
      Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
      $stage = Get-Item -LiteralPath $tmpStage -Force -ErrorAction SilentlyContinue
      if ($stage -and $stage.Parent.FullName -eq (Get-Item -LiteralPath $env:TEMP).FullName -and
          $stage.Name -match '^dsh-subagent-cleanup-stage-[0-9a-f]{32}$' -and
          -not ($stage.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $stage.FullName -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

if (-not $DryRun) { Check-Source $TargetDir }
Backup-ProfilePkg
if ($DryRun) {
  Say "[dry-run] 设置 $ProfilePkg 的依赖与 bundles，创建 Junction：$LinkPath -> $TargetDir"
  return
}
if (-not (Test-Path -LiteralPath $NodeModulesDir)) {
  New-Item -ItemType Directory -Path $NodeModulesDir -Force | Out-Null
}
Set-PluginLink $TargetDir

Say "安装成功！"
Say "  插件目录：$TargetDir"
Say "  挂载链接：$LinkPath"
Say "请手动重启 DSH NEXT，然后打开「设置 → 子代理总览」使用。"
