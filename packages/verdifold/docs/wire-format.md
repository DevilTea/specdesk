# R0 wire format（已接受）

R0 的語意已經接受；這份文件記錄接受的具體 JSON 寫法。schema 只處理結構，不處理圖的引用、範圍、契約或語意上的合法性。

- 封閉的帶標籤字面值：boolean、integer、number 和 enum 用 `{type,value}`。數值是字串；integer 接受帶正負號的十進位數字，number 另外接受非空的小數部分。除了零本身之外不能有前導零，不能有指數、加號、空白或結尾的小數點。負零和十進位結尾的零依數學上的值比較。序列化保留原本的寫法。
- 值域：`{type:'boolean'|'integer'|'number'}`、`{type:'enum',values:[...]}`，record 輸出 `{type:'record',fields:{...}}`。enum 的值是字串，構成不重複、非空的集合；record 欄位和輸入名稱是非空字串。
- 引用：`{input:name}`、`{binding:name}`、`{op:'call',decision:name,args:{...}}`；建構和投影：`{record:{...}}` 和 `{field:name,of:expression}`；`{result:true}` 只在 assertion 範圍裡有意義。脈絡上的限制由 M2 強制執行。
- Predicate：`{op,args}`。比較接受兩個運算式；`in` 接受一個主體和候選陣列；邏輯運算子接受 predicate；not 剛好接受一個。空的 all/any 採用布林單位元的語意，空集合的成員資格是 false。依序求值，all/any/in 會短路。有順序的 predicate 只用於數值；相等要求種類相容。
- 節點：`{kind:'branch',cases:[{condition,then}],fallback}` 和 `{kind:'result',value}`，用名稱引用節點。First Match 順序。
- definition、binding、節點和 assertion 都是具名的表；限制條件是有順序的 predicate 陣列。必填欄位：inputs、output、entry、nodes。其他欄位可以省略，表示空的集合。沒有使用者自訂的運算，也沒有巢狀的 record 輸出值域。
- M1 的 schema 可能接受語意上不合法的運算式（例如在節點裡引用 result、不相容的比較或沒有宣告的識別名稱）。M2 拒絕結構錯誤，M4 證明語意義務。公開的求值需要 createDefinition 產生的已驗證 definition。

代表性的範例：`fixtures/order-discount.ts`（經過 typecheck，也經過 schema 驗證）。2026-12-06（Asia/Taipei）接受。
