#!/bin/bash
# 一键全平台打包 + 端到端自动化验证流水线 (IINA / macOS / Windows / Android TV)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || echo "$HOME/.nvm/versions/node/v24.14.1/bin/node")}"
RELEASE_DIR="$REPO_ROOT/releases"
mkdir -p "$RELEASE_DIR"

echo "=========================================================="
echo " [Stage 1/4] IINA 插件端到端状态机测试与 .iinaplgz 打包"
echo "=========================================================="
"$NODE_BIN" --test "$REPO_ROOT/desktop/test/iina-plugin.test.mjs"
rm -f "$RELEASE_DIR/100LS-IINA-Plugin-v0.5.0.iinaplgz"
(cd "$REPO_ROOT" && zip -q -r "$RELEASE_DIR/100LS-IINA-Plugin-v0.5.0.iinaplgz" Info.json src/ ui/ README.md)

echo "=========================================================="
echo " [Stage 2/4] 桌面通用核心引擎与 SQLite 集成测试"
echo "=========================================================="
"$NODE_BIN" --test "$REPO_ROOT/desktop/test/engine.test.mjs"

echo "=========================================================="
echo " [Stage 3/4] macOS 原生客户端 (.app / .zip) 编译签名与自测"
echo "=========================================================="
"$REPO_ROOT/desktop/macos-native/build-macos.sh"
"$RELEASE_DIR/100LS Studio.app/Contents/MacOS/100LSStudio" --self-test --db /tmp/100ls_alltest.sqlite3
rm -f /tmp/100ls_alltest.sqlite3*

echo "=========================================================="
echo " [Stage 4/4] Windows (.exe) & Android TV (.apk) 编译签名与自测"
echo "=========================================================="
"$REPO_ROOT/desktop/windows-native/build-windows.sh"
"$REPO_ROOT/android-tv/build-apk.sh"

JH="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
[ -x "$JH/bin/javac" ] || JH="$(/usr/libexec/java_home)"
"$JH/bin/javac" -encoding UTF-8 -cp /tmp/100ls-tv-apk-build/classes -d /tmp/100ls-tv-apk-build/classes "$REPO_ROOT/android-tv/apk-test/TvEngineTest.java"
"$JH/bin/java" -cp /tmp/100ls-tv-apk-build/classes TvEngineTest

echo "=========================================================="
echo " ✅ 四端全部编译打包并通过端到端验证！产物目录: $RELEASE_DIR"
echo "=========================================================="
ls -lh "$RELEASE_DIR"
