#!/usr/bin/env bash
# Checks that the iPhone opens what a machine seals, and refuses anything else. Needs macOS.
set -euo pipefail
tests="$(cd "$(dirname "$0")" && pwd)"
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
xcrun swiftc -O "$tests/../ios/SealedAlertCrypto.swift" "$tests/../ios/SealedAlertHistory.swift" "$tests/../ios/SealedAlertKeys.swift" "$tests/ios/main.swift" -o "$build/opener"
node "$tests/interop.mts" "$build/opener"
