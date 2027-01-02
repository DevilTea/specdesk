# 分著跑：parallel.sh <輸出資料夾> <種子檔，清單在最後一行>。WORKERS 是幾個 worker（預設 3；接著跑時不能換，清單是照它分的）。
# 每個 worker 最多跑 FOR_MS 毫秒（預設 55 秒），沒跑完的再執行一次會接著跑。結束碼 0 是都跑完了；3 是時間到；1 是有 worker 壞掉。
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
export FOR_MS=${FOR_MS:-55000}
n=${WORKERS:-3}
i=0
while [ $i -lt $n ]; do rm -f "$1/$i.log"; sh "$here/run.sh" segment.mjs "$1/$i.jsonl" "@$2" $i $n > "$1/$i.log" 2>&1 & i=$((i + 1)); done
wait
cat "$1"/?.log
[ "$(cat "$1"/?.log | grep -c '^跑完$')" = $n ] && exit 0
[ "$(cat "$1"/?.log | grep -cE '^(跑完|時間到)')" = $n ] && exit 3
exit 1
