# M2：結構檢視

狀態：2026-12-06（Asia/Taipei）接受；實作已驗證。

同步的 `inspectDefinition(input: unknown)` 驗證 JSON 結構、圖的拓樸、詞法解析、call 參數的 key、運算式和 predicate 的值域相容性，以及 result 的結構。它回傳下面其中一種：

- `structurally-valid`：診斷、三種靜態的圖投影，以及還沒解決的收窄義務；不代表語意上合法。
- `invalid`：結構診斷；認得 schema 結構時，也提供投影和義務。缺少的引用會給診斷，不會捏造圖的頂點。
- `incomplete`：碰到檢視的資源上限；不宣稱合法與否。

所有宣告的 definition、節點、binding 和 assertion 都會檢查，即使執行時用不到。控制流的邊依來源路徑區分。相依邊從使用的一方指向被依賴的一方；definition 的 call 在宣告的位置做詞法解析。限制條件可以呼叫純的決策，或依賴本地輸入的本地 binding；result 引用只能出現在 assertion 運算式和 guard 裡，包括巢狀的投影。純量 predicate 的詞彙不支援 record 相等。

收窄義務表示比較寬的數值或 enum 值域，光看型別結構沒辦法接受。不相交的 enum 值仍然算同種類相容，不會自動變成結構錯誤；下游的驗證會檢查跟路徑相關的成員資格。record 的收窄義務會指出運算式和欄位。參數和回傳值都會檢查。M2 時還沒有 solver，也沒有公開的已驗證 runtime handle；M3 加上內部的執行，M4 建立強制驗證。

內部解析使用自己擁有的凍結 JSON 快照、每個宣告各自的範圍，以及每個運算式解析好的 call 目標和型別。binding 依相依順序推導；三種循環檢查都是迭代式的 DFS。結構檢視使用接受的凍結 JSON Schema，搭配只支援它用到的關鍵字的直譯器；Ajv 只當開發用的 oracle。快照和結構檢視都有 depth 和 work 的上限；用完上限不代表不合法。傳入資料裡的非 JSON 值、getter、稀疏陣列和循環都會被拒絕。執行任意惡意的 Proxy trap 不在支援的安全邊界內。

M3 使用內部解析好的結構。M4 證明輸入、call、輸出，以及整數性和成員資格的義務。公開的執行需要強制的語意驗證。
