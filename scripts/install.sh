#!/usr/bin/env bash
set -euo pipefail

PKG_NAME="dsh-subagent-cleanup"
REPO="Wz0xx/dsh-subagent-cleanup"
PROFILE="desktop"
SOURCE_DIR=""
TAG="main"
DRY_RUN=0
UNINSTALL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) PROFILE="${2:?missing profile}"; shift 2 ;;
    --source)  SOURCE_DIR="${2:?missing source}"; shift 2 ;;
    --tag)     TAG="${2:?missing tag}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help)
      echo "Usage: install.sh [--profile desktop] [--source <dir>] [--tag main|vX.Y.Z] [--dry-run] [--uninstall]"
      exit 0
      ;;
    *) echo "[error] Unknown argument: $1" >&2; exit 1 ;;
  esac
done

say()  { printf '\033[32m[dsh-subagent-cleanup]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js (>= 24)"

node -e 'if (Number(process.versions.node.split(".")[0]) < 24) process.exit(1)' || die "需要 Node.js 24 或更高版本"
[[ "$PROFILE" =~ ^[[:alnum:]_-][[:alnum:]_.-]*$ ]] || die "无效的 profile 名"

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
PROFILE_PKG="$PROFILE_DIR/package.json"
NODE_MODULES_DIR="$PROFILE_DIR/node_modules"
LINK_PATH="$NODE_MODULES_DIR/$PKG_NAME"

[[ -f "$PROFILE_PKG" ]] || die "未找到 profile 配置文件：$PROFILE_PKG"

backup_pkg() {
  local bak="$PROFILE_PKG.bak-$(date +%Y%m%d-%H%M%S)-$$-$RANDOM"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    say "[dry-run] 备份 $PROFILE_PKG -> $bak"
  else
    cp "$PROFILE_PKG" "$bak"
    say "已备份 profile package.json -> $bak"
  fi
}

patch_pkg() {
  local mode="$1"
  local target_dir="${2:-}"
  node - "$PROFILE_PKG" "$mode" "$PKG_NAME" "$target_dir" <<'NODE'
const fs = require('fs');
const [pkgPath, mode, pkgName, targetDir] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));

if (mode === 'install') {
  pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  pkg.dependencies[pkgName] = `link:${targetDir}`;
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
NODE
}

if [[ -e "$LINK_PATH" && ! -L "$LINK_PATH" ]]; then
  die "目标不是软链接，请先手动备份并移开：$LINK_PATH"
fi

if [[ "$UNINSTALL" -eq 1 ]]; then
  backup_pkg
  if [[ "$DRY_RUN" -eq 1 ]]; then
    say "[dry-run] 从 $PROFILE_PKG 移除 $PKG_NAME"
    say "[dry-run] 移除软链接 $LINK_PATH"
  else
    patch_pkg uninstall ""
    if [[ -L "$LINK_PATH" ]]; then rm "$LINK_PATH"; fi
    say "卸载完成！请手动重启 DSH NEXT 使变更生效。"
  fi
  exit 0
fi

TARGET_DIR=""
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" ]]; then SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; fi
if [[ -n "$SOURCE_DIR" ]]; then
  TARGET_DIR="$(cd "$SOURCE_DIR" && pwd)"
elif [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/../package.json" ]] && grep -q "\"name\": \"$PKG_NAME\"" "$SCRIPT_DIR/../package.json"; then
  TARGET_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
else
  INSTALL_ROOT="$DSH_HOME/plugins"
  if [[ "$TAG" == "latest" ]]; then
    TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).tag_name')"
  fi
  [[ "$TAG" =~ ^(main|v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$ ]] || die "无效 Tag: $TAG"
  REF="tags/$TAG"
  if [[ "$TAG" == "main" ]]; then REF="heads/main"; fi
  TARGET_DIR="$INSTALL_ROOT/$PKG_NAME-$TAG-XXXXXXXX"
  TGZ_URL="https://codeload.github.com/$REPO/tar.gz/refs/$REF"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    say "[dry-run] 将从 $TGZ_URL 下载并解压到 $TARGET_DIR"
  else
    command -v curl >/dev/null 2>&1 || die "需要 curl 下载发行包"
    mkdir -p "$INSTALL_ROOT"
    TMP_TGZ="$(mktemp)"
    trap 'rm -f "$TMP_TGZ"' EXIT
    say "正在下载 $TGZ_URL ..."
    curl -fsSL "$TGZ_URL" -o "$TMP_TGZ"
    TARGET_DIR="$(mktemp -d "$TARGET_DIR")"
    tar -xzf "$TMP_TGZ" -C "$TARGET_DIR" --strip-components=1
    say "已解压插件至 $TARGET_DIR"
  fi
fi

if [[ "$DRY_RUN" -eq 0 ]]; then
  node -e 'const p=require("node:path"); if (require(p.resolve(process.argv[1],"package.json")).name !== process.argv[2]) process.exit(1)' "$TARGET_DIR" "$PKG_NAME" || die "插件名称不符"
  for file in index.js client.js cordis.patch.yml lib/trash-ops.mjs; do
    [[ -f "$TARGET_DIR/$file" ]] || die "插件缺少 $file"
  done
fi

backup_pkg
if [[ "$DRY_RUN" -eq 1 ]]; then
  say "[dry-run] 写入 $PROFILE_PKG -> dependencies[$PKG_NAME] = link:$TARGET_DIR, bundles += $PKG_NAME"
  say "[dry-run] 创建软链接：$LINK_PATH -> $TARGET_DIR"
  exit 0
fi

mkdir -p "$NODE_MODULES_DIR"
OLD_TARGET=""
if [[ -L "$LINK_PATH" ]]; then OLD_TARGET="$(readlink "$LINK_PATH")"; fi
ln -sfn "$TARGET_DIR" "$LINK_PATH"
if ! patch_pkg install "$TARGET_DIR"; then
  if [[ -n "$OLD_TARGET" ]]; then ln -sfn "$OLD_TARGET" "$LINK_PATH"; else rm "$LINK_PATH"; fi
  die "更新 profile 失败，已还原链接"
fi

say "安装成功！"
say "  插件目录：$TARGET_DIR"
say "  挂载链接：$LINK_PATH"
say "请手动重启 DSH NEXT，然后打开「设置 → 子代理总览」使用。"
