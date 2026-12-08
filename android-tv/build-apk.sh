#!/bin/bash
# 使用本地 Android SDK Build-Tools 离线编译并签名生成可直装的 Android TV APK
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
RELEASE_DIR="$REPO_ROOT/releases"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1)"
AJAR="$(ls -d "$SDK"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -1)"

JH=""
for c in "${JAVA_HOME:-}" \
         "/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
         "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home" \
         "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home"; do
  if [ -n "$c" ] && [ -x "$c/bin/javac" ]; then JH="$c"; break; fi
done
if [ -z "$JH" ]; then
  JH="$(/usr/libexec/java_home 2>/dev/null || true)"
fi
[ -x "$JH/bin/javac" ] || { echo "未找到 JDK (javac)"; exit 1; }

export JAVA_HOME="$JH"
JAVAC="$JH/bin/javac"
JAVA="$JH/bin/java"
KEYTOOL="$JH/bin/keytool"

WORK="/tmp/100ls-tv-apk-build"
rm -rf "$WORK"
mkdir -p "$WORK/classes" "$WORK/dex" "$WORK/res-compiled" "$WORK/pkg" "$RELEASE_DIR"

echo "== [1/5] aapt2 编译 TV 资源与 AndroidManifest.xml..."
"$BT/aapt2" compile --dir "$SCRIPT_DIR/app/src/main/res" -o "$WORK/res-compiled/res.zip"
"$BT/aapt2" link \
  -o "$WORK/base.apk" \
  -I "$AJAR" \
  --manifest "$SCRIPT_DIR/app/src/main/AndroidManifest.xml" \
  --java "$WORK/gen" \
  --min-sdk-version 26 \
  --target-sdk-version 35 \
  --version-code 1 \
  --version-name "1.0.0" \
  "$WORK/res-compiled/res.zip"

echo "== [2/5] javac 编译 Android TV 核心源码..."
find "$SCRIPT_DIR/apk-src" "$WORK/gen" -name "*.java" > "$WORK/sources.txt"
"$JAVAC" -encoding UTF-8 --release 11 \
  -classpath "$AJAR" \
  -d "$WORK/classes" \
  "@$WORK/sources.txt"

echo "== [3/5] d8 生成 Dalvik/ART 字节码 classes.dex..."
find "$WORK/classes" -name "*.class" > "$WORK/classes.txt"
"$BT/d8" --release --min-api 26 --lib "$AJAR" \
  --output "$WORK/dex" \
  $(cat "$WORK/classes.txt")

echo "== [4/5] 封装并 4-byte zipalign 对齐 APK..."
cp "$WORK/base.apk" "$WORK/unsigned.apk"
cp "$WORK/dex/classes.dex" "$WORK/pkg/classes.dex"
(cd "$WORK/pkg" && zip -q -r "$WORK/unsigned.apk" classes.dex)
"$BT/zipalign" -f 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

echo "== [5/5] V1+V2+V3 数字签名生成正式 APK..."
KS="$WORK/debug.keystore"
"$KEYTOOL" -genkeypair -keystore "$KS" -storepass android -keypass android \
  -alias ls100tv -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=100LS TV, OU=Aaron, O=100LS, L=CN, ST=CN, C=CN" >/dev/null 2>&1

OUT_APK="$RELEASE_DIR/100LS-TV-v1.0.0.apk"
"$BT/apksigner" sign \
  --ks "$KS" \
  --ks-pass pass:android \
  --key-pass pass:android \
  --v4-signing-enabled false \
  --out "$OUT_APK" \
  "$WORK/aligned.apk"
rm -f "$OUT_APK.idsig"

"$BT/apksigner" verify --verbose "$OUT_APK" | head -n 6
ls -lh "$OUT_APK"
