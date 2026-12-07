# Tiny State Machine：R0.5 可擴充的驗證

接受的設計使用單一的編譯器、純 macrostep 求值器和真正 Definition 的 registry。見 [roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99)、[R0 試作](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7300104849)和[整合候選版本的證據](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7301191626)。

## 契約和表示方式

小的圖或耦合的圖，已驗證的可達索引是明確的。各自驗證過的子層根數量相乘，是保守的上界，不是獨立性的證明。對有多個公開事件的模型，上界超過 256 時會觸發相依分析；分割之後，要求至少兩個有公開事件的群組，而且作用中成員的上界超過 256。沒有公開事件的群組不會移動。這個私有的門檻是啟發式的，依據之前量到的 625 狀態交叉點。不提供選擇策略的選項。每個公開事件把所有目的地耦合在一起，每條路由把它的來源和所有目的地耦合在一起。巢狀成員對父層來說是不透明的。有完成閘門的 composition 和只有單一連通元件的 composition 用明確的 BFS。

在沒有閘門的分割裡，一個根事件和它完整的內部路由閉包只碰到一個群組。其他座標不能影響可用性或求值。把一條可達的根路徑投影到每個互斥的公開字母表上，會得到可達的本地路徑；反過來說，把本地可達狀態的 witness 串接起來，就能到達這些狀態的任何組合。這證明的是受限的笛卡兒積表示方式，不是任意的組合式驗證。

驗證器用原本完整的模型對本地代表求值，不作用的座標停在初始值。同一份共用的 work 帳本涵蓋宣告、分割、求值的邊、發現、診斷輸出和索引建構。原本的 macrostep 語意、signal 次數、必要和選用投遞、失敗 frame 和路由索引都不變。最短的根錯誤不可能需要其他群組的獨立事件。先選最短的本地 witness，再依 UTF-16 字典序；不完整的搜尋不能產生合法的 Definition。

根的 BFS 順序是每個最短 witness 的長度和字典序。把獨立的本地最短 witness 交錯合併時，最小的合併方式在每一步都取最小的可用事件。它的最後一個事件屬於包含那個 witness 裡最大事件的群組，所以前驅樹依 BFS 順序對每個乘積組合剛好列舉一次。lazy 的走訪仍然可能有很大的 frontier。每個實際的全域 dead end 都會依原本的順序立即發出 dead end warning；多出來的實際快照消耗同一份預算。不會悄悄壓縮 warning。

`materializedSnapshots` 取代還沒發布的 `reachableSnapshots` 欄位。它計算所有宣告保留的索引項目，加上額外立即建立的診斷快照，部分驗證時也算。`exploredTransitions` 計算求值過的可用 macrostep。數字上限沒有改，它們限制的是實際的驗證量，不是邏輯上的數量。`getReachableStateCount(definition): bigint` 不需要列舉就回傳精確的根數量；在 JSON 邊界序列化成十進位字串。

## 先前的證據

整合的研究候選版本驗證了 16 個成員、每個五狀態的獨立乘積（152,587,890,625 個根狀態），用了 85 個索引項目、4.80 ms，並在 450 個產生的差分和 oracle 案例裡保留原本的語意。原始樣本和完整的候選 patch 見 issue 的報告。這些量測早於自動選擇表示方式和公開 API 的切換；它們不代表最終 build 的表現。

分解的表示方式在完整列舉和重複的成員資格查詢上仍然比較貴。明確的 BFS 對小模型和耦合的行為仍然有用。跨編輯的快取、更一般的化簡、實際的 SpecDesk 產品整合和 R1 以後的項目都不在這次修改裡。沒有新增 runtime 相依套件。

## 重現

建置隔離的比較進入點（不在發布的套件裡）。它在同一個編譯器和引擎上，測公開的自動策略和私有的明確基準。使用 repo 釘住的相依套件，量時間時避免同時跑其他驗證工作。

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
out=$(mktemp -d)
pnpm --filter @deviltea/tiny-state-machine exec tsdown ../../../research/fsm-specdesk/integrated-entry.ts --no-config --no-dts --out-dir "$out" --logLevel error
for f in independent-2 independent-3 independent-4 independent-5 independent-6 independent-7 mixed fsm synchronized-16 nested-20 fanout-64 multiplicity-64 invalid-early; do
  for mode in baseline candidate; do
    node --expose-gc research/fsm-specdesk/integrated-benchmark.mjs "$out/integrated-entry.mjs" "$mode" "$f"
  done
done
for f in independent-10 independent-16; do
  node --expose-gc research/fsm-specdesk/integrated-benchmark.mjs "$out/integrated-entry.mjs" candidate "$f"
done
rm -r "$out"
```

benchmark 回報驗證的 work 和實際的項目數、精確的邏輯根數量、保留的 heap 和最高 RSS、有界的前綴列舉、查找、純轉移、派送和有界的完整列舉。它不嘗試列舉數十億個快照。量測使用獨立的 process、暖機和五次樣本；時間只是描述，不是效能保證。
