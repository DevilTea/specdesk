# bedrock/lifecycle（原 @deviltea/merifold）貢獻指南

## 範圍和結構

只提供 ESM、沒有相依套件的 Core 實作有限狀態機和遞迴的 composition。原始碼和放在旁邊的測試都放在 `packages/bedrock/src/lifecycle/`（下面的路徑相對 `packages/bedrock`）：

- `src/lifecycle/index.ts` 是 `bedrock/lifecycle` 的進入點，也就是有型別的公開門面；`config.ts` 定義和 JSON 相容的原始 LifecycleConfig 結構。
- `model-compiler.ts` 擷取快照並編譯詞法範圍的宣告；`model-definition.ts` 執行完整的行為驗證，管理真正 LifecycleDefinition 的身分和可達索引，並提供診斷和統計。
- `model-factorization.ts` 放私有的精確相依分割，以及明確或分解的可達索引。要維持完整的驗證、共用的預算、有順序的 lazy 查詢和保守的 BFS 退路；不要加入第二個排程器。
- `model-assertion-config.ts` 驗證宣告式 assertion 的結構和詞法引用；`model-assertions.ts` 用獨立的分析帳本，在真正、已驗證的宣告上檢查具名的義務。未來狀態的義務使用反向排名和精確的獨立群組延遲；要維持強的有限終止語意和有界的 witness 重播。絕對不要把 assertion 當成 runtime 的 guard 強制執行，也不要略過真正 definition 的檢查。
- `model-predicates.ts` 共用快照和邊的求值、具名的布林 observable、同一次查詢內的 memoization 和相依分析。observable 宣告只引用直接子層的 export，查詢不進入 runtime 的排程。
- `model-test-plan.ts` 用已驗證的圖和求值器，產生有界的根全域計畫，或獨立群組加上選定 pair 的計畫。絕對不要把計畫的代表覆蓋和實際的執行證據混為一談；外部的 runner 和 binding 留在 Core 之外。
- `model-analysis.ts` 在已驗證的可達索引上做根可達圖的分析（可用事件表、有沒有改變狀態的轉換、只用一組事件時走不到 final 的快照、member 投影），共用 `EngineBudget` 和 `LifecycleAnalysisLimits`；可達圖依 definition 和上限快取，只重新求值已驗證的邊，不另外排程探索。`model-fold.ts` 在同一份可達圖上折疊，`model-replay.ts` 帶預算重放事件序列。用完上限回報 incomplete，不附部分結果；這些 API 只用通用的說法（member、狀態、事件集合、merge 表、事件序列），不放呼叫端的分類或診斷。
- `model-diff.ts` 在有限的 work 內比較對齊的根觀察、詞法 assertion 的結果，以及真正的先前計畫的預期。要維持兩邊相依分割的聯集、最短的 witness，以及明確的 incomplete 和 unaligned 狀態。絕對不要宣稱實作等價，也不要重用外部的執行證據。
- `model-budget.ts` 提供共用的 work 和 depth 上限；`model-diagnostics.ts` 定義穩定的診斷代碼。
- `model-engine.ts` 是唯一的純 macrostep 求值器。`model-graph.ts` 提供已驗證圖的查詢，`model-runtime.ts` 管理執行、observer 和生命週期，`model-types.ts` 推導給使用端的型別。編譯後的模型和 registry 是私有的。
- `schemas/lifecycle.json`（`bedrock/lifecycle/schema.json`）是唯一發布的遞迴結構 schema；要讓 Ajv 和 fast-check 的測試和編譯器保持一致。引用和行為由 `defineLifecycle` 檢查，不是 JSON Schema。
- `tsdown.config.ts` 把 `src/lifecycle/index.ts` 和 `src/lifecycle/vue/index.ts` 一起建置成 `dist/lifecycle/` 裡的 ESM 和型別宣告；絕對不要手改產生的檔案。

公開名稱照 D311 加了模組前綴（例如 `defineLifecycle`、`ValidLifecycleDefinition`、`createLifecycleRuntime`、`useLifecycleRuntime`，對照表見 `docs/packages/bedrock-inventory.md` 第 6 節）；diagnostic code 和所有字串值不變。和其他模組共用的型別（`DeepReadonly`、`DiagnosticBase`）在 `src/core/`。

`defineLifecycle(input, options?)` 擷取和 JSON 相容的資料的快照，編譯詞法引用，並驗證每個宣告的模型和所有可達、可用的根 macrostep。只有成功、完整的驗證才會產生真正的 `ValidLifecycleDefinition`。碰到預算上限是 incomplete，不是模型違規的證明；絕對不要允許執行 incomplete 或偽造的 definition。要維持保留的自有 key、不可變的資料、每個模型各自的診斷，以及宣告層級和可達層級分析的區別。沒有 runtime 相依套件。

`createLifecycleRuntime(validDefinition)` 是唯一的 runtime 工廠。FSM 快照用根 ID 包起來；composition 快照用成員 key。成功、完整的 macrostep 先提交再通知。沒有子 runtime，也沒有獨立的排程器。必要和選用路由、衝突、final 和 signal 的語意都屬於純求值器。不可變的 payload 剛好是 `{ transition, signals, trace, runtime, send }`；目標是 final 時 send 是 null，否則 send 是同一個不依賴 receiver 的 runtime 函式。深層的部分 filter 用 AND 比對自有 key，並在註冊時複製。巢狀的 send 在目前所有 observer 執行完之後依 FIFO 處理，並收集同步的例外。

`destroy()` 先執行 `onBeforeDestroy` handler（這時可以讀 state、final、can，但禁止其他操作），接著清理資源、把 runtime 標成已銷毀，再執行 `onAfterDestroy`。通知期間要求的銷毀延到通知結束才進行，排隊的事件會被丟棄。即使 handler 丟出同步錯誤，清理仍然會完成。銷毀後存取狀態或執行操作都會被拒絕，只有 isDestroyed 和取消訂閱例外；共用的模型索引會保留。業務資料放在應用程式的 closure 或 store。

lifecycle 和 decision 共用 `bedrock` 一份 manifest（D310）。根和 Vue subpath 必須共用同一個真正 LifecycleDefinition 的 registry 和計畫來源；Vue 是選用的外部 peer，根不能載入它。不要有第二份舊的實作。

## Vue adapter

`useLifecycleRuntime` 回傳唯讀的 computed currentState、isFinal 和 isDisposed，以及有型別的 send、reactive 的 can 和可重複呼叫的 dispose。只觀察已提交的根 macrostep，快照和 final 要一致地發布。預設的擁有權是借用；啟用中的 scope 釋放時取消訂閱，明確設定 autoDestroy 時擁有 runtime，在 scope 之外由呼叫端手動釋放。runtime 從外部被銷毀時標成已釋放。保留最後觀察到的 state 和 final；釋放後 can 回傳 false，send 會被拒絕。不要重新實作轉移或 final 的語意。維持直接的 re-export 和共用的 Core 身分。用真正的 Vue effect scope 和 reactive effect 測試擁有權、export 的同一性、釋放和錯誤。

## 指令

在 `packages/bedrock` 執行，或從 repo root 用 `pnpm --filter bedrock` 執行。lint、mutation testing 和打包後的使用端檢查用 `packages/` 裡共用的工具（見 `packages/README.md`）；從 repo root：

```bash
pnpm test
pnpm typecheck
pnpm build
pnpm packages:lint
```

`test` 執行 `vitest run`。`typecheck` 同時檢查套件的型別宣告和測試（lifecycle 和 decision 兩邊）。改到 exports 時，先 build 再做套件和發布的驗證。

## 單元測試的標準

用 Vitest，放在旁邊的測試命名成 `*.unit.test.ts`。測試行為，不測實作細節或覆蓋率數字。每個修改都要有 assertion，能分辨預期的實作和看似合理但錯了一點的實作：

- 確認確切的轉移紀錄、payload 的值和同一性、順序，以及可觀察到的錯誤；
- 涵蓋邊界的狀態和事件、相反或不符合的 filter、無效的事件、取消訂閱和清理的行為；
- 涵蓋錯誤路徑和生命週期的語意，包括屬於公開契約的重複或無效操作；
- 覆蓋率只當診斷用：覆蓋率高絕對不足以證明行為正確。

不要只為了讓測試好寫就改正式的程式碼。除非刻意改變公開 API，否則維持同步通知和生命週期的語意。

圖和事件序列的性質用 fast-check 測。mutation testing 是選用、手動的：行為有重大修改或要調查測試品質時，用專用的 Mutation testing workflow，或從 repo root 執行 `pnpm packages:mutation:lifecycle`。存活的 mutant 是要調查的證據，不是去測私有實作細節的理由。
