#!/bin/bash
# 编译并打包自包含 macOS 原生客户端：100LS Studio.app + .dmg / .zip
# 将 FFmpeg (libavformat/libavcodec/libavutil) 以 @rpath 打入 Contents/Frameworks，不依赖用户是否安装 IINA
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
RELEASE_DIR="$REPO_ROOT/releases"
UI_SRC="$REPO_ROOT/desktop/ui"

APP_NAME="100LS Studio"
EXEC_NAME="100LSStudio"
VERSION="1.0.0"

mkdir -p "$RELEASE_DIR" /tmp/100ls-swift-cache

APP_BUNDLE="$RELEASE_DIR/$APP_NAME.app"
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Frameworks" "$APP_BUNDLE/Contents/Resources/ui"

echo "== [1/5] 编译原生 arm64 macOS 宿主 (AppKit + WKWebView + AVFoundation + SQLite3)..."
swiftc -O \
  -target arm64-apple-macosx14.0 \
  -module-cache-path /tmp/100ls-swift-cache \
  -lsqlite3 \
  -framework AppKit \
  -framework AVFoundation \
  -framework CoreMedia \
  -framework WebKit \
  "$SCRIPT_DIR/LS100MacApp.swift" \
  -o "$APP_BUNDLE/Contents/MacOS/$EXEC_NAME"

echo "== [2/5] 编译自包含媒体助手 ls100-avhelper 并打入 arm64 FFmpeg 动态库..."
FF_SRC=""
if [ -d "/Applications/IINA.app/Contents/Frameworks" ]; then
  FF_SRC="/Applications/IINA.app/Contents/Frameworks"
fi

if [ -n "$FF_SRC" ]; then
  clang -O2 -target arm64-apple-macosx14.0 \
    "$SCRIPT_DIR/ls100_avhelper.c" \
    -Wl,-rpath,@executable_path/../Frameworks \
    "$FF_SRC/libavformat.61.dylib" \
    "$FF_SRC/libavcodec.61.dylib" \
    "$FF_SRC/libavutil.59.dylib" \
    -o "$APP_BUNDLE/Contents/MacOS/ls100-avhelper"

  python3 - "$FF_SRC" "$APP_BUNDLE/Contents/Frameworks" <<'PY'
import sys, os, subprocess, shutil
fw_src, fw_dst = sys.argv[1], sys.argv[2]
roots = ["libavformat.61.dylib", "libavcodec.61.dylib", "libavutil.59.dylib", "libswresample.5.dylib"]
seen, q = set(), list(roots)
while q:
    cur = q.pop(0)
    if cur in seen: continue
    seen.add(cur)
    p = os.path.join(fw_src, cur)
    if not os.path.exists(p): continue
    out = subprocess.check_output(["otool", "-L", p], text=True)
    for line in out.splitlines()[1:]:
        dep = line.strip().split(" ")[0]
        if dep.startswith("@rpath/"):
            name = dep[len("@rpath/"):]
            if name not in seen: q.append(name)

for name in sorted(seen):
    src = os.path.join(fw_src, name)
    dst = os.path.join(fw_dst, name)
    info = subprocess.check_output(["lipo", "-info", src], text=True)
    if "arm64" in info and "x86_64" in info:
        subprocess.check_call(["lipo", src, "-thin", "arm64", "-output", dst])
    else:
        shutil.copy2(src, dst)
    os.chmod(dst, 0o755)
print(f"Bundled {len(seen)} standalone arm64 FFmpeg libraries.")
PY
fi

echo "== [3/5] 封装前端静态引擎与生成应用图标..."
cp -R "$UI_SRC/"* "$APP_BUNDLE/Contents/Resources/ui/"

ICONSET="/tmp/100ls-AppIcon.iconset"
rm -rf "$ICONSET"
mkdir -p "$ICONSET"
swift -module-cache-path /tmp/100ls-swift-cache -e '
import AppKit
for sz in [16, 32, 64, 128, 256, 512, 1024] {
    let img = NSImage(size: NSSize(width: sz, height: sz))
    img.lockFocus()
    let rect = NSRect(x: 0, y: 0, width: sz, height: sz)
    let path = NSBezierPath(roundedRect: rect.insetBy(dx: CGFloat(sz)*0.06, dy: CGFloat(sz)*0.06), xRadius: CGFloat(sz)*0.2, yRadius: CGFloat(sz)*0.2)
    NSGradient(starting: NSColor(calibratedRed: 0.04, green: 0.08, blue: 0.16, alpha: 1),
               ending: NSColor(calibratedRed: 0.01, green: 0.52, blue: 0.78, alpha: 1))?.draw(in: path, angle: -45)
    let str = "100LS" as NSString
    let font = NSFont.systemFont(ofSize: CGFloat(sz)*0.24, weight: .heavy)
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.white]
    let tSize = str.size(withAttributes: attrs)
    str.draw(at: NSPoint(x: (CGFloat(sz)-tSize.width)/2, y: (CGFloat(sz)-tSize.height)/2), withAttributes: attrs)
    img.unlockFocus()
    if let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
        if sz <= 512 { try? png.write(to: URL(fileURLWithPath: "/tmp/100ls-AppIcon.iconset/icon_\(sz)x\(sz).png")) }
        if sz >= 32 { try? png.write(to: URL(fileURLWithPath: "/tmp/100ls-AppIcon.iconset/icon_\(sz/2)x\(sz/2)@2x.png")) }
    }
}
' && iconutil -c icns "$ICONSET" -o "$APP_BUNDLE/Contents/Resources/AppIcon.icns" 2>/dev/null || true

cat > "$APP_BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundleExecutable</key><string>$EXEC_NAME</string>
  <key>CFBundleIdentifier</key><string>com.aaron.ls100.macos</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>2</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLIST

echo "== [4/5] 签名所有动态库与主程序..."
find "$APP_BUNDLE/Contents/Frameworks" -name "*.dylib" -exec codesign --force --sign - {} \;
codesign --force --deep --sign - "$APP_BUNDLE"

echo "== [5/5] 生成 macOS 压缩包..."
ZIP_PATH="$RELEASE_DIR/100LS-Studio-macOS-arm64.zip"
rm -f "$ZIP_PATH"
(cd "$RELEASE_DIR" && ditto -c -k --sequesterRsrc --keepParent "$APP_NAME.app" "$ZIP_PATH")
ls -lh "$ZIP_PATH"
