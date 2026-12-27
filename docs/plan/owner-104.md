# 104 題規格細節：對照程式和要改的 PR

owner 2026-12-26 對 [specdesk#347](https://github.com/DevilTea/specdesk/issues/347) 的 104 題全部照建議定案，記成 [decisions.md](../rfc/decisions.md) 的 D545–D552。這份是逐題對照程式的結果，和要改的 PR。

- 對照的程式是 `main` `5f2445024`。只讀程式和既有測試，沒有執行。行號會隨之後的修改移動。
- 程式和決定不同時，以決定為準。
- 做完一個 PR，就把那幾題改成「已經符合」，寫上 PR 編號。

| 分類 | 題數 |
| --- | --- |
| 已經符合 | 77 |
| 不同，要改 | 0 |
| 還沒做（第 2、3 階段） | 25 |
| 文件決定，不涉及程式 | 2 |

## 1. 要改的 PR

五個 PR 改的程式檔案不重複，可以同時做。`docs/rfc/`、升級說明這類共用的文件各自只加自己的一段。

| 順序 | PR | 題目 | 大小 | 對外格式 |
| --- | --- | --- | --- | --- |
| 1 | token 和核准 | D545 (7)、D546 (1)(3) | 小 | 撤銷已經結束的 token 改回 409 `token.not_active`；沒有核准權限的個人 token 不能撤回核准 |
| 2 | 變更集 | D547 (2)(6)(8)、D548 (8) | 中 | `DELETE …/merge-wait` 也收 token；多一個 MCP 工具；`mergeBlocked` 是 `null` 時，會擋的那幾筆也標 `blocksMerge` |
| 3 | 型別 | D551 (7)(12)(14) | 小到中 | 欄位不變，但是變嚴：以前寫得進去的定義可能被拒絕，或擋 merge |
| 4 | 操作 | D552 (6)(7)(8) | 中 | `params` 省略時讀回 `[]`；多一個 B 級診斷；結果的 ID 重複時寫入拒絕 |
| 5 | 閱讀畫面 | D550 (3)(8)(9) | 中 | 只有 Workbench 讀取的回應多欄位；MCP 不變 |

先做 1、2，因為和權限、核准人數、merge 有關。再做 3、4，因為會變嚴，愈晚做，要回頭改的規格愈多。5 只影響畫面，放最後。

### PR 1：token 和核准（#364，已完成）

- **檔案**：`src/platform/projects/tokens.ts`、`src/platform/projects/token-revocation.ts`、`src/server/projects/approvals.ts`、`src/platform/change-sets/approvals.ts` 和測試。
- 撤銷時先看 token 是不是還有效；已撤銷、已到期都回 `token.not_active`，不寫紀錄。要一起看 CLI 的撤銷（`src/cli/projects.ts` 236–240）怎麼顯示這個錯誤。
- 撤回核准時，個人 token 要有任何一個分類的核准權限。
- 解析不到的職責不再各自變成一個條件，和本來的權限條件一起取最大的人數；本來的權限條件照舊相加（D546 (3)）。

### PR 2：變更集（#366，已完成）

- **檔案**：`src/server/projects/change-sets.ts`、`src/platform/change-sets/store.ts`、`src/server/projects/workspace-validation.ts`、`src/server/projects/merge-waits.ts`、`src/server/change-sets-http.ts` 和測試。
- 讀不到 base 時，已經知道會擋的錯誤標 `blocksMerge`。那時的診斷來自 worktree，可能包括還沒 commit 的檔案；分不出來的不能標成會擋。
- 同步時，衝突的兩邊變成相同內容就解除，不加寫入序號，核准保留。
- 取消等待改成收 token。開始等待照舊只收登入的人；只能讀的 token 不能取消。MCP 加取消的工具（`src/mcp/tools.ts`，和 PR 4 改的是不同的段落）。
- 從來沒有寫入過的變更集不標內容丟失。合併變更集要排除：它一開就有來源的內容，沒有寫入過也可能丟失。

### PR 3：型別（#365，已完成）

- **檔案**：`packages/bedrock/src/expression/shape.ts`、`packages/bedrock/src/expression/definition.ts`、`src/platform/semantic/noun-type.ts` 和測試、`packages/bedrock/docs/`。
- 層數從最外面的 list 名詞算第 1 層；現在 list 名詞算第 0 層，所以可以到 17 層。
- 指到不同清單的兩個識別值集合一起算，或拿一個識別值去問另一份清單的集合時，報 `TYPE_MISMATCH`。
- 代號只差大小寫算重複。
- 三項都變嚴。merge 之前先用長期實例的 `specdesk-spec` 驗證一次，有不合的先改規格。`bedrock/expression` 的格式版本要不要升，照既有的版本規則判斷。

### PR 4：操作（#367，已完成）

- **檔案**：`src/platform/semantic/operation.ts`、`src/platform/semantic/batch.ts`、`src/platform/semantic/operation-returns.ts`、`src/platform/semantic/index-contributors.ts`、`src/mcp/tools.ts` 和測試、`specdesk-semantic-spec` skill。
- `params` 收空的清單；省略時讀回 `[]`。既有檔案沒有 `params` 時，讀取補成空的，不必改寫檔案。
- 結果的 ID 在寫入時和整個 Workspace 比，重複就拒絕。
- 有 `definedBy` 的名詞列在任何操作的 `params` 都是 B 級，不只是別的操作回傳的。merge 之前先看 `specdesk-spec` 有沒有這種寫法。

### PR 5：閱讀畫面（#368，已完成）

- **檔案**：`src/platform/semantic/feature-page.ts`、`src/platform/semantic/rule-reading.ts`、`app/components/spec/SpecFeaturePage.vue`、`app/components/spec/SpecRuleExample.vue`、`app/utils/feature-page.ts`、`app/i18n/locales/` 和測試。
- Feature 頁多一組操作。
- 有公式、沒有例子的 Rule 寫「還沒有例子」，不改用錨點。
- 只錨在操作上的 Rule 顯示操作的名稱和結果；現在顯示成對不到。

## 2. 盤點全表

「PR n」指 §1 的 PR。檔名沒有寫路徑的，路徑見各表上面的說明。

### 2.1 token（D545）

沒有寫路徑的是 `src/platform/projects/tokens.ts`；`change-sets.ts` 是 `src/server/projects/change-sets.ts`。

| 題 | 分類 | 程式 |
| --- | --- | --- |
| (1) 用 token 撤銷自己的 token | 符合 | 729–730：經過 token 時要 `project.admin` |
| (2) 代理別人的變更集 | 符合 | `change-sets.ts` 643–649、1595–1611、1872–1882 |
| (3) 超過上限的可以留著 | 符合 | 600–606：只檢查新加的 |
| (4) 政策禁止的當場拒絕 | 符合 | `#assertGrantable`，回 `token.policy_forbids` |
| (5) 封存中只能縮小 | 符合 | 607–610 |
| (6) 原因是專案管理者撤銷 | 符合 | 746–747 |
| (7) 撤銷已經結束的 | 符合（#364） | `TokenService.revoke`：已撤銷和已到期都回 `token.not_active`（409），不寫紀錄；超過最長效期、擁有者停用過這類還可能恢復的照樣撤銷 |
| (8) 錯誤代碼不是需求 | 文件 | 規格註明 |

### 2.2 權限和核准（D546）

沒有寫路徑的是 `src/platform/change-sets/approvals.ts`；「路由」是 `src/server/projects/approvals.ts`。

| 題 | 分類 | 程式 |
| --- | --- | --- |
| (1) 撤回的限制 | 符合（#364） | 路由的 `withdraw`、`requireApproveKey`：個人 token 要有任何一個分類的核准權限，沒有時回 `auth.scope_denied`（403）；登入的人不必還有核准權限 |
| (2) 計數先寫成文字 | 文件 | 規格註明沒有機器檢查；程式的計算在 428 起的 `evaluateApprovals` |
| (3) 人數取最大的 | 符合（#364） | `conditionSlots`：本來的權限條件相加，再和每個解析不到的職責取最大的；沒有這個分類核准權限的職責也一樣（22 §2.1〔推得：D173〕） |
| (4) 職責拿掉就不算 | 符合 | `roleCategories` 322–340（`role_not_held`） |
| (5) 人不夠時不通過 | 符合 | 498–514 |
| (6) 取代原本那份 | 符合 | `ApprovalStore.approve` 626 |
| (7) 沒有能核准的分類 | 符合 | 路由 312（`approval.role_not_applicable`） |

### 2.3 變更集和 merge（D547）

都在 `src/server/projects/`；`store.ts` 是 `src/platform/change-sets/store.ts`。

| 題 | 分類 | 程式 |
| --- | --- | --- |
| (1) 衝突和其他一起列 | 符合 | `merge.ts` 825–896 |
| (2) 讀不到時「還不知道」 | 符合（#366） | `workspace-validation.ts` 的 `judge`、`committedIndex`：一律 `null`；變更集的 head 還讀得到時，它的錯誤標 `blocksMerge`；head 也讀不到時分不出哪些還沒 commit，不標 |
| (3) 外部 commit 要影響確認 | 符合 | `change-sets.ts` 1403–1429、`reviews.ts` 1233 |
| (4) 不記成退回 | 符合 | `merge.ts` 480–486 |
| (5) 改目標留著衝突 | 符合 | `store.ts` 599、621–633 |
| (6) 兩邊一樣時解除 | 符合（#366） | `src/platform/git/branch-merge.ts` 的 `settledConflictPaths`（整個資源都相同才算）；`change-sets.ts` 的 `syncLocked`、`settleConflicts`、`reconcile`、`rebuildOne` |
| (7) 提示只看相同目標 | 符合 | `change-set-overlaps.ts` 65 |
| (8) 用 token 取消等待 | 符合（#366） | `merge-waits.ts` 的 `cancel`；MCP 的 `cancel_merge_wait`；狀態檢查是 `changeset.cancel_merge` |
| (9) push 時不能改標題 | 符合 | `change-sets.ts` 896–915 |
| (10) 最多 3 次 | 符合 | `src/platform/change-sets/merge.ts` 153 |
| (11) 改成同一條分支 | 符合 | `change-sets.ts` 2012（`change_set.same_target`） |
| (12) 連不上馬上回報 | 符合 | `merge-waits.ts` 138 |
| (13) 重新開始等 | 符合 | `merge-waits.ts` 122、`store.ts` 253、981 |
| (14) 直接結束 | 符合 | `store.ts` 1007–1018：變更集不是開啟時什麼都不記 |
| (15) 標題自動產生 | 符合 | `branch-merges.ts` 356（`Merge branch '2.0' into main`） |
| (16) 建立者是執行的人 | 符合 | `branch-merges.ts` 364 |
| (17) 直接開，之後檢查 | 符合 | `branch-merges.ts` 378 起：先決定要不要開，453 才檢查結果 |
| (18) 沒有東西可以合併 | 符合 | `branch-merges.ts` 431（`branch_merge.up_to_date`） |

### 2.4 備份和復原（D548）

沒有寫路徑的是 `src/server/projects/change-sets.ts`；`store.ts` 同上。

| 題 | 分類 | 程式 |
| --- | --- | --- |
| (1) 等結果再重建 | 符合（D541 已經做了） | 2945 起：有結果不明的 merge 就不重建 |
| (2) 補上寫入者 | 符合（D541、D543 已經做了） | 2892、2908 |
| (3) 記下的 commit 直接採用 | 符合 | 2974 |
| (4) 仍然是作者 | 符合 | `store.ts` 690 起：重建不動作者 |
| (5) 回到草稿 | 符合 | `store.ts` 690 起：`draft` 設成 1 |
| (6) 記住解除過的 commit | 符合 | `store.ts` 964–972、`merge.ts` 1054 |
| (7) 用內容判斷 | 符合 | 1403–1429、2718 起 |
| (8) 沒寫入過的不標丟失 | 符合（#366） | `store.ts` 的 `neverWritten`、`rebuildOne`；只有證得出沒有人寫過才不標。合併變更集、寫到一半的、外來或讀不懂的備份、本機留著的內容和 base 不同，以及操作紀錄說不清楚的，照舊標。內容看起來完整，變更集的 worktree 或本機留著的 ref 裡卻可能有資料庫不認得的寫入時也標，查不出來時照丟失標。資料庫還原之後還有看不出來、不會標的情況，例如：那次寫入沒有備份、變更集的 worktree 和本機的 ref 裡也沒有留下；標過之後資料庫又還原，變更集的 ref 還在（標示不見，內容還在保留的 ref 裡）；資料庫在不同的時間點之間還原兩次以上，衝突的編號對到另一次衝突。重建換上結果時先寫進行中的紀錄（`rebuild-journal.ts`），資料庫記好之後才建立 ref，中斷後接著做完或從頭重來。舊的搬到 `salvage/` 之後直接從那裡讀，不搬回原位；建到一半的也搬到 `salvage/`，只有和重建的 head 完全相同的才刪，分不出來的標丟失。剩下的風險：git 正在寫 ref 時被強制砍掉會留下 `*.lock`，要管理員處理（先刪 `*.lock`，不行才刪 clone） |
| (9) merge 後不刪外來的 | 符合 | 2438、3241–3250 |

### 2.5 UI、草圖、Design System、i18n（D549）

25 題都還沒做。UI 和 i18n 模組沒有任何程式（[phase-2.md](phase-2.md) 的起點）。這裡列的是做的時候要對照的工作項目；轉正在第 3 階段。

| 題 | 工作項目 |
| --- | --- |
| (1) 只有 Flow 實現 | P2-10 |
| (2) 正式證據預設拍預設 Locale | P2-11，多份字典時的預設在 P2-06 |
| (3) 轉正時列出要刪的草圖 | 第 3 階段 |
| (4) 抽出的文字寫進哪一份字典 | 第 3 階段 |
| (5) 沒有正式 View 時不擋 | P2-10 |
| (6) 兩個大小上限 | P2-02 |
| (7) 不支援的介面主版本 | P2-02 |
| (8) 標明實現整個 Feature | P2-10 |
| (9) 草圖標明實現 | P2-10 |
| (10) `elaborates` 沒有對應的 `realizes` | P2-07 |
| (11) Feature 沒有寫應用 | P2-10 |
| (12) 只寫一個去處 | P2-10 |
| (13) 只看同一個 View | P2-10 |
| (14) 從來沒有擷取過的證據 | P2-11 |
| (15) 換版本後 viewport、主題不見 | P2-12 |
| (16) 共用字典、語法不同 | P2-06 |
| (17) 少給、多給、給錯參數 | P2-06、P2-07 |
| (18) 只跳過看不懂的那一段 | P2-06 |
| (19) 只在 Variant 或 widget 上實現 | P2-10 |
| (20)「都不需要 UI」兩種寫法 | P2-10；Rule 的 `uiNotNeeded` 已經有（`src/platform/semantic/schema.ts` 97、371），分配的寫法還沒有 |
| (21) 應用名稱重複 | P2-01 |
| (22) 數字格式綁到非數值 | P2-06 |
| (23) `select` 的變數不是列舉 | P2-06 |
| (24) 只報預設 Locale | P2-06 |
| (25) 空字串 | P2-06 |

### 2.6 規格大綱、Feature 頁和閱讀模式（D550）

都在 `src/platform/semantic/`，除非寫了路徑。

| 題 | 分類 | 程式 |
| --- | --- | --- |
| (1) `chapter` 相同就接受 | 符合 | `nodes.ts` 281（不同時 `semantic.position_changed`） |
| (2) 其他情境在選單裡 | 符合 | `app/utils/feature-page.ts` 12、`app/components/spec/SpecFeaturePage.vue` 50–53 |
| (3) 列出有關的操作 | 符合（#368） | `feature-page.ts` 的 `operations`（自己的 Rule 錨定的，加上情境的 `when` 引用的）；`SpecFeaturePage.vue` 的「操作」 |
| (4) 摘要只數自己的 | 符合 | `feature-page.ts` 227–233 |
| (5) 位置不在這一章 | 符合 | `batch.ts` 2079（`semantic.invalid_place`） |
| (6) 章的順序有變 | 符合 | `src/product/workspace-impact.ts` 85–96 |
| (7) 決策表優先 | 符合 | `rule-reading.ts` 64 |
| (8) 有公式、沒有例子 | 符合（#368） | `rule-reading.ts` 的 `ruleReadingExample`：公式和 Predicate 都算 |
| (9) 只連到操作 | 符合（#368） | `rule-reading.ts` 的 `operationFragment`、`SpecRuleExample.vue`；照錨點存放的順序 |
| (10)「第一個」照 ID | 符合 | `rule-reading.ts` 179 |

### 2.7 型別和運算（D551）

`shape.ts`、`definition.ts`、`time.ts`、`evaluation.ts` 在 `packages/bedrock/src/expression/`；其他在 `src/platform/semantic/`。

| 題 | 分類 | 程式 |
| --- | --- | --- |
| (1) 寫入拒絕還是 merge 擋 | 符合 | A 級：`noun-type.ts` 206–300、`shape.ts` 572、710、725。B 級：`definition.ts` 326、342–358、622、741、859，`noun-type.ts` 678 |
| (2) 只有秒帶小數 | 符合 | `time.ts` 59，測試 `time-text-set.unit.test.ts` 87 |
| (3) 不收 24:00:00 | 符合 | `time.ts` 106 |
| (4) `onlyIf` 沒有值 | 符合 | `noun-type.ts` 的 `isOnlyIfShape`，測試 `only-if.unit.test.ts` 48 |
| (5) 放寬過的清單在裡面 | 符合 | `definition.ts` 195、1030、1142 |
| (6) 只和同一筆的欄位比 | 符合 | `noun-type.ts` 876 |
| (7) 最外面算第 1 層 | 符合（#365） | `noun-type.ts` 的 `listFields`、`resolveNounTypes`，測試 `type-details.test.ts` |
| (8) 丟掉那個樣本 | 符合 | `evaluation.ts` 1137 |
| (9) 可以對調 | 符合 | `definition.ts` 471、489 |
| (10) 金額和期間 | 符合 | `definition.ts` 489 |
| (11) 不同列舉的集合 | 符合 | `definition.ts` 925，字面值在 `expression-compile.ts` 455–472 |
| (12) 不同清單的集合 | 符合（#365） | `definition.ts` 的 `sameLists`，測試 `ref-set-lists.unit.test.ts`、`type-details.test.ts` |
| (13) 金額相除 | 符合 | `definition.ts` 501–515 |
| (14) 代號只差大小寫 | 符合（#365） | `shape.ts` 的 `entered`，測試 `nested.unit.test.ts`、`type-details.test.ts` |
| (15) 三種集合都不能 | 符合 | `definition.ts` 793–801、874 |
| (16) 個數上限也要相同 | 符合 | `defined-by.ts` 89 |

### 2.8 操作和其他（D552）

都在 `src/platform/semantic/`。

| 題 | 分類 | 程式 |
| --- | --- | --- |
| (1) 失敗時建立東西 | 符合 | `operation.ts` 155：沒有限制結果的種類 |
| (2) 名稱照名詞 | 符合 | `operation.ts` 76、98、131 |
| (3) 內部事件 | 符合 | `operation.ts` 的 `operationEventFindings`（`operation.event_missing`） |
| (4) 已刪除的不提醒 | 符合 | `operation-returns.ts` 136 |
| (5) 已刪除的操作不算 | 符合 | `operation-returns.ts` 164、`operation-choices.ts` 172、224 |
| (6) 省略等於空的 | 符合（#367） | `operation.ts` 的 `withDefaultLists`、`operationKeyView`，測試 `operation-details.test.ts` |
| (7) 結果的 ID 不重複 | 符合（#367） | `batch.ts` 的 `checkBatchElementIds`、`takenIds`，測試 `operation-details.test.ts` |
| (8) 算出來的名詞當參數 | 符合（#367） | `operation-returns.ts` 的 `computedParamFindings`，測試 `operation-details.test.ts` |
| (9) 算出來的名詞列在 `changes` | 符合 | `operation-returns.ts` 112 |
| (10) Gherkin 缺值 | 符合 | `gherkin.ts` 189–213 |
| (11) 只列被拒絕的原因 | 符合 | `batch.ts` 2336、2340 |

## 3. 補充的規則和另外列的項目

104 題的原文看不出來的三點，2026-12-27 照 owner 授權的建議定案，寫在 D546 (3)、D547 (8)、D551 (12)：

- 本來就有好幾個權限條件時照舊相加，再和每個解析不到的職責的人數取最大的。
- 只能讀的 token 不能取消「算完後 merge」；MCP 加一個取消的工具。
- 拿一個識別值去問另一份清單的集合有沒有它，也是型別錯誤。

#347 另外列的、不在 104 題裡的，這次沒有動：

- 22 §3 的表沒有寫升級變更集的例外；22 §2.1 沒有寫它算哪一類。
- 20 §2.1 說資料庫的其他內容都能重建，25 §2 要求備份，兩邊矛盾。規格照 25 §2 寫。
- 20 §4、21 §4：停用的模組裡有壞檔時擋不擋 merge。
- D295 說 Agent 寫的訊息會通知擁有者；`src/platform/reviews/mentions.ts` 只在提到擁有者或他的職責時通知。
- 操作紀錄沒有「建立 release tag」這一種。

2.4 (8) 做完之後留下的待辦：

- 「可能少了內容」「內容遺失」的橫幅直接顯示舊內容留在哪裡。現在只寫請管理員查操作紀錄（`GET /api/projects/:slug/audit`，Workbench 沒有這個頁面）。變更集的回應已經有搬開的 worktree 在哪裡（`salvagedPath`），保留的 ref（操作紀錄的 `keptRefs`）還沒有，要加欄位；變更集頁面和兩個語系一起改。
