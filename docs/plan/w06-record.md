# W-06 紀錄：提早寫一小塊 specdesk 自己的規格（2026-12-14）

W-06（D397、D400、D401）用 specdesk 自己的寫入工具，把「變更集從草稿到 merge」這一塊寫成語意規格，放在 `DevilTea/specdesk-spec`。這份紀錄給 W-07、W-05 的設計用，也是 phase-1.md W-06 列要求的產出（2）。

照 D400，這一塊不算 D270 的統計期間；寫的過程卡在哪裡只記在這裡。

## 1. 結果

- `specdesk-spec` 的 main 在 `9f6aec4`，從 `2eef1f0`（原本的 Initial commit）往上四個 commit：
  - `40db498` Initialize the Workspace：平台初始化 Workspace 的變更集（`Specdesk-Approved-By` 是「專案設定」角色核准 config 分類）。
  - `96839f9` W-06：變更集從草稿到 merge：這一塊規格，變更集 `01a276c4-ac22-7493-9205-d6146a9e5707`，PM 角色核准 semantic 分類，23 個檔案。
  - `7b0165c` docs: README 註明這一塊規格之後可以重寫（D400 第 3 點）。README 在 Workspace 以外，平台的變更集改不到（`merge.outside_workspace`），所以直接用 git commit，作者照 owner 的要求掛 owner 的名字。
  - `9f6aec4` 修正 README 裡 Workspace 的路徑（`.specdesk/semantic/`），一樣直接用 git commit。
- 內容：1 個 Story、1 個 Feature、8 個有型別的名詞、1 個 Lifecycle、6 條 Rule、6 個 Scenario（例子表共 17 列）。Lifecycle 是一個組合（composition），成員 `status`（7 個狀態，2 個 final）和 `sync`（2 個狀態），13 個公開事件，7 條斷言。
- merge 時 `validate_change_set`：error 0、warning 0、advisory 2（§4 逐筆說明），`mergeBlocked` false。
- 每個 Scenario 的例子列和 eventPath 上的 guard，`evaluate_expressions` 都是 `consistent`。
- `get_implementation_context`（範圍是 Feature，讀 main；2026-12-19 起改名為 `get_spec_materials`，D461）：`readiness.blocking` 是空的，`unresolved` 是空的，6 條 Rule 的覆蓋都是 `covered`。
- `get_derived_scenarios`：effects 覆蓋 23 個衍生案例，global 40 個。

全部的規格內容都用 MCP 的寫入工具寫（`open_change_set`、`write_semantic_nodes`、`mark_change_set_ready`），用的是 owner 帳號的 Agent token。核准和 merge 不能授予 Agent token，MCP 也不提供（22 §1.2、§2），所以用 owner 帳號的登入 session 走 HTTP。這個暫時的實例只有 owner 一個帳號，被給了全部的角色；核准規則預設允許自己核准、不要求不同的核准人，所以由同一個帳號寫、核准、merge。這是 owner 2026-12-12 授權的 commit、PR、merge 時機評估的一部分。

## 2. 和驗收寫的不一樣的地方

phase-1.md 的驗收寫「雲端環境的暫時實例 G0 綁 `specdesk-spec`」。實際上暫時實例綁的是 `specdesk-spec` 在同一個環境裡的本機副本（bare repo，`SPECDESK_ALLOW_LOCAL_REMOTES=true`），merge 完再用 git 把副本的 main push 到 GitHub 的 `specdesk-spec` main。原因和經過：

- G0 綁 `https://github.com/DevilTea/specdesk-spec` 時，`POST …/verify` 回 422 `repository.write_failed`（`push_denied`）。伺服器的紀錄是 push `refs/specdesk/setup-check` 時 `RPC failed; HTTP 403`。這個環境出站的 git 走 session 的 proxy，proxy 擋 push 到分支以外的 ref（也擋刪分支），一般分支的 push 可以。開工前的確認（handoff §1.2.1）用的是 `git push --dry-run`，dry-run 不會走到 proxy 的這條規則，所以當時沒有看出來。
- RFC 和實作其實有退路：主機不收分支以外的 ref 時，寫入檢查改推暫時的分支，備份也改寫 `specdesk/<ID>` 分支（23 §2 第 3 步、§3，D87；`checkWriteAccess` 的 `backupRefKind: 'branch'`）。這次沒有走到退路，因為 proxy 回的 HTTP 403 被分類成 `push_denied`（認證通過但沒有寫入權限，D227），而退路只在 `rejected` 和 `other` 時才走。就算走到退路，proxy 也擋刪分支，寫入檢查用完的暫時分支和 merge、放棄之後的備份分支都刪不掉。這是推論，沒有試過。沒有重試，也沒有找其他路線。
- 照 D401「不行就回報 owner」，回報了 owner，owner 2026-12-14 選定（對話中「選 1，推上 main」）：在本機副本裡寫、核准、merge，平台的 commit 原樣保留，再用 git 把副本的 main push 到 `specdesk-spec` 的 main（另一個選項是等長期的實例）。push 是快轉（`2eef1f0..7b0165c`，之後 README 的修正 `7b0165c..9f6aec4`）。

這個做法帶來的後果：

- `specdesk-spec` 上的平台 commit 是暫時實例用它自己的金鑰簽的（`Specdesk-Signature`）。之後長期的實例用的是另一把金鑰，驗不過這些簽章；影響只在「這個變更集已經 merge 過」的判斷（`merge.claimed`），而這兩個變更集只存在暫時實例的資料庫裡，長期的實例不會有同 ID 的變更集。這是推論，沒有在長期的實例上試過。
- 長期的實例架在這個環境的話，一樣會被 proxy 擋 `refs/specdesk/*`；架在哪裡還是 owner 要決定的事（D401，handoff §3）。

## 3. 寫的過程

這一塊的出處是 RFC 23 §3、§5，22 §1.2、§2、§3、§4，27 §3。先用 Opus 的 subagent 從 RFC 整理出狀態、merge 前的限制、核准規則和 push 的流程，寫第一版；再讓另一個 Opus 的 subagent 只拿 RFC 和寫好的內容做獨立審查。審查的發現都改了，改完在新的變更集重寫（第一版的變更集放棄了）。

卡住或要繞路的地方：

1. **G0 綁不到 GitHub**：見 §2。
2. **事件不能改名詞**：寫入和解衝突會讓核准作廢（22 §2.1、D182），但事件不會改名詞的值（D406 留在待研究），所以 `sConflict`（衝突、被擋、解衝突、再 merge）兩次 merge 用的是同一列的 `approvalsGiven`，沒辦法表達「解完衝突要重新核准」。`rInvalidate` 只能寫文字和錨點。
3. **決策表一次只給一個結果**：merge 一次回報全部沒過的限制，表用 hit policy first 只會給第一條。這一塊選擇只寫 `allowed`，限制的代碼寫在 `why` 的文字裡（`noPermission` 那一列沒有寫代碼，`merge.agent_token` 只在文字裡講到 Agent token），`sRefused` 每一列只讓一條限制不過。
4. **核准規則的量詞**：「每個被改到的分類各要 N 位核准，同一個人只算一次」在一個集合裡用紀錄的清單加篩選、加總和 Predicate 寫得出一部分（D313 只延後跨集合的 `ref`、`forall`），但「不同的人」要去重計數，加上分類、角色和變更集是不同的集合，這次沒有試，只用兩個整數 `approvalsRequired`、`approvalsGiven` 加一個 Predicate 近似一個分類。影響的確認也一樣，只用一個整數 `unconfirmedImpacts`。
5. **改既有的節點要帶每個節點的 revision**：審查後的修改量大，直接在新的變更集整批重寫比逐一帶 `expectedRevisions` 更新簡單。這不是工具的缺陷，只是第一次寫的人會碰到。
6. **merge 之後讀不到衍生案例**：`get_derived_scenarios` 只收 `changeSetId`，對已經 merge 的變更集回 `change_set.closed`（「only an open change set can change」），雖然工具說明寫「nothing is written or stored」。要讀 main 的衍生案例，得開一個空的變更集讀完再放棄。這是讀取工具被寫入的限制擋到，之後可以看要不要讓它收 `branch`（推論，還沒有查 RFC 24 是否刻意如此）。
7. **暫時實例只活一個回合**：背景的伺服器在回合結束後會被停掉，資料庫還在。每次重新啟動、重新登入即可，沒有造成問題。

## 4. 剩下的診斷

merge 時的兩筆 advisory，都是 information：

1. **`lifecycle.assertion_failed`，斷言 `conflictBlocksMerge`**：「同步有衝突時 merge 不能被接受」這條斷言是刻意留著的探索斷言（`necessary: false`）。Lifecycle 的模型不含 guard，`mergeAccepted` 是條件事件，模型只看狀態，走得到「ready 而且 conflicted」再 `mergeAccepted`，所以斷言失敗，反例是 `[markReady, syncConflicted]`。實際上決策表的 `conflicts` 那一列會擋，eventPath 上的 guard 也驗過（`sConflict` 的 `mergeRefused` 是 consistent）。這正是 W-05 要補的：斷言檢查要把 guard 算進去。
2. **`lifecycle.user_cannot_finish`**：只用使用者能無條件發出的事件，14 個可達狀態裡有 6 個走不到 final（`status` 是 pushing、resultUnknown、abandonedPending，各配 `sync` 的兩個狀態）。這三個狀態本來就是等 push 的結果（environment 事件）或 fetch 的判定（service 事件），符合 RFC（23 §5 第 2、5 點），診斷本身也說是 information（11 §7.4、D296）。

## 5. 寫不成結構化內文的 Rule

6 條 Rule 裡 2 條有錨點以外的結構化內文，4 條只有文字和錨點：

| Rule | 結構化內文 | 寫不成的部分 |
| --- | --- | --- |
| 草稿是單向的（`rDraft`） | 權限錨點 `markReady`、不變式錨點（`status` 在 draft） | 「之後再寫入也不會回到草稿」靠 Lifecycle 的斷言 `readyNeverBackToDraft` 表達，Rule 本身沒有內文 |
| 核准規則（`rApprovals`） | Predicate `approvalsMet`、性質 `moreApprovalsKeepMet` | 分類、角色和「不同的人」的計數（§3 第 4 點） |
| 寫入讓核准作廢（`rInvalidate`） | 資料錨點 `write`、`resolveConflicts` | 事件改名詞（§3 第 2 點）；改目標分支的作廢沒有寫 |
| merge 前的限制（`rMerge`） | 條件錨點 `mergeAccepted`、`mergeRefused`，決策表 `mergeRestrictions`（hit policy first，9 個輸入，13 列，2 條 guard） | 一次回報全部（§3 第 3 點）；代碼只在 `why` |
| push 和結果不明（`rPush`） | 不變式錨點（`status` 在 resultUnknown） | 重試次數（S-01 的有限資料變數）；「重按 merge 不重新計算核准」只寫在文字和狀態的說明 |
| 放棄（`rAbandon`） | 權限錨點 `abandon` | 「建立者或有權限的人」要角色或帳號的量詞 |

決策表寫了實作的代碼裡 9 種限制（`merge.draft`、`merge.agent_token`、`merge.empty`、`merge.outside_workspace`、`merge.conflicts`、`merge.approvals`、`merge.review_threads`、`merge.impact_confirmations`、`merge.invalid_result`），加上已關閉、merge 進行中和結果不明三條狀態規則。沒有寫的代碼有 `merge.direction`、`merge.not_long_lived`、`merge.target_moving`、`merge.target_unreadable`、`merge.target_schema`、`merge.source_merged`、`merge.outside_conflict`、`merge.content_lost`、`merge.impact_finalizers`，以及 `merge.stopped`、`merge.fetch_failed`、`merge.push_failed` 這類執行時的錯誤；其中哪些算 22 §3 的限制、哪些是執行時的錯誤，沒有逐一查。

## 6. 給 W-05（guard 抽象）

- Lifecycle 1 個，連到帶 guard 的決策表 1 張（`mergeRestrictions`），guard 2 條（`mergeAccepted` 要 `allowed` 為 true，`mergeRefused` 要 false）。
- 斷言 7 條：可達性 `canMerge`、可恢復性 `canFinish`、轉移 `readyNeverBackToDraft`、`mergedIsFinal`、`abandonedIsFinal`、不變式 `noWriteWhileMerging` 都通過；`conflictBlocksMerge` 因為模型不含 guard 而失敗（§4 第 1 點）。這是 W-05 第一個真的例子：guard 算進來之後，這條斷言應該通過。
- guard 的組合數不大：決策表 9 個輸入裡 2 個是 Lifecycle 成員的狀態、1 個 Predicate、4 個布林、2 個整數（整數只看是否 `gt 0`）。開工前試寫看到的「eventPath 上的 guard 用那一步之前的狀態算、例子列 expected 欄的決策表輸出用走完之後的狀態算」這次沒有碰到，因為例子表的 expected 只放 `approvalsMet`，沒有放 `allowed`。
- 審查抓到的錯誤（結果不明時重按 merge 會再推同一個 commit，23 §5 第 5 點）在模型上是 `resultUnknown` 的自迴圈 `mergeAgain`；它不經過決策表，所以也沒有 guard。

## 7. 給 W-07（正規化覆蓋率）

- 分母：6 條 Rule，沒有一條是 `uiNotNeeded`（這一塊沒有畫面的 Rule）。有錨點以外結構化內文的是 2 條（`rApprovals` 的 Predicate、`rMerge` 的決策表）；照 W-07 已談的方向（決策表、公式、Predicate、Lifecycle 錨點都算），6 條全部有 Lifecycle 錨點或內文，正規化覆蓋率是 6/6。
- 6 條 Rule 的 statement 全部含阿拉伯數字，但都是引用（`23 §3 第 1 點`、`D132` 這類），不是業務數字。「只有錨點的 Rule，statement 有數字就提示」如果直接看數字，4 條只有錨點的 Rule 都會被提示；設計時要排除引用（例如括號裡的章節和 D 編號）。這是推論，W-07 設計時再定。
- 例子表 17 列都是 `source: requirement`；這一塊沒有 `derived` 的例子列。

## 8. 開工前試寫的觀察，這次的確認

handoff §1.2.1 列的觀察：

- eventPath 的 guard 和 expected 欄用不同時點的狀態：這次沒有碰到（§6）。
- Lifecycle 的模型不含 guard：確認（§4 第 1 點）。
- merge 一次回報全部沒過的限制，表只給一個結果：確認（§3 第 3 點）。
- 核准規則只能用兩個整數近似；push 重試次數接不到 Lifecycle：確認，重試次數這次沒有寫成名詞（§5）。
- 限制的代碼只能寫在 `why`：確認。
- 新看到的：G0 被 proxy 擋，而且 403 被分類成沒有寫入權限，沒有走到改推分支的退路（§2）、讀不到已 merge 變更集的衍生案例（§3 第 6 點）、事件不能改名詞讓核准作廢寫不出來（§3 第 2 點）、引用的數字會干擾 W-07 的提示（§7）。

## 9. 暫時的實例

暫時的實例、它的資料庫、金鑰和 Agent token 只在接手開發的雲端環境裡，沒有進任何 repo；環境回收時一起消失。照 D401，長期的實例在整份重寫之前再架，兩台不同時綁同一個 repo；長期的實例接手時要從 `specdesk-spec` 的 main 重新綁、重新 clone。

## 10. 已知的小問題

- `rInvalidate` 的 statement 寫「改目標分支也會讓核准和影響確認全部作廢（23 §3 第 6 點、D182）」，影響確認作廢的出處是 27 §3.1。這一塊之後可以重寫（D400 第 3 點），沒有為這一處另開變更集。
