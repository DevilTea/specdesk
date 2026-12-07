# M3：內部求值和 trace

狀態：2026-12-06（Asia/Taipei）接受；實作已驗證。公開的執行在 M4 確立語意合法性之後才啟用。

## Runtime 值

純量使用接受的封閉帶標籤字面值。runtime 輸入是由純量字面值組成的封閉具名 record。record 輸出表示成 `{type:'record',fields:{...}}`，欄位都是純量字面值。runtime 輸出本身不是序列化的運算式；證據和檢視請用輸出值的欄位。

數值的成員資格是數學上的：integer 字面值屬於 number；精確十進位值是整數的 number 字面值屬於 integer。保留傳入的字面值標籤和確切的十進位寫法，包括負零和結尾的零。這個成員資格檢查不是隱含的轉型，也不是 JS 的強制轉換。輸入物件必須剛好有宣告的必要 key。enum 的成員資格和輸出 record 的欄位會對照目標值域檢查。

## 執行

內部的求值器只吃經過結構檢查、已解析的快照。它使用明確的工作堆疊、在宣告位置解析好的 call 目標，以及每次呼叫各自的 lazy binding 快取。輸入檢查和有順序的限制條件在節點執行之前進行；限制條件用到的快取值，在同一次呼叫裡重用。call 的參數在進入被呼叫者之前求值。用到的 call 會檢查它的輸入限制條件和回傳值域。所有 branch 的 case 和 predicate 都會短路；合法的業務拒絕仍然是成功的輸出。

一般的求值不執行 assertion。契約錯誤回傳診斷（包括來源路徑、呼叫路徑和階段）；不變量錯誤會丟出例外，而不是偽裝成正當的業務輸出。輸入檢視碰到資源上限，和輸入違反契約是可以分辨的。自己擁有的快照拒絕非 JSON 值和 accessor；執行任意惡意的 Proxy trap 不在安全邊界內。

求值是決定性、同步的。無環的結構保證理論上執行有限，但不是對指數展開的 call 的實際上限。明確的堆疊避免組合和 binding 遞迴造成的 overflow，但 M3 沒有設定求值的 work 上限。

## Trace

兩個內部進入點使用同一個求值器。trace 結果包含 `result`、有順序的 `events` 陣列和 `status: 'complete' | 'incomplete'`。事件種類有：

- `invocation-start`、`invocation-end`（成功）
- `input-checked`（成功，只在檢查完成或確認輸入違規時）
- `node-entered`
- `predicate-evaluated`（運算子和布林值）
- `branch-selected`（選到的邊的路徑和目標）
- `binding-evaluated`、`binding-reused`（引用路徑、binding 宣告路徑、值）
- `result-produced`（檢查過契約的值）

每個事件都有來源 `path` 和 `invocationPath`（從根開始的 call 位置來源路徑序列）。契約失敗時，會為作用中的 frame 發出呼叫結束事件。沒有時間戳記，也沒有略過的 predicate 或沒有求值的 binding 事件。父層 predicate 求值期間巢狀 call 失敗時，不會為父層捏造布林結果。

預設的內部事件上限是 10,000。比較低的上限（包括零）會保留確切的事件前綴，明確標示截斷，而且絕對不改變結果。一般的求值不收集 trace。這個上限是 trace 的儲存上限，不是執行的預算。

M4 在 export evaluate 和 trace 之前，先建立強制驗證和受信任的 runtime handle，並拿符號語意和這個求值器獨立比較。M5 加上 assertion witness 的重播和分析。
