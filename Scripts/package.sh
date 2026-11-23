#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
bundle="$root/build/ChatGPT Stats.app"
out="${1:-$root/dist}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
codesign --verify --deep --strict "$bundle"
stage="$(mktemp -d "$root/build/package.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/dmg"
ditto "$bundle" "$stage/dmg/ChatGPT Stats.app"
ln -s /Applications "$stage/dmg/Applications"
cp "$root/Native/Resources/Install.zh-Hans.txt" "$stage/dmg/安装说明.txt"
hdiutil create -quiet -volname "ChatGPT Stats" -fs HFS+ -srcfolder "$stage/dmg" -format UDZO "$stage/ChatGPT-Stats-macOS.dmg"
hdiutil verify -quiet "$stage/ChatGPT-Stats-macOS.dmg"
mv -f "$stage/ChatGPT-Stats-macOS.dmg" "$out/ChatGPT-Stats-macOS.dmg"
(
  cd "$out"
  shasum -a 256 ChatGPT-Stats-macOS.dmg > ChatGPT-Stats-macOS.sha256
)
