# Tiny State Machine：R5 到 R7 合併的未來狀態驗證和可組合的 observable

接受的契約：[roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99)，依據[合併的研究和獨立的 oracle](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7311230924)。基準 938a1aa45323f71a014e55c03acf665ed8f9457a（merge 後的 R3）。macrostep 排程、狀態表示、runtime 的 observer 和生命週期、Vue binding、外部整合、版本和相依套件都沒有改變。

## 語意和設計

- Recoverability：從每個符合條件、可達的已提交來源出發，都存在一條走到目標的有限合法路徑；可以選擇性地限制在非負安全整數個 macrostep 之內。Response：從每個符合條件的來源出發，每一條極大的後續都必須在必填的上界內走到目標；還沒到目標就結束算失敗，自我轉移和獨立事件也會消耗上界。目標一開始就成立時成本是零。沒有公平性、牆上時間，也不假設外部呼叫端會送出可用的事件。沒有巢狀的時序 DSL。
- 兩者都用原本已驗證的圖和求值器，建立暫時的反向鄰接表。存在性的多來源 BFS 算出最小排名；全稱的排名傳遞只在一個非目標來源所有往外的邊都到達已經排名的狀態之後，才給它排名（最大排名加一）。沒有排名的 sink 或循環無法保證走到目標。共用的上限包括探索和反例的重建。失敗時回報最短的 UTF-16 觸發前綴，以及精確的 minimumSteps（沒有路徑時是 null），或決定性的合法違規後續、結束點和原因；不保證串接起來的 trace 最短。pass 時的 maximumSteps 是最大的最小距離或最差距離，空真時是 null。
- 在沒有閘門的精確乘積上，存在性分析只需要完整的相關相依閉包。response 另外要算進被省略的獨立群組最長可能的延遲（有可達的循環時，內部當成無限）。每個可達、被省略的座標，延遲都不會超過初始座標的最長路徑。獨立群組可以先達到它們的延遲，再讓相關的圖前進。所以對非目標的觸發點，相關的全稱排名加上被省略群組的最長延遲，就是最差情況的回應上界；目標已經成立時是零。最短的違規觸發點可以讓被省略的群組維持初始值。用原本的求值器重建並重播完整的代表後續，額外的 macrostep 要計費。有 final 閘門或耦合的模型改用完整的圖分析。涵蓋整個根的 dead end 相依關係不會把其他群組投影掉。
- 選用的 `observables` 布林 predicate 表和 `observable` atom。宣告只能引用直接子層的 export；assertion 還可以引用自己的 export。所有詞法宣告（包括沒用到的）都會驗證結構和引用；沒有 callback、邊的 predicate 或本地引用循環。初始值在 define 的驗證預算內求值並保留，讓計畫的初始觀察不需要分析 work。這增加有界的驗證工作，但轉移時不必強制求值。每次查詢的 memo 用宣告的身分和選到的快照、名稱當 key。沒有全域快取。公開的 getObservables 使用真正的可達快照正規化、definition 的上限和 ObservableBudgetError；有型別的 ObservablesOf 保留選用和放寬的 key，ObservableOf 提供字面的名稱。各項分析用各自共用的帳本對 export 求值，求不出來時回報 incomplete。
- 計畫 formatVersion 2 要求初始和每個產生的步驟都有根 observable 表，包括空表；舊的素材需要從釘住的輸入重新產生。覆蓋仍然指完整的快照和邊的身分，以及計畫中的觀察，不是外部證據。影響分析比較 v2 的預期觀察，仍然要求先前的計畫是真正的計畫。
- 完整的 diff 比較快照和 observable 表，加上既有的觀察。精確的分割聯集另外合併每個 observable 在兩個版本裡的相關群組；涵蓋整個根的相依關係用完整搜尋。否則需要兩個座標各自移動才出現的差異可能會被漏掉。observable 投影要求根 ID 和 kind 相同、配對的 export key 非空；它不比較原始快照是否相等，但在診斷證據裡保留快照，並比較可用性、final 和 dead end，以及有順序的 signal。完整成對狀態 BFS 的 key 包含兩邊底層的快照；沒有不安全的隱藏狀態投影捷徑。宣告的 observable 名稱差異和觀察到的相等分開回報。不會自動略過測試或重用證據。
- 以前只當 metadata 的 observables key 現在有語意了；請遷移不相關的 metadata。沒有版本升級或 release。見 Core 的 README。

## 驗證

Core 318/318（新增 14 個 R5 到 R7 的測試），workspace 449/449、32 個檔案。既有的圖、schema、runtime 測試仍然通過。新的獨立前向搜尋和窮舉的有界路徑 oracle：240 個產生的表格 × 3 個性質（720 次檢查）；獨立的完整乘積有界路徑 oracle：200 個產生的 composition，驗證最短觸發點、applicability 和排名，以及實際反例的重播。針對性的覆蓋：必要的路由閉包和 final 閘門、有限和循環的被省略延遲、零和很大的上界、空真、共用預算和凍結的 JSON 結果、巢狀重用的 observable、保留和空的名稱、沒用到但無效的引用、schema 一致性、memoization、真正快照的驗證、觀察的深度失敗、計畫 v2、隱藏狀態的組合、跨版本的多群組相依，以及 assertion 結果的改變。

`pnpm check && pnpm docs:build` 以 0 結束。Workspace V8 statements 96.98%、branches 94.52%、functions 99.13%、lines 96.88%；Core statements 98.70%、branches 97.35%、functions 100%、lines 98.66%。predicate 模組 statements 98.79%、branches 98.30%。完整檢查之後，只針對選用和範圍很廣的 key 調整了 TypeScript 的 observable 表 helper，並加上打包後的正向和反向使用端型別；限定範圍的 typecheck、兩個套件的 build 和打包後的 FSM 系列測試都再次通過。Publint 有既有的 sideEffects 建議，沒有錯誤。完整的 mutation 和確切 head 的 CI 仍然是 PR 必須通過的門檻；全域門檻 90% 和 CI 逾時 40 分鐘都沒有改。沒有 mutation 排除項目。

## 正式環境的 benchmark

實際編譯後的 Core，AMD Ryzen 5 3600 VM、Node 24.20.0；十六個獨立的五狀態循環（152,587,890,625 個邏輯根快照）。目標 m0=s4；所有來源都能在四步內恢復，但全稱的四步內回應因為其他事件而失敗。先暖機，再取五次呼叫的中位數，不含 define。本機同時在跑 incremental mutation，時間只是描述（不是在受控、隔離的環境下量到的加速）。

| 查詢 | 狀態 | 探索的快照 | 求值的邊 | Work | 中位數 ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 4 步內的 Recoverability | pass，最大 4 | 5 | 5 | 1187 | 0.465 |
| 4 步內的 Response | fail，m1 重複 4 次 | 80 | 84 | 17176 | 3.296 |
| 含 observable 的完整行為 | same | 80 | 80 | 38640 | 6.751 |
| 分群壓縮的計畫 v2 | complete | 80 | 80 | 27617 | — |

Response 多出來的四條邊是完整快照的 witness 重播。計畫 v2 保留 16 個案例、65 個不重複的代表快照和 80 條邊（96 個候選）；沒有實際的執行證據。16 層巢狀、重複子層的觀察回傳 ok=true，每次查詢的中位數 0.0318 ms（5 批，每批 100 次）。研究試作顯示 memoization 讓計費的 predicate work 從 262142 降到 50；正式的測試另外確認 memo 化的查詢放得進 100 的 work 預算。Core ESM 112.93 kB / gzip 26.18 kB，R3 是 101.81 / 23.93。不保證任意耦合的圖或很大的 witness 上界；incomplete 會明確標示。

重現：
```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/future-observable-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

剩下的限制：一般的時序邏輯和無界的 liveness、公平性、有時間的模型、外部應用程式是否符合規格、跨版本的快取和 SpecDesk 整合都不在這次迭代的範圍。observable 投影可能需要探索完整的可達成對圖。實際的外部 runner 必須比較真正觀察到的值，不能把產生的值當成實際證據。沒有 npm release。
