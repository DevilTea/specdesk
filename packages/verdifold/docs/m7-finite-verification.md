# M7：有界的有限值域驗證

**狀態：** 已實作；使用端和差分測試通過。完整的 workspace 和 mutation 驗證另外追蹤。

## 證明策略

公開的同步 API 維持 R0 的意義和 wire format。先嘗試原本的符號證明；只有明確的「碰到資源上限」結果才可能觸發有限證明。重播結果不符時必須維持 unverified 或 unknown，不能被另一個後端蓋過。這種保守的分派是刻意的；依成本選擇的政策之後可以做 benchmark 再評估。

只有所有根輸入的值域都是 Boolean 或 enum，而且笛卡兒積最多 10,000 組指派時，才適用有限證明。它 lazy 地走過整個乘積，包括空乘積（一組指派）。數值輸入不會被列舉或抽樣。子層的數值、收窄和 predicate 仍然用 R0 的語意精確求值。

一份共用的內部預算（20,000,000 個 work 單位）限制有限求值，包括 generator 的執行、predicate 的工作、字面值的長度和值域成員資格的工作。它不是牆上時間的保證。有限分析在同一份報告的所有目標之間共用它的備援預算。trace 收集仍然限制在每次重播 100,000 個事件。用完預算絕對不會從前綴得出「不存在」或等價的證明。

強制驗證把每個原始輸入歸類成：合法接受、在根被明確拒絕、契約沒有定義，或主體不完整。根的限制條件拒絕不是子層的限制條件錯誤。所有義務都滿足之後，才給加了 brand 的不可變 handle。即使其他工作不完整，具體的違規仍然可以讓 definition 變成不合法；合法值域為空則需要窮舉證明不存在。一般的 assertion 仍然不屬於強制驗證。

有限分析使用實際的 trace、assertion 重播和反事實重播，以保留呼叫的身分、短路和 lazy binding。reachability 要求觀察到事件。shadowing 要求實際上沒有被選到，而且在造訪的節點上存在為 true 的反事實。assertion 錯誤優先於量詞的 witness；適用性和空真維持 R0 的契約。被截斷、沒有找到目標事件的 trace，不能證明不存在。

## 證據

釘住版本的 SpecDesk fixture（main 66cb012d）放在 fixtures/specdesk。R0 先前的失敗記錄在 specdesk-readiness.md。測試使用公開 API，不是沒有檢查的求值器。獨立、簡單的表格比對會列舉每一種輸入組合，驗證每個比對向量，並確認每個回報的 witness。這些探測可以重用，但不是 SpecDesk 專用的 runtime API。

| Fixture | R0 createDefinition | M7 createDefinition | 檢查的原始輸入 | M7 缺口、成對衝突、成對重疊查詢 |
| --- | --- | --- | ---: | --- |
| Git failure | unverified | valid | 22 | complete |
| Project state operations | unverified | valid | 204 | complete |

成對存在的查詢不能取代 SpecDesk 精確的分組重疊或 hit policy 報告。全部 226 個比對向量和全部六個 assertion 結果都和獨立的 oracle 一致。對建置好的套件依序探測一次的觀察：建立 167/432 ms、求值 5/153 ms、分析 434/1406 ms（git failure / project operations）。這些不是延遲的保證；調整分派之前，先在相當的工作量下執行。

另外的性質測試在產生的合法 branch 順序、限制條件、量詞和 shadowing 下，拿有限後端和原本的符號判定比較。單元測試涵蓋資源用完、信任邊界、數值不適用、反例、unknown 和不符的區別、assertion 錯誤和空乘積。沒有新增公開 API 或 runtime 相依套件。

## 剩下的工作

- 使用端規模的壓力測試和打包後的驗證；完整的 mutation 品質門檻。
- 行為比較，接著是攤平和保守的最佳化。
- 撰寫使用端整合和交接的文件。沒有授權不要發布有功能的版本。
