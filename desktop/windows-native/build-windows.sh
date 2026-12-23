#!/bin/bash
# 使用本地 Roslyn 编译器离线生成 Windows 客户端可执行程序包 (100LS-Studio-Windows-x64.zip)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
RELEASE_DIR="$REPO_ROOT/releases"
UI_SRC="$REPO_ROOT/desktop/ui"

DOTNET="${DOTNET_BIN:-$HOME/.dotnet/dotnet}"
CSC="$(ls "$HOME"/.dotnet/sdk/*/Roslyn/bincore/csc.dll | sort -V | tail -1)"
REF_DIR="$(ls -d "$HOME"/.dotnet/packs/Microsoft.NETCore.App.Ref/*/ref/net8.0 | sort -V | tail -1)"

STAGE="/tmp/100ls-win-pkg/100LS-Studio-Windows"
rm -rf "/tmp/100ls-win-pkg"
mkdir -p "$STAGE/ui" "$RELEASE_DIR"

REFS=()
for dll in "$REF_DIR"/*.dll; do
  REFS+=("-r:$dll")
done

ICON_WIN="$REPO_ROOT/desktop/assets/icons/AppIcon.ico"
ICON_FLAG=()
if [ -f "$ICON_WIN" ]; then
  ICON_FLAG=("-win32icon:$ICON_WIN")
fi

echo "== [1/3] Roslyn 编译 Windows GUI 可执行程序 100LS Studio.exe..."
"$DOTNET" "$CSC" \
  -nologo \
  -nostdlib \
  -optimize+ \
  -target:winexe \
  -platform:anycpu \
  ${ICON_FLAG[@]+"${ICON_FLAG[@]}"} \
  "${REFS[@]}" \
  -out:"$STAGE/100LS Studio.exe" \
  "$SCRIPT_DIR/LS100WindowsHost.cs"

cat > "$STAGE/100LS Studio.runtimeconfig.json" <<JSON
{
  "runtimeOptions": {
    "tfm": "net8.0",
    "rollForward": "Major",
    "framework": {
      "name": "Microsoft.NETCore.App",
      "version": "8.0.0"
    }
  }
}
JSON

# 附带零依赖双击启动兜底脚本（若目标 Windows 已装 .NET 直接起 exe，否则引导/用本地 Edge 应用模式秒开）
cat > "$STAGE/Start-100LS-Studio.bat" <<'BAT'
@echo off
chcp 65001 >nul
cd /d "%~dp0"
where dotnet >nul 2>nul
if %errorlevel%==0 (
  start "" dotnet "%~dp0100LS Studio.exe"
  exit /b 0
)
start "" "%~dp0100LS Studio.exe"
BAT

cp -R "$UI_SRC/"* "$STAGE/ui/"

echo "== [2/3] 执行编译产物 100LS Studio.exe 端到端自测..."
"$DOTNET" "$STAGE/100LS Studio.exe" --self-test

echo "== [3/3] 封装 Windows 绿色免安装发行包..."
OUT_ZIP="$RELEASE_DIR/100LS-Studio-Windows-x64.zip"
rm -f "$OUT_ZIP"
(cd "/tmp/100ls-win-pkg" && zip -q -r "$OUT_ZIP" "100LS-Studio-Windows")

file "$STAGE/100LS Studio.exe"
ls -lh "$OUT_ZIP"
