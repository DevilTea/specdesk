# Slice A：和最終 RFC 的對照

「機械」＝工具輸出直接指出來（有檔案為證）；「過程」＝建模時被迫做選擇才會問到，沒有工具輸出；「沒有」＝模型幫不上。

| 之後補上的規則 | 會不會提早浮現 | 證據 |
| --- | --- | --- |
| D132、D145：「送審」沒有定義，改成草稿旗標；放棄的權限和時機 | 機械（問題）＋判斷（答案） | M4 `canAbandonAnytime` FAIL；M6 表格裡送審後 `write` 不可用。改成旗標而不是狀態，是設計判斷，工具不會建議 |
| D133：只擋衝突的資源，解衝突算寫入 | 機械 | M1：`DEAD_END_STATE`、`no-exit`、`conflictCanBeResolved` FAIL |
| D182：merge 期間的寫入鎖 | 機械（問題） | M2：9 步反例。寫入序號和目標世代是資料，模型沒有 |
| D183：non-fast-forward 重試有上限 | 機械（問題），修正無法驗證 | M3：response FAIL。加了上限之後同一條 assertion 仍然 FAIL，因為模型數不了次數 |
| D183：權限或保護的拒絕要停止、不重試 | 沒有機械訊號 | `pushing` 本來就有兩個出口，single-exit lint 不會提。要建模者自己列出結果種類 |
| D183：資料庫和 Git 不一致時以遠端為準、依 trailer 自動標成已 merge、本機 ref 重設、交易日誌補 commit | 沒有 | 模型沒有「兩份儲存不一致」和崩潰的概念；v2 完全沒有這些事件 |
| D216：merge commit 簽章，驗不過只是自稱已 merge | 沒有 | 偽造 trailer 是安全和資料問題 |
| D217：bot 身分是專案設定 | 沒有 | 純資料 |
| D218：解除「自稱已 merge」標記 | 機械 | `variants/pre-D218`：`define()` 直接警告 `DEAD_END_STATE @ defs/claim`，`claimCanBeLifted` FAIL。不用寫任何 assertion 就有警告 |
| D219：結果不明時可以放棄 | 機械，但有前提 | `variants/pre-D219`：`escapeHatch` FAIL（8 步反例）；`lib/escape.mjs` 不用寫 assertion 也列出 `merge=unknown` 是 STUCK。前提是「結果不明」被建成會停留的狀態；我自己的 v2 把它當過渡步驟，藏在 merging 底下，就沒有被標出來 |
| D221：改成相同內容不算衝突 | 沒有 | 條件的定義，寫在 Rule `R-conflict-unit` |
| D222：合併變更集的初始狀態 | 過程（推論，沒有執行） | FSM 只能有一個 `initial`；兩種建立方式要拆成兩個建立事件，各自指定目標狀態，那一格非填不可。這次沒有建合併變更集的模型 |
| D230：寫入衝突中的資源要帶 expectedRevision | 沒有 | 純資料，寫在 Rule `R-conflict-write`；模型只有（衝突中, 寫入）那一格 |
| 23 §5 第 5 點的落地判定 | 過程（狀態和格子）；條件本身沒有 | 模型把第一次 push 和重推分成 `pushing`、`repushing` 兩個狀態，「被明確拒絕」在兩邊去向不同（idle／unknown），和 RFC 一致。租約、祖先判斷、重新 clone 找不到 commit 都是資料條件 |

統計（15 列）：機械 5（D133、D182 的鎖、D183 的重試上限、D218、D219）；機械提出問題但答案靠判斷 1（D132／D145）；過程 2；沒有 7。

## 建模另外指出、在 RFC 裡用關鍵字找不到明文的地方（候選，未向 owner 確認）

1. merge 步驟 1 的 fetch 因為非認證的原因失敗（網路中斷）時，這次 merge 的結果是什麼。lint `single-exit mergeAttempt/fetching`（`out/a-07-final.lint.txt`）；`grep` docs/rfc、docs/plan 找不到。23 §7 只寫了定期 fetch 的暫時性錯誤。
2. D219 之後「已放棄」不再是終點：折疊視圖多出 `abandoned --> merged`（`out/a-fold.txt`），和 D132「開啟 → 已 merge／已放棄」的寫法不一致；目標分支一直停在 base 時，「已放棄、結果不明」的紀錄留到什麼時候也沒有寫。
3. 第一次跑最終模型時，`mergedNeverConflicted` FAIL：兩步反例（改目標產生衝突 → 遠端出現簽章驗得過的 merge commit）把草稿、衝突中、沒有核准的變更集標成已 merge（`out/a-07-final.first-run.check.json`）。RFC 的意思是資料庫比遠端舊時以遠端為準，所以是預期行為；值得確認的是資料庫沒有比較舊時（例如金鑰外洩）要不要另外標出來。
4. 和專案狀態合成之後（`out/cross.txt`）：認證在 merge 中途失效時 `pushAccepted` 仍然可用；封存後 `unverifiedMergeTrailerSeen` 仍然可用。兩個都是我的模型少寫了限制，RFC 的文字（封存停止 fetch、push 被明確拒絕算沒有落地）大致涵蓋，但沒有一處把「專案狀態 × merge 進行中」列成表。
