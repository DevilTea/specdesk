#!/bin/sh
# 從 repo root 執行：sh docs/research/2026-12-15-s01-checking-capability-spike/run.sh
# 不需要安裝相依：直接載入 packages/bedrock/src 和 src/platform/semantic 的 TypeScript（Node 22.18 以上）。
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
run() { node --experimental-transform-types --disable-warning=ExperimentalWarning --import "$here/register.mjs" "$here/$1"; }
{
	echo "# counters.mjs"; run counters.mjs
	echo; echo "# product.mjs"; run product.mjs
	echo; echo "# quantifiers.mjs"; run quantifiers.mjs
} > "$here/output.txt"
