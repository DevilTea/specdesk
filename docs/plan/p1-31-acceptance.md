# P1-31 第 1 階段結束條件的驗收報告

[← 第 1 階段計畫](phase-1.md)

2026-12-16，從 main `928916b` 開始。結束條件見 [phase-1.md](phase-1.md)「結束條件」；跑法照 D430（兩種資料庫）、D431（第 5、6 步的時鐘），斷言的讀法照 [handoff](handoff.md) §2.1 第 11 點（D426）。

這份報告分開寫三件事：在本機跑過的、只在 CI 跑的、和這次補上的缺口。「本機」是接手開發的雲端環境：Node 24、PostgreSQL 16（CI 是 17），沒有 Chromium，所以瀏覽器測試只在 CI 跑。

## 結束條件 1：涵蓋 spec-tool 的使用情境

| 驗收 | 測試 | 資料庫 | 本機 | CI |
| --- | --- | --- | --- | --- |
| 每個 v1 單元測試都有對應、對照表放在測試旁邊 | [tests/spec-tool-regression.md](../../tests/spec-tool-regression.md)（73 案：保留 7、改寫 39、不搬 27）、`tests/spec-tool-regression.test.ts` | 不碰資料庫，跑一次（D430 (2)，P1-02 判讀 1） | 通過 | 跑 |
| 功能清單逐項有測試 | 同上（P1-02，handoff §1.2.11） | 同上 | 通過 | 跑 |

## 結束條件 2：specdesk 可以管理自己的規格

端到端情境在 `tests/platform-projects-phase1-acceptance.test.ts`，SQLite 和 PostgreSQL 各跑一次（D430 (1)）：伺服器是 `pnpm build` 產生的 `.output` 起的子行程（`tests/support/acceptance-server.ts`），暫時的 `SPECDESK_HOME`、暫時的本機 bare repo。人的步驟用人的 session 打 HTTP，Agent 的步驟用 Agent token 打 MCP。

| 步驟 | 怎麼跑 | 主要斷言 | 本機（SQLite／PostgreSQL） | CI |
| --- | --- | --- | --- | --- |
| 1 主題，只含主題的變更集 merge | 子行程；Agent 開變更集、寫主題、標 ready（MCP），人 merge（HTTP）；主題不需要核准（D143） | merge 之後 push，遠端 main 前進到 merge 的 commit | 通過／通過 | 兩邊都跑 |
| 2 一次批次寫入 | 子行程；Agent 一次 `write_semantic_nodes`（MCP），暫時代號互相引用 | `validate` 沒有錯誤；另外斷言交接的 `readiness.blocking` 是空的（D426 (1)） | 通過／通過 | 兩邊都跑 |
| 3 阻擋性留言串、Decision、核准、merge、push | 子行程；人開錨在節點上的串（HTTP，和畫面打同一組路由），Agent 修改 Rule 後標 `ready`（MCP），人 resolve 並記 Decision、核准、merge、push（HTTP） | 開串之後 `readiness.blocking` 只有那一串；resolve 之前 merge 被擋（`merge.review_threads`）；resolve 之後 `blocking` 是空的 | 通過／通過 | 兩邊都跑 |
| 4 第二個變更集、Impact、影響確認 | 子行程；Agent 改被 Scenario 示範的 Rule 的決策表、開影響確認串（MCP），人確認、merge（HTTP） | Impact 列出那個 Scenario 和例子表的每一列、每列一個原因（D247、D404）；開影響確認串之前 merge 被擋，確認之後可以 merge（D426 (2)） | 通過／通過 | 兩邊都跑 |
| 5 等待時間過後歸檔 | 同一個行程（D431）：先在等待時間結束之前的離峰時段跑一次，斷言不歸檔；停掉子行程，在同一個資料目錄和資料庫起 runtime，另外建一個帶測試時鐘的歸檔器，照 `tests/platform-projects-review-archive.test.ts`；時鐘撥到 `latestArchiveSlot` 之後一天又一分鐘（預設等待 24 小時、UTC 3 點），產品沒有加測試開關 | 已結案的串落在歸檔分支 | 通過／通過 | 兩邊都跑 |
| 6 長期分支的 Implementation Context | 同一個行程讀交接（`runtime.handoff`） | `pinned` 有 commit（第一頁帶、之後的頁不帶）、`items` 分頁、`decisions` 讀得到第 3 步那份已歸檔的 Decision、`lifecycles` 有門的 Lifecycle；`readiness.blocking` 是空的，`advisory` 列出門的事件和狀態沒有用語（未完成）、介面 Feature 的 Rule 沒有驗證依據（覆蓋缺口），都是不擋的資訊（D426 (3)） | 通過／通過 | 兩邊都跑 |
| 7 Gherkin 匯出 | 子行程，在第 4 步之後、停掉子行程之前跑 | 能被 `@cucumber/gherkin` 解析 | 通過／通過 | 兩邊都跑 |

情境很小：一份兩個狀態的 Lifecycle、兩列的決策表，碰不到 D415、D421 的上限（D426 (4)）。

### 人的步驟在畫面上（只在 SQLite 的瀏覽器測試，只在 CI）

D430：瀏覽器測試起的伺服器只接 SQLite，CI 的 PostgreSQL job 沒有 Chromium；同一個步驟走 HTTP 在 PostgreSQL 上跑過，資料庫那一側就涵蓋了。

| 步驟 | 瀏覽器測試 |
| --- | --- |
| 1、3 的 merge，3 的核准 | `tests/workbench-change-sets-browser.test.ts`（「initializes the Workspace, marks it ready, lets another member approve and merges it」等） |
| 3 在節點上開阻擋性留言串，resolve 並記 Decision | **新的** `tests/workbench-spec-threads-browser.test.ts`：在開著的變更集的預覽上，語意規格分頁按「在這個節點上開留言串」（D422），串屬於那個變更集、畫面寫明會擋 merge；Agent token 標 `ready`，人填 Decision、resolve。第二個測試在 main 上、Scenario 的例子列上開建議性的串 |
| 3 錨在變更集上的串 | `tests/workbench-review-threads-browser.test.ts`（P1-27） |
| 4 Impact 和影響確認 | `tests/workbench-impact-browser.test.ts`（P1-27） |
| 6 `readiness` | `tests/workbench-readiness-browser.test.ts`（P1-27） |

**還沒有在本機看過**：新的瀏覽器測試寫好、通過型別檢查和 lint，但本機沒有 Chromium 跑不了，要等 CI。

## 結束條件 3：Lifecycle 和決策表能用在重寫 specdesk 的規格

不碰資料庫，跑一次（D430 (2)）。

| 驗收 | 測試 | 本機 | CI |
| --- | --- | --- | --- |
| slice A 最終模型和它的 Rule：`define()` 有效、錨點都解析得到、每個條件事件都有 condition Rule | `define()`：`tests/lifecycle-compile.test.ts`；**Rule 和錨點：新的** `tests/lifecycle-exit-sync-cost.test.ts`（26 條 Rule） | 通過 | 跑 |
| D219、D218 之前的變體；整合層 lint 和試作紀錄逐行一致 | `tests/lifecycle-compile.test.ts`、`tests/lifecycles.test.ts`、`tests/lifecycle-lint.test.ts`（`a-07-final.lint.txt`、`a-variant-pre-D219.escape.txt`） | 通過 | 跑 |
| 空的狀態機，D260 的訊息 | `tests/lifecycle-compile.test.ts`、`tests/lifecycle-lint.test.ts`（slice C） | 通過 | 跑 |
| git 失敗分類表拿掉 D237 的規則找出 `staleLease`、`refLocked`；專案狀態 × 操作表的缺口 | `tests/decision-tables-exit.test.ts` | 通過 | 跑 |
| 52／40 個案例（全部可達邊加 `compact` 160） | `tests/lifecycle-compile.test.ts`、`tests/derived-paths.test.ts` | 通過 | 跑 |
| C2 改一個狀態名稱：比較結果「相同」，160 個案例沒變 | **新的** `tests/lifecycle-exit-sync-cost.test.ts` | 通過 | 跑 |
| C3 新增排序條件：`alignment: 'project'` 比較「相同」，68 個案例沒變 | **新的** `tests/lifecycle-exit-sync-cost.test.ts` | 通過 | 跑 |

### 這次補上的缺口

開工時逐點對照既有測試，結束條件 3 有三點沒有測試，這次補在 `tests/lifecycle-exit-sync-cost.test.ts`：

1. **slice A 的 Rule**：既有測試只驗了模型的 `define()`，沒有把試作的 26 條 Rule（`08-rules.json`）寫進去。新測試把 07-final 模型和 08 的資源轉成 11 §7 的格式（先確認轉出來的和既有 fixture `slice-a-final` 完全相同），再用批次寫入寫 26 條 Rule，錨點照試作的 `also` 展開到每個事件和狀態；`validate` 沒有錨點錯誤，20 個條件事件都有 condition Rule（對照：不寫 Rule 時這 20 個事件各報一筆 `lifecycle.condition_event_unanchored`，確認檢查有跑）。
   - 轉換時一個例外：試作的 `R-open-who` 是錨在狀態上的權限 Rule，現在的格式不允許（權限錨點只能錨事件，`semantic.anchor_kind_target`），轉成沒有錨點的 Rule。這是格式比試作嚴，不影響「每個條件事件都有 condition Rule」。
2. **C2**：照 D323 改名只改元素的 `key`（`unknown` → `outcomePending`）。斷言 key 檢視只差這一個名稱、用 key 編譯的設定和試作 C2 的 after 相同、用 ID 編譯的設定不變、行為比較是 `same`／`exact`、Rule 和錨點都不用改、全部可達邊加 `compact` 的 160 個案例的影響分析是全部沒變、衍生路徑的 ID 完全相同。
3. **C3**：用沒有 ID 的整份取代（D342，依 `key` 對應），行為比較是 `same`／`project`，只新增 member `claim`、沒有移除或改目標；68 個案例的影響分析全部沒變。

## 全部測試

| 檢查 | 本機 | CI |
| --- | --- | --- |
| `pnpm lint`、`pnpm typecheck`、`node docs/rfc/tools/check.mjs` | 通過 | 跑 |
| 瀏覽器測試以外的全部測試，SQLite 和 PostgreSQL | 見 PR 說明 | 跑 |
| 瀏覽器測試 | 沒跑（沒有 Chromium） | 跑 |
| `smoke:package`、`smoke:server` | 沒跑 | 跑 |

「全部情境在 CI 通過」以 PR 的 CI 結果為準。
