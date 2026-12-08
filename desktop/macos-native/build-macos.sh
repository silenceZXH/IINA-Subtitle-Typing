#!/bin/bash
# 编译并打包 macOS 原生独立客户端：100LS Studio.app + .dmg / .zip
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
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources/ui"

echo "== [1/4] 编译原生 arm64 macOS 执行文件 (AppKit + WKWebView + SQLite3)..."
swiftc -O \
  -target arm64-apple-macosx14.0 \
  -module-cache-path /tmp/100ls-swift-cache \
  -lsqlite3 \
  -framework AppKit \
  -framework WebKit \
  "$SCRIPT_DIR/LS100MacApp.swift" \
  -o "$APP_BUNDLE/Contents/MacOS/$EXEC_NAME"

echo "== [2/4] 封装前端静态引擎与生成高清应用图标..."
cp -R "$UI_SRC/"* "$APP_BUNDLE/Contents/Resources/ui/"

# 生成 512x512 应用图标并转为 AppIcon.icns（纯本地 CoreGraphics 脚本生成）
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
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
PLIST

echo "== [3/4] Ad-hoc 代码签名..."
codesign --force --deep --sign - "$APP_BUNDLE"

echo "== [4/4] 打包分发压缩包与 DMG 镜像..."
DMG_PATH="$RELEASE_DIR/100LS-Studio-macOS-arm64.dmg"
ZIP_PATH="$RELEASE_DIR/100LS-Studio-macOS-arm64.zip"
rm -f "$DMG_PATH" "$ZIP_PATH"

(cd "$RELEASE_DIR" && ditto -c -k --sequesterRsrc --keepParent "$APP_NAME.app" "$ZIP_PATH")
hdiutil create -volname "100LS Studio" -srcfolder "$APP_BUNDLE" -ov -format UDZO "$DMG_PATH" >/dev/null 2>&1 || true

ls -lh "$RELEASE_DIR"
