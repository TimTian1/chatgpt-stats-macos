#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
temp="$(mktemp -d "${TMPDIR:-/tmp}/chatgpt-stats-tests.XXXXXX")"
trap 'rm -rf "$temp"' EXIT
node --test Extension/tests/*.test.mjs
for binary in Extension/*.js; do node --check "$binary"; done
plutil -lint Native/Resources/Info.plist
swiftc -swift-version 5 -warnings-as-errors -target arm64-apple-macosx13.0 -typecheck Native/Sources/*.swift
swiftc -swift-version 5 Native/Sources/Models.swift Native/Sources/NativeHost.swift Native/Tests/HostTestMain.swift -o "$temp/TestNativeHost"
python3 Native/Tests/HostTests.py "$temp/TestNativeHost"
swiftc -swift-version 5 Native/Sources/Models.swift Native/Sources/Export.swift Native/Tests/ExportTests.swift -o "$temp/TestExport"
"$temp/TestExport"
swiftc -swift-version 5 Native/Sources/Models.swift Native/Sources/Dashboard.swift Native/Tests/ReportTests.swift -o "$temp/TestReport"
"$temp/TestReport"
STATS_TEST_NATIVE_HOST="$temp/TestNativeHost" node Extension/tests/browser-smoke.mjs
