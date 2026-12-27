#!/bin/sh
# 用法（從 repo root）：sh docs/research/2026-12-23-state-model-spike/run.sh <這個資料夾裡的檔> [參數...]
set -eu
here="$(cd "$(dirname "$0")" && pwd)"; file="$1"; shift
exec node --max-old-space-size=2800 --experimental-transform-types --disable-warning=ExperimentalWarning --import "$here/register.mjs" "$here/$file" "$@"
