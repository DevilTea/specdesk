# 狀態模型 4a 正式對照的結果

**第 1 輪沒有通過**（2027-01-01；引擎和驗算都是 `64f447d9f`）。

- 結論相反 1 份（d3075）：引擎說成立，正確答案是不成立。通過的條件是 0 份。
- 另外兩類引擎答錯，驗算都沒有結論，所以不算在「結論相反」裡，是逐份看才發現的（g798155；g699106 等 6 份）。規格和正確答案在 [step3-findings.txt](step3-findings.txt)。
- 引擎修正之後，用 [step3-seeds.txt](step3-seeds.txt) 同一批種子重跑，再加一批新的。在那之前，[step4-counts.txt](step4-counts.txt) 的寫法一種都不能放進 `COMPARED`。

| 檔案 | 內容 |
|---|---|
| `step1-real.txt`、`step1-cases.txt` | 31 條真實的主張、`compare/cases/`，確認轉換沒有改變意思 |
| `step2-pilot.txt` | 試跑 318 份 |
| `step3-seeds.txt` | 正式跑的種子和條件，開跑之前寫下 |
| `step3-result.txt`、`step3-rows.tsv.gz` | 6,940 份的分類，和每一份的結論 |
| `step3-findings.txt` | 找到的不同，照 17 章誰對 |
| `step4-counts.txt` | 每一種寫法比過幾份 |
| `step5-one-sided.txt` | 引擎有結論、驗算沒有的，逐份看過的結果；層級不同的原因 |
| `step6-seeds.txt` | 第 2 輪的種子，引擎修正之前寫下 |
| `step7-mutants.txt` | 把錯放回引擎的複本，題目抓不抓得到 |

**每一輪都要看**：引擎有確定的結論、驗算沒有結論的那些（`summary.mjs` 的「只有引擎有結論」）。這一種抓不到結論相反，第 1 輪漏過兩類錯。
