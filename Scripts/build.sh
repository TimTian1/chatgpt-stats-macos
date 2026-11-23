#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
build="$root/build"
bundle="$build/ChatGPT Stats.app"
contents="$bundle/Contents"
resources="$contents/Resources"
mkdir -p "$contents/MacOS" "$resources/Extension"
cp Native/Resources/Info.plist "$contents/Info.plist"
cp Extension/{manifest.json,background.js,history.js,native-bridge.js,db.js,stats.js,sync.js,dashboard.html,dashboard.css,dashboard.js,LICENSE} \
   "$resources/Extension/"
cp LICENSE "$resources/LICENSE"

iconset="$(mktemp -d "$build/icon.XXXXXX")"
trap 'rm -rf "$iconset"' EXIT
mkdir "$iconset/AppIcon.iconset"
swift Scripts/app-icon.swift "$iconset/master.png"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$iconset/master.png" --out "$iconset/AppIcon.iconset/icon_${size}x${size}.png" >/dev/null
  scale=$((size*2))
  sips -z "$scale" "$scale" "$iconset/master.png" --out "$iconset/AppIcon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset/AppIcon.iconset" -o "$resources/AppIcon.icns"

architectures=(arm64 x86_64)
binaries=()
for arch in "${architectures[@]}"; do
  binary="$build/ChatGPTStats-$arch"
  swiftc -O -warnings-as-errors -swift-version 5 -runtime-compatibility-version none -target "$arch-apple-macosx13.0" \
    Native/Sources/*.swift -o "$binary"
  binaries+=("$binary")
done
lipo -create "${binaries[@]}" -output "$contents/MacOS/ChatGPTStats"
codesign --force --sign "${STATS_SIGN_IDENTITY:--}" --timestamp=none "$bundle"
codesign --verify --deep --strict "$bundle"
lipo -archs "$contents/MacOS/ChatGPTStats"
printf '%s\n' "$bundle"
