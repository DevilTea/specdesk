# 2026-12-23 狀態模型的 prototype、獨立驗算和技術驗證

- 狀態：**研究紀錄，還在改**。設計是 [docs/rfc/research/state-model.md](../../rfc/research/state-model.md)（〔草案〕，D501–D503）；語意以那一份的 §1–§5 為準，這裡的程式和它不一致時，是程式要改。
- 這裡沒有產品程式，也沒有改產品的行為。產品的部分直接載入 repo 的 `packages/bedrock/src` 和 `src/platform/semantic/`。
- 程式寫得很密，是驗證用的，不要直接搬進產品。產品的實作照設計文件重寫，再拿這裡的驗算和固定檢查對照。

## 怎麼跑

從 repo root 執行，不用安裝相依。要 Node 24.11 以上（這裡用 24.18.0）：

```bash
sh docs/research/2026-12-23-state-model-spike/run.sh <檔案> [參數...]
```

例如：

```bash
sh docs/research/2026-12-23-state-model-spike/run.sh checks/subjects.mjs
SYS=1 sh docs/research/2026-12-23-state-model-spike/run.sh checks/fx.mjs
sh docs/research/2026-12-23-state-model-spike/run.sh compare/fuzz.mjs 1 100 6
```

`SYS=1` 給 D503 之前寫的固定檢查用：沒寫 `per` 的都當成整個系統一份，和當時的意思相同。

## 每一塊是什麼

| 資料夾 | 內容 |
| --- | --- |
| `engine/` | prototype 最新版。`model.mjs` 從規格推出「下一步」並回答五種主張，已經有 `per`；`search.mjs` 是不認得規格的狀態圖分析；`logic3.mjs` 三值求值；`flows.mjs` 找同一組的名詞；`pm.mjs` 接產品的求值器（選項 `pm: true`）；`examples.mjs`、`claims.mjs` 是文件 §17.1 的例子，`human.mjs`、`fmt.mjs` 產生中文說明和 JSON。`model-before-d503.mjs` 是 D503 之前的版本，只給 `product/` 的幾支舊腳本用 |
| `oracle/` | 獨立的驗算。另一個 agent 只看 `semantics.md`（設計文件 §1–§5.4 的文字）和 `format.md` 寫的，沒有看過 prototype。`oracle-check.mjs` 是手寫的題目，`fuzz.mjs` 是它自己的隨機檢查。**要保持獨立**：改它的人不要看 `engine/` |
| `compare/` | prototype 和驗算的隨機對照。`fuzz.mjs <從第幾份> <幾份> <最多印幾個不同>`；`gen.mjs` 是原本的產生器（一般的從 1 開始，專門的從 20001、25001、30001、35001、40001、45001、50001、55001、60001 開始），`gen-subjects.mjs` 在上面加主體、`per`、`creates`、漏寫；`gen-shared.mjs` 是很多個主體改同一份資料的專門一組（70001 開始）。`wrong-owner.mjs` 看作者寫錯屬於誰時，證據看不看得出來。`mutate-before-d503.py` 是上一版「放回 19 種錯」的產生方法，字串照上一版的引擎寫，要對著現在的 `model.mjs` 改過才能用 |
| `checks/` | 固定檢查，答案都是手推的。`subjects.mjs` 是主體和 `per` 的 26 題；`fx.mjs` 是第三次複查的 67 個；`ex.mjs` 是複查的例子；`checks.mjs` 是更早的 41 個；`rd/` 是第三次複查另外寫的八份小規格（`want.mjs` 記下照規則該回什麼、為什麼）；`newness.mjs <從> <幾份>` 是「是不是 PR 新造成的」 |
| `product/` | 技術驗證。`specs.mjs` 是把 `specdesk-spec`（`ef37316`）的五章改寫成操作和 31 條主張，`specs2.mjs` 是另外 7 條；`lifecycles/` 是那個 repo 的兩份 Lifecycle；`owners.mjs` 替七章寫上 `per`。腳本見下一張表 |
| `results/` | 結果檔。`before-*` 是 D503 之前的版本跑的 |

`product/` 的腳本：

| 腳本 | 做什麼 | 引擎 |
| --- | --- | --- |
| `claims38.mjs full\|none\|each` | 38 條主張在「全部寫明」「都沒寫」「漏寫一個」時各跑一次 | 新 |
| `no-data.mjs 40` | 不含資料的主張和 `bedrock/lifecycle` 比，共 1,218 條 | 新 |
| `same-evaluator.mjs <從> <幾份>` | prototype 自己的求值和產品的求值器，狀態圖要相同 | 舊 |
| `example-rows.mjs` | 引擎的一步和產品的例子列比 | 舊 |
| `break-lifecycle.mjs`、`break-specs.mjs` | 把 Lifecycle、改寫的規格一次改壞一處，看主張抓不抓得到 | 舊 |
| `text-only.mjs` | 條件或 `effect` 只有文字時，還剩幾條有結論 | 舊 |
| `perf.mjs` | 三個例子的時間 | 舊 |

## 已知的結果

- **38 條主張**（`results/claims38-*.txt`，產品的求值器）：全部寫明時，31 條是成立 28、不成立 3，另外 7 條都成立；都沒寫時，31 條剩 9 條有結論，7 條都沒有；漏寫一個時，31 條那五章跑 129 次有結論 83 次，另外兩章跑 17 次有結論 4 次。七章總共寫 24 個 `per`，另外兩條 `mustRun` 在 `each` 列主體。
- **不含資料的主張**：1,218 條和 `bedrock/lifecycle` 全部相同。
- **手寫的題目**：驗算 1,003 題全過；`checks/subjects.mjs` 在 prototype 自己的求值下 26 題全過，接產品的求值器時有 1 題不同（「initial 和 effect 都沒有：不知道」）：產品的條件只要讀到任何一個不知道的值，整個就是不知道，不會先看左邊。這是求值器的差別，不會說錯，只是比較多沒有查完。
- **隨機對照**（`results/compare-*.txt`）：D503 之後的規則只跑完編號 1–200，有 7 份不同，見下一節。上一版跑過 3,040 份，不同的 0 份。

## 哪些確認過跑得起來

2026-12-23 從全新的 clone（沒有 `node_modules`）、Node 24.18.0 跑過：

- `checks/` 全部，結果和下一節寫的相同；`oracle/oracle-check.mjs`，1,003 題全過。
- `compare/fuzz.mjs 1 12`；`compare/wrong-owner.mjs 1 40`（改了 47 處，都沒有遇到結論反過來的，所以還說明不了什麼）。
- `product/` 的 `claims38.mjs full`、`no-data.mjs 40`、`same-evaluator.mjs 1 20`、`example-rows.mjs`、`text-only.mjs`（跑到一半停掉）、`break-lifecycle.mjs`、`break-specs.mjs`。

沒有在這個位置跑過：`product/perf.mjs`、`oracle/fuzz.mjs`、`claims38.mjs` 的 `none` 和 `each`、`compare/gen-shared.mjs` 那一組、`compare/mutate-before-d503.py`。

## 還沒跟上 D503 的地方

照這個順序處理：

1. **先少放資料的錯**（編號 70、78、127、162、185）。prototype 把主張沒有直接讀到的資料當成不知道，就說成立，沒有查那些資料會不會不合型別。規則已經寫進設計文件 §6，`engine/model.mjs` 的 `check` 還沒有做。做法：每一個被省略、`effect` 可能算出不合型別的名詞，單獨跑一次（只放它、別的都當成不知道、當成整個系統一份），確定不會不合型別才用第一段的「成立」。做完要重跑 38 條，裡面有 21 條現在靠這一段。
2. **編號 206**：prototype 說確定走不到，驗算說有「數字的候選值」這項限定。說錯的話會擋錯 merge。
3. **編號 83**（兩邊對「哪些名詞要寫 `per`」不同）和 **176**（驗算的程式丟出錯誤）。
4. 重跑隨機對照，至少 2,000 份：一般的、九組專門的、`gen-shared.mjs` 那一組。機器夠的話調大 `CAP`（驗算的狀態上限）和 `LIMIT`（毫秒）。
5. 跑 `compare/wrong-owner.mjs`，份數要多，確認結論因為寫錯屬於誰而反過來時，證據都列出那個宣告。
6. 重做「放回錯誤」：上一版的 19 種，加上這一版的規則（`happens` 算到別的主體、沒寫 `per` 當成整個系統一份、不管 `effect` 只用 `initial`、不知道是哪一對卻當成確定、`each` 沒列主體也拿來說成立、不看放幾個主體的門檻、數字上限不列成限定）。
7. 更新設計文件 §7、§11、§13 的數字，拿掉文件開頭「進行中」的說明。

固定檢查裡，下面這些和檔案裡寫的答案不同，是預期的，因為規則換了，還沒有改檔案裡的答案：

- `checks/fx.mjs`：8 個。都是舊規則「看得出有好幾個主體就當成不知道」「只看一份」的題目。
- `checks/ex.mjs`：2 個，和 `fx.mjs` 的「用完次數就沒有路」相同：走不到現在可以是確定的不成立。
- `checks/rd/d6.mjs`、`d7.mjs`：4 個。`d6` 的兩題在 `SYS=1` 之下當成只有一個變更集；要寫上 `per`，答案應該是「不成立」和「成立」。`d7` 的兩題現在有結論了。
