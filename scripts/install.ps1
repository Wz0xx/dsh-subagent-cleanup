<#
.SYNOPSIS
  dsh-subagent-cleanup 一键安装 / 卸载脚本（Windows PowerShell 5.1+ / pwsh）
.DESCRIPTION
  将 dsh-subagent-cleanup 挂载到指定 DSH NEXT profile（默认 desktop）：
  1. 若未指定 -SourceDir：
     - 若脚本位于已解压的插件目录内，则直接使用该目录；
     - 否则自动从 GitHub Release 下载压缩包并解压到 $DSH_HOME\plugins\dsh-subagent-cleanup。
  2. 备份 <profile>\package.json，并幂等写入 dependencies 与 dsh.profile.bundles。
  3. 创建 <profile>\node_modules\dsh-subagent-cleanup 目录联接（Junction）。
  不会自动重启 DSH NEXT，安装完成后请手动重启 DSH NEXT 生效。
#>
param(
  [string]$Profile = 'desktop',
  [string]$SourceDir = '',
  [string]$Tag = 'v0.6.3',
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

$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.dsh' } else { Join-Path $HOME '.dsh' }
$ProfileDir = Join-Path $DshHome ("profiles\" + $Profile)
$ProfilePkg = Join-Path $ProfileDir 'package.json'
$NodeModulesDir = Join-Path $ProfileDir 'node_modules'
$LinkPath = Join-Path $NodeModulesDir $PkgName

if (-not (Test-Path -LiteralPath $ProfilePkg)) {
  Die "未找到 profile 配置文件：$ProfilePkg（可通过 -Profile 指定其他 profile）"
}

function Backup-ProfilePkg {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $bak = "$ProfilePkg.bak-$stamp"
  if ($DryRun) {
    Say "[dry-run] 备份 $ProfilePkg -> $bak"
  } else {
    Copy-Item -LiteralPath $ProfilePkg -Destination $bak -Force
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
const pkg = JSON.parse(raw);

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

fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
'@
  $tmpJs = Join-Path $env:TEMP ("dshsc-patch-" + [guid]::NewGuid().ToString('N') + '.js')
  Set-Content -LiteralPath $tmpJs -Value $js -Encoding UTF8
  try {
    & node $tmpJs $ProfilePkg $Mode $PkgName $TargetPosix
    if ($LASTEXITCODE -ne 0) { Die "更新 $ProfilePkg 失败（node exit $LASTEXITCODE）" }
  } finally {
    Remove-Item -LiteralPath $tmpJs -Force -ErrorAction SilentlyContinue
  }
}

if ($Uninstall) {
  Backup-ProfilePkg
  if ($DryRun) {
    Say "[dry-run] 从 $ProfilePkg 移除 $PkgName"
    Say "[dry-run] 移除目录联接 $LinkPath"
  } else {
    Patch-ProfilePkg 'uninstall' ''
    if (Test-Path -LiteralPath $LinkPath) {
      $item = Get-Item -LiteralPath $LinkPath -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        cmd /c rmdir "`"$LinkPath`"" | Out-Null
      } else {
        Remove-Item -LiteralPath $LinkPath -Recurse -Force
      }
      Say "已移除 $LinkPath"
    }
    Say "卸载完成！请手动重启 DSH NEXT 使变更生效（已清理的墓碑与回收站保留在 $DshHome 下）。"
  }
  exit 0
}

# 解析插件源码目录
$TargetDir = ''
if (-not [string]::IsNullOrWhiteSpace($SourceDir)) {
  $TargetDir = (Resolve-Path -LiteralPath $SourceDir).Path
} elseif ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot '..\package.json'))) {
  $localPkg = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\package.json') -Raw | ConvertFrom-Json
  if ($localPkg.name -eq $PkgName) {
    $TargetDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
  }
}

if ([string]::IsNullOrWhiteSpace($TargetDir)) {
  $InstallRoot = Join-Path $DshHome 'plugins'
  $TargetDir = Join-Path $InstallRoot $PkgName
  $ZipUrl = if ($Tag -eq 'latest') {
    "https://github.com/$Repo/releases/latest/download/$PkgName.zip"
  } else {
    "https://github.com/$Repo/releases/download/$Tag/$PkgName-$Tag.zip"
  }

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
      Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpStage -Force
      $extracted = Join-Path $tmpStage $PkgName
      if (-not (Test-Path -LiteralPath (Join-Path $extracted 'package.json'))) {
        $extracted = $tmpStage
      }
      if (Test-Path -LiteralPath $TargetDir) {
        Remove-Item -LiteralPath $TargetDir -Recurse -Force
      }
      Copy-Item -LiteralPath $extracted -Destination $TargetDir -Recurse -Force
      Say "已解压插件至 $TargetDir"
    } finally {
      Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $tmpStage -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

if (-not $DryRun -and -not (Test-Path -LiteralPath (Join-Path $TargetDir 'index.js'))) {
  Die "插件目录无效（未找到 index.js）：$TargetDir"
}

$TargetPosix = $TargetDir -replace '\\', '/'
Backup-ProfilePkg

if ($DryRun) {
  Say "[dry-run] 写入 $ProfilePkg -> dependencies[$PkgName] = link:$TargetPosix, bundles += $PkgName"
  Say "[dry-run] 创建 Junction：$LinkPath -> $TargetDir"
  exit 0
}

Patch-ProfilePkg 'install' $TargetPosix
if (-not (Test-Path -LiteralPath $NodeModulesDir)) {
  New-Item -ItemType Directory -Path $NodeModulesDir -Force | Out-Null
}
if (Test-Path -LiteralPath $LinkPath) {
  $existing = Get-Item -LiteralPath $LinkPath -Force
  if ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    cmd /c rmdir "`"$LinkPath`"" | Out-Null
  } else {
    Remove-Item -LiteralPath $LinkPath -Recurse -Force
  }
}
cmd /c mklink /J "`"$LinkPath`"" "`"$TargetDir`"" | Out-Null
if ($LASTEXITCODE -ne 0) { Die "创建 Junction 失败：$LinkPath -> $TargetDir" }

Say "安装成功！"
Say "  插件目录：$TargetDir"
Say "  挂载链接：$LinkPath"
Say "请手动重启 DSH NEXT，然后打开「设置 → 子代理总览」使用。"
