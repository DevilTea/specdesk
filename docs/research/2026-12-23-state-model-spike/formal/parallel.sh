# 三個 worker 分著跑：parallel.sh <輸出資料夾> <種子檔，清單在最後一行>。每個 worker 最多跑 FOR_MS 毫秒（預設 55 秒），沒跑完的再執行一次會接著跑。
# 結束碼 0 是三個都跑完了；3 是時間到；其他是有 worker 壞掉。
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
export FOR_MS=${FOR_MS:-55000}
for i in 0 1 2; do sh "$here/run.sh" segment.mjs "$1/$i.jsonl" "@$2" $i 3 > "$1/$i.log" 2>&1 & done
wait
cat "$1"/?.log
[ "$(grep -c '^跑完$' "$1"/0.log "$1"/1.log "$1"/2.log | grep -c ':1$')" = 3 ] && exit 0
[ "$(grep -lE '^(跑完|時間到)' "$1"/0.log "$1"/1.log "$1"/2.log | wc -l | tr -d ' ')" = 3 ] && exit 3
exit 1
