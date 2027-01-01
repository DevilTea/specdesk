# 三個 worker 分著跑：parallel.sh <輸出資料夾> <組:從:到,…>。每個 worker 最多跑 FOR_MS 毫秒（預設 55 秒），沒跑完的再執行一次會接著跑。
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
export FOR_MS=${FOR_MS:-55000}
i=0
for part in $(node "$here/split.mjs" "$2" 3); do
	sh "$here/run.sh" segment.mjs "$1/$i.jsonl" "$part" &
	i=$((i + 1))
done
wait
