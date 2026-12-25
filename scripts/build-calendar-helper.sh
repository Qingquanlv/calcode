#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

mkdir -p "$ROOT_DIR/resources"

swiftc -O -target arm64-apple-macosx14.0 \
  -framework AppKit \
  -framework EventKit \
  -framework Foundation \
  "$ROOT_DIR/native/calendar-helper/main.swift" \
  -o "$ROOT_DIR/resources/calendar-helper"

chmod +x "$ROOT_DIR/resources/calendar-helper"

swiftc -O -target arm64-apple-macosx14.0 \
  -framework AVFoundation \
  -framework Foundation \
  -framework Speech \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$ROOT_DIR/native/speech-helper/Info.plist" \
  "$ROOT_DIR/native/speech-helper/main.swift" \
  -o "$ROOT_DIR/resources/speech-helper"

chmod +x "$ROOT_DIR/resources/speech-helper"
