#!/usr/bin/env bash
set -euo pipefail

PKG_NAME="dsh-subagent-cleanup"
REPO="Wz0xx/dsh-subagent-cleanup"
PROFILE="desktop"
SOURCE_DIR=""
TAG="v0.6.3"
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
      echo "Usage: install.sh [--profile desktop] [--source <dir>] [--tag v0.6.3] [--dry-run] [--uninstall]"
      exit 0
      ;;
    *) echo "[error] Unknown argument: $1" >&2; exit 1 ;;
  esac
done

say()  { printf '\033[32m[dsh-subagent-cleanup]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "未找到 node，请先安装 Node.js (>= 24)"

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
PROFILE_PKG="$PROFILE_DIR/package.json"
NODE_MODULES_DIR="$PROFILE_DIR/node_modules"
LINK_PATH="$NODE_MODULES_DIR/$PKG_NAME"

[[ -f "$PROFILE_PKG" ]] || die "未找到 profile 配置文件：$PROFILE_PKG"

backup_pkg() {
  local bak="$PROFILE_PKG.bak-$(date +%Y%m%d-%H%M%S)"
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
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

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

fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
NODE
}

if [[ "$UNINSTALL" -eq 1 ]]; then
  backup_pkg
  if [[ "$DRY_RUN" -eq 1 ]]; then
    say "[dry-run] 从 $PROFILE_PKG 移除 $PKG_NAME"
    say "[dry-run] 移除软链接 $LINK_PATH"
  else
    patch_pkg uninstall ""
    rm -rf "$LINK_PATH"
    say "卸载完成！请手动重启 DSH NEXT 使变更生效。"
  fi
  exit 0
fi

TARGET_DIR=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "$SOURCE_DIR" ]]; then
  TARGET_DIR="$(cd "$SOURCE_DIR" && pwd)"
elif [[ -f "$SCRIPT_DIR/../package.json" ]] && grep -q "\"name\": \"$PKG_NAME\"" "$SCRIPT_DIR/../package.json"; then
  TARGET_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
else
  INSTALL_ROOT="$DSH_HOME/plugins"
  TARGET_DIR="$INSTALL_ROOT/$PKG_NAME"
  VER="${TAG#v}"
  TGZ_URL="https://github.com/$REPO/releases/download/$TAG/$PKG_NAME-$VER.tgz"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    say "[dry-run] 将从 $TGZ_URL 下载并解压到 $TARGET_DIR"
  else
    command -v curl >/dev/null 2>&1 || die "需要 curl 下载发行包"
    mkdir -p "$TARGET_DIR"
    TMP_TGZ="$(mktemp)"
    trap 'rm -f "$TMP_TGZ"' EXIT
    say "正在下载 $TGZ_URL ..."
    curl -fsSL "$TGZ_URL" -o "$TMP_TGZ"
    rm -rf "$TARGET_DIR"
    mkdir -p "$TARGET_DIR"
    tar -xzf "$TMP_TGZ" -C "$TARGET_DIR" --strip-components=1
    say "已解压插件至 $TARGET_DIR"
  fi
fi

if [[ "$DRY_RUN" -eq 0 && ! -f "$TARGET_DIR/index.js" ]]; then
  die "插件目录无效（未找到 index.js）：$TARGET_DIR"
fi

backup_pkg
if [[ "$DRY_RUN" -eq 1 ]]; then
  say "[dry-run] 写入 $PROFILE_PKG -> dependencies[$PKG_NAME] = link:$TARGET_DIR, bundles += $PKG_NAME"
  say "[dry-run] 创建软链接：$LINK_PATH -> $TARGET_DIR"
  exit 0
fi

patch_pkg install "$TARGET_DIR"
mkdir -p "$NODE_MODULES_DIR"
rm -rf "$LINK_PATH"
ln -s "$TARGET_DIR" "$LINK_PATH"

say "安装成功！"
say "  插件目录：$TARGET_DIR"
say "  挂载链接：$LINK_PATH"
say "请手动重启 DSH NEXT，然后打开「设置 → 子代理总览」使用。"
