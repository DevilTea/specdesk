# Slice A 第 2–3 階段的發現（對照最終 RFC 之前寫下）

## 工具輸出（不受我事先知道的東西影響）

v1 是照粗略想法字面寫的 `03-refined-literal.model.json`；輸出在 `out/a-03-refined-literal.check.json`、`out/a-03-refined-literal.lint.txt`。

| # | 來源 | 輸出 | 意思 |
| --- | --- | --- | --- |
| M1 | `define()` 警告 `DEAD_END_STATE`（defs/sync 和根）；lint `no-exit sync/conflicted`；assertion `conflictCanBeResolved` FAIL | 進入 conflicted 後沒有任何事件能離開 | 粗略想法同時寫「有衝突就擋下寫入」和「重新撰寫」，兩句照字面互相矛盾 |
| M2 | assertion `neverMergedWhileConflicted` FAIL，9 步反例 | commit 之後、push 之前目標分支又前進並產生衝突，照樣 merge 成功 | merge 進行中，定期同步和寫入要不要擋住，沒有寫 |
| M3 | assertion `mergeAttemptTerminates`（response，12 步內）FAIL | push 被拒 → 重新 fetch 可以無限循環 | 重試沒有上限 |
| M4 | assertion `canAbandonAnytime` FAIL（抽象版和 v1 都是） | 只有送審中可以放棄 | 「已放棄」從哪些狀態可以到，沒有寫 |
| M5 | lint `single-exit`：fetching、checking、committing | 這三步只有成功一種結果 | fetch 失敗、限制沒通過、commit 失敗各自怎麼辦，沒有寫 |
| M6 | enabled-event 表 | （送審, 衝突）可以按 merge，而且 merge 的同步步驟只有 syncClean 可用；（撰寫中, 衝突）可以送審；送審後 `write` 不可用 | 「同步狀態」和「merge 的同步步驟」是同一件事被寫了兩次；送審之後能不能再寫，沒有寫 |

## 靠建模者判斷才補上的（可能受污染，見 00 的聲明）

- Q1 「開啟」和「撰寫中」合併成一個狀態（v2）。
- Q3 送審之後要改：`reopen` 回到撰寫中，還是直接寫？核准會不會作廢？
- Q6 merge 進行中把 `targetAdvanced*` 和寫入擋住（v2 用 `targetTick` 自我迴圈表示）。
- Q7 push 的結果除了接受和拒絕，還有「失敗」和「結果不明」；v2 把結果不明放在 merging 底下的子狀態，當成很快會解掉的過渡。
- Q8 commit 這一步會不會失敗。
- Q9 merge 停下來後回到送審還是撰寫中，核准還算不算。

v2 的輸出在 `out/a-03-refined-v2.check.json`：`define()` 沒有警告；剩下的 FAIL 是 `mergeAttemptTerminates`（有限模型數不了重試次數，上限只能寫成條件事件 `pushRetryExhausted`，response 仍然不過）、`canAbandonAnytime`（merge 中途不能放棄，是刻意的）和我自己寫錯量詞的 `conflictCanBeResolved`（沒排除已放棄的變更集）。

## 順序上的誠實說明

錨定的 Rule（08）和產生的 Gherkin（09）是對照最終 RFC 之後，在 `07-final.model.json` 上做的，不是在 v2 上做的。
「先收斂、再對照」只涵蓋到 v2 和上面這份清單。
