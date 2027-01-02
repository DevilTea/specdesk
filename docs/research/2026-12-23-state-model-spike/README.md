# 2026-12-23 狀態模型的 prototype、獨立驗算和技術驗證

- 狀態：**研究紀錄**。語意 2026-12-27 定案，在 RFC [17 狀態模型](../../rfc/domains/17-state-model.md)（D501–D503、D553–D563）；這裡的程式和它不一致時，是程式要改。已知不一致的有兩處，prototype 和驗算都還沒有照改：各自遞增的整數編號要算限定，現在只多寫一句（D559）；會變的整數和別的值比大小時，也要碰得到門檻才說成立，現在不看（D555 (10)）。第四批的對照是用舊的規則比的。設計過程在 [docs/rfc/research/state-model.md](../../rfc/research/state-model.md)，下面說的「設計文件」是指它，其中 §1–§6 在 17 章。產品怎麼做、怎麼驗收在 [docs/plan/state-model.md](../../plan/state-model.md)。
- 這裡沒有產品程式，也沒有改產品的行為。產品的部分直接載入 repo 的 `packages/bedrock/src` 和 `src/platform/semantic/`。
- **prototype 的引擎停在 `5ea171dea`，寫它的人不再改**。寫引擎的人在 2026-12-27 整理計數時，看到了驗算程式開頭大約兩百行；引擎沒有因此改過，第四批的對照在那之前就跑完了。之後的 `bedrock/transitions` 由另一個人寫，照 17 章，不看驗算的程式。
- 程式寫得很密，是驗證用的，不要直接搬進產品。產品的實作照設計文件重寫，再拿這裡的驗算和固定檢查對照。

## 怎麼跑

從 repo root 執行，不用安裝相依。要 Node 24.11 以上（用過 24.18.0 和 24.15.0）：

```bash
sh docs/research/2026-12-23-state-model-spike/run.sh <檔案> [參數...]
```

例如：

```bash
sh docs/research/2026-12-23-state-model-spike/run.sh checks/subjects.mjs
SYS=1 sh docs/research/2026-12-23-state-model-spike/run.sh checks/fx.mjs
GIVE=1 sh docs/research/2026-12-23-state-model-spike/run.sh compare/fuzz.mjs 1 100 6
```

`SYS=1` 給 D503 之前寫的固定檢查用：沒寫 `per` 的都當成整個系統一份，和當時的意思相同。

## 每一塊是什麼

| 資料夾 | 內容 |
| --- | --- |
| `engine/` | prototype 最新版。`model.mjs` 從規格推出「下一步」並回答五種主張，已經有 `per`；`search.mjs` 是不認得規格的狀態圖分析；`logic3.mjs` 三值求值；`flows.mjs` 找同一組的名詞；`pm.mjs` 接產品的求值器（選項 `pm: true`）；`examples.mjs`、`claims.mjs` 是文件 §17.1 的例子，`human.mjs`、`fmt.mjs` 產生中文說明和 JSON。`model-before-d503.mjs` 是 D503 之前的版本，只給 `product/` 的幾支舊腳本用 |
| `oracle/` | 獨立的驗算。另一個 agent 只看 `semantics.md`（設計文件 §1–§5.4 的文字，2026-12-27 加上 §6 的「哪些算相關」）和 `format.md` 寫的，沒有看過 prototype。`oracle-check.mjs` 是手寫的題目，`fuzz.mjs` 是它自己的隨機檢查。**要保持獨立**：改它的人不要看 `engine/` `oracle/plain.mjs` 不用驗算的程式，逐一列舉小規格來比。它比不了這些，所以這些地方對不對要靠固定題：文字的 `pattern`、`maxLength`（`GEN=text` 另外算，只有約 3% 說得出結論）、決策表（`GEN=many` 另外算）、`choices` 的限制、寫死的日期。 |
| `compare/` | prototype 和驗算的隨機對照。`fuzz.mjs <從第幾份> <幾份> <最多印幾個不同>`，**預設不把引擎算出來的範圍交給驗算**（數字試哪些、上下限、清單幾筆、主體幾個、時間一格多長），交了就抓不到兩邊一起錯的（D566）；`GIVE=1` 全部交，`GIVE=numbers,caps` 只交列出來的（`give.mjs`），輸出的第一行寫有沒有交。2026-12-28 以前的結果檔都是交了的（`compare-own-values` 的甲只有數字沒交），要重現就加 `GIVE=1`；`mutate.mjs` 照舊預設交。驗算要會自己決定範圍才能不交，`oracle/` 現在這一版還不會（沒有給 `size`、`tickSeconds` 會丟出例外），遇到時工具會停下來；`gen.mjs` 是原本的產生器（一般的從 1 開始，專門的從 20001、25001、30001、35001、40001、45001、50001、55001、60001 開始），`gen-subjects.mjs` 在上面加主體、`per`、`creates`、漏寫；`gen-shared.mjs` 是很多個主體改同一份資料的專門一組（70001 開始）。`wrong-owner.mjs` 看作者寫錯屬於誰時，證據看不看得出來。`gen-focus.mjs` 是 80001 起每 1000 個一組的專門規格：80 新規則、81–90 上次隨機沒抓到的 10 種錯各一組、91 要建立的主體已經有了、92 第二輪定案、93 第三輪定案、94 帳號只有兩個值、95 第四輪定案、96 別的主體會超出型別、97 看不到效果的步驟和帳號會建立完、98 用得完的 `fresh`、99 別的主體的期限和做法、196 有期限而主張不讀時間、197 一開始的編號、198 整數編號的上下限、199 帳號輪流做（後面這幾組的編號是 396001、397001、398001、399001，加 200000 是另一批）；280001–295000 是同樣幾組的另一批規格；100001 起是舊的規格（編號減 100000）加上新的寫法，舊的編號產生的規格不變。`mutate.mjs <編號\|all> [check\|fixed]` 把 114 種已知的錯逐一放回引擎，看第幾份抓到（34–42 是 2026-12-27 定案的新規則，43–46 是第二輪、47–50 是第三輪定案的，51–55 是對照找到的，56–77 是第四輪定案的，其中 66、68、69、71、77 是照著改時找到的；78–85 是查沒看過的編號時找到的；86–113 是第三批之後的；隨機抓不到、只有固定檢查抓得到的見「已知的結果」）；改了 `model.mjs` 之後先用 `check` 確認字串還對得上。`diff.mjs <從> <幾份> <改壞的引擎>` 不問驗算，比兩個引擎的結論；`diff.mjs`、`fuzz.mjs` 的第一個參數也可以是逗號分開的編號；`fuzz.mjs` 每次都印出「沒有問或沒有印」的各有幾份，`LATE=1` 只問規格有期限、主張不讀時間的，`VARY=within` 或 `VARY=name` 改掉一處再比，用來確認差別的原因；`unsure.mjs <編號\|結果資料夾>` 把引擎有結論、驗算沒有確認的（`fuzz.mjs` 印「？」的）換幾種做法再問一次；`fuzz.mjs` 前面加 `KIND=eventually` 只跑一種主張；`duties.mjs <編號>` 用幾行印出一份規格的資料、操作和保證；`finite.mjs <編號>` 把主體換成 1、2、3 個再問兩邊，沒有時間上限；`one.mjs <編號>` 看一份的結論、反例和證據，`dump.mjs <編號>` 印出規格。`shrink.mjs <編號>` 把一份不同縮到最小（要給 `OUT`，寫出縮小後的規格）；`only.mjs` 是照 §6 文字另外寫的「只放相關的」；`bare.mjs` 拿掉沒有人讀的參數和欄位。`sweep.mjs` 分段跑 `fuzz.mjs`；`cases/` 是對照留下的六題的最小規格、93928 的兩個變化，和第四輪補問的 80143。 |
| `formal/` | 4a 的正式對照：同一份規格各問產品引擎和驗算。`parallel.sh <輸出資料夾> <種子檔>` 分段跑、可以接著跑，`summary.mjs` 分類，`counts.mjs` 數每一種寫法，`show.mjs <編號>` 看一份，`brief.mjs` 印成短句，`mutate.mjs` 把錯放回引擎的複本。兩邊問的都是 `spec.mjs` 換完的那一份。結果在 `results/formal/` |
| `checks/` | 固定檢查，答案都是手推的。`subjects.mjs` 是主體和 `per` 的 26 題；`fx.mjs` 是第三次複查的 67 個；`ex.mjs` 是複查的例子；`checks.mjs` 是更早的 41 個；`rd/` 是第三次複查另外寫的八份小規格（`want.mjs` 記下照規則該回什麼、為什麼）；`newness.mjs <從> <幾份>` 是「是不是 PR 新造成的」。2026-12-27 加的：`omitted.mjs`（省略的資料會不會讓「成立」說錯）、`creator.mjs`（主體要先有人建立）、`others-lose.mjs`（別的主體走到不知道會變成什麼）、`creates-named.mjs`（建立用名詞指出來的主體）、`oracle-gaps.mjs`（驗算在三輪定案之前沒跟上的 10 個最小例子，現在兩邊全對）、`touch-irrelevant.mjs`（碰到和主張無關的名詞）、`others-over.mjs`（別的主體做有保證的事會超出型別）、`others-skip.mjs`（看不到效果的步驟、`fresh` 用完）、`when-exists.mjs`（`whenExists` 和建立主體的五種寫法檢查）、`second-round.mjs`、`happens-off.mjs`（第二輪定案的每一條）、`fourth-round.mjs`（第四輪定案和補問的十四題；驗算有 3 題是沒有查完，因為只放有限個主體）、`third-round.mjs`（第三輪定案：時間被期限擋住時沒有人做事、看到不知道就不確定、少放一個主體時的門檻、證據列出做不完的保證）、`fresh-values.mjs`（`fresh` 要和哪些值不同）、`int-bounds.mjs`（整數編號的上下限；3 題太保守）、`issued.mjs`（一開始的編號算以前挑過的；驗算有 5 題沒有查完）、`deadline.mjs`（主張和時間無關時的期限）、`relevant.mjs <從> <幾份>`（引擎的「只放相關的」和 `only.mjs` 照文字另外寫的要相同） |
| `product/` | 技術驗證。規格內容來自公開的 repo `DevilTea/specdesk-spec`，commit `ef37316`。`specs.mjs` 是把其中五章改寫成操作和 31 條主張，`specs2.mjs` 是另外 7 條；`lifecycles/` 是那個 repo 的兩份 Lifecycle；`owners.mjs` 替七章寫上 `per`。腳本見下一張表 |
| `results/` | 結果檔。`*-2026-12-27.txt` 和 `claims38-*` 是最後的引擎跑的；`compare-1.txt`、`compare-101.txt` 是修之前的；`before-*` 是 D503 之前的版本跑的 |

`product/` 的腳本：

| 腳本 | 做什麼 | 引擎 |
| --- | --- | --- |
| `claims38.mjs full\|none\|each` | 38 條主張在「全部寫明」「都沒寫」「漏寫一個」時各跑一次 | 新 |
| `claims38-batches.mjs <輸出的 .jsonl>` | 把 38 條主張寫成驗算的輸入，一行一條，合成的 Lifecycle 也轉好；遇到還沒轉的 `routes`、`emits` 會停下來 | 只產生輸入 |
| `no-data.mjs 40` | 不含資料的主張和 `bedrock/lifecycle` 比，共 1,218 條 | 新 |
| `same-evaluator.mjs <從> <幾份>` | prototype 自己的求值和產品的求值器，結論和狀態圖要相同 | 新（2026-12-27 之前是舊的） |
| `example-rows.mjs` | 引擎的一步和產品的例子列比 | 舊 |
| `break-lifecycle.mjs`、`break-specs.mjs` | 把 Lifecycle、改寫的規格一次改壞一處，看主張抓不抓得到 | 舊 |
| `text-only.mjs` | 條件或 `effect` 只有文字時，還剩幾條有結論 | 舊 |
| `measure.mjs` | 設計文件 §7 的時間和狀態數 | 新 |
| `perf.mjs` | 三個例子的時間，D503 之前的版本 | 舊 |

## 已知的結果

- **38 條主張**（`results/claims38-*.txt`，產品的求值器）：全部寫明時，31 條是成立 28、不成立 3，另外 7 條都成立；都沒寫時，31 條剩 6 條有結論，7 條都沒有；漏寫一個時，31 條那五章跑 129 次有結論 72 次，另外兩章跑 17 次有結論 1 次。七章總共寫 24 個 `per`，另外兩條 `mustRun` 在 `each` 列主體。
- **不含資料的主張**：1,218 條和 `bedrock/lifecycle` 全部相同。
- **兩種求值**（`results/same-evaluator-2026-12-27.txt`，併入 `main` 之後，沒有用過的 6501–7020）：520 份結論全部相同，14 份只有不確定的步驟不同。D503 之前的舊引擎在這一段有 4 份不同，那個引擎不會進產品，沒有查原因。
- **每一種寫法比過幾份**（`results/features-2026-12-27.txt`）：第四批全部 6,145 份，數和主張有關、兩邊都有結論的份數。RFC 17 章 §7 的清單照它，說明在設計文件 §13。計數程式在 `docs/state-model-oracle-4a` 分支的 `622c648ba`（`oracle/feat.mjs`），還沒進 `main`，之後另外進來；在那之前從那個分支拿。
- **手寫的題目**：`checks/subjects.mjs` 在 prototype 自己的求值下 26 題全過，接產品的求值器時有 1 題不同（「initial 和 effect 都沒有：不知道」）：產品的條件只要讀到任何一個不知道的值，整個就是不知道，不會先看左邊。這是求值器的差別，不會說錯，只是比較多沒有查完。
- **隨機對照**：四批沒看過的。前三批各 9,000 份：第一批（`compare-unseen-*`，引擎 `b8b44ab9d`）結論相反 0，縮小 3853 時找到錯；第二批（`compare-unseen2-*`，`587c68d8e`）結論相反 2；第三批（`compare-unseen3-*`，`92c92054c`）當時說結論相反 0，其實工具略過了一種規格，補跑找到 5063。**第四批**（`compare-unseen4-*`，引擎 `5ea171dea`、驗算 `c2d1480b9`）6,145 份，結論相反 0，不同 7，漏報 45，通過了標準。前三批補跑和沒有確認的逐份再問在 `compare-late-2026-12-27.txt`。開發時用的 17,350 份在 `compare-round4-*`（`b8b44ab9d`）。原因在設計文件 §13，最小的例子在 `compare/cases/`。`compare-round3-*` 是三輪定案之後的，`compare-2026-12-27.txt` 是定案之前的。
- **引擎自己找到的錯**：第三批之後六個，都會說錯，每一個怎麼找到的在設計文件 §13 的表。三個是照新規則改或照複查提的題目時自己查到的（文字比先後的 `fresh`、沒讀時間時無限多個主體的期限、整數編號的上下限），三個是對照找到的（399868、96748、5063）。
- **寫錯屬於誰**（`results/wrong-owner-2026-12-27.txt`）：換了 4,743 次，結論反過來 44 次，證據都列出那個宣告。
- **時間和狀態數**（`results/measure-2026-12-27.txt`）：見設計文件 §7。
- **放回錯誤**（`results/mutate-round6-2026-12-27.txt`）：114 種，隨機抓到 105 種（71、92、95 要換另一組）；60、67、72、79、88、94、97、99 由固定檢查抓到；82 單獨放回抓不到，因為後來加的 103 那條規則已經擋住同樣的情況。原因在設計文件 §13。`mutate-round5-*` 是第三批時的 86 種，`mutate-round4-*` 是第四輪的 78 種，`mutate-round3-*` 是三輪定案之後的 56 種，`mutate-2026-12-27.txt`、`mutate-focus-2026-12-27.txt` 是定案之前的 34 種。

重跑對照（兩個程序，結果一段一個檔，中斷了用同一個指令接著跑；第一批大約一小時，專門的各組一兩分鐘）：

```bash
cd docs/research/2026-12-23-state-model-spike
GIVE=1 node compare/sweep.mjs /tmp/sweep 1:2000,80001:1000,91001:1000,92001:1000,93001:1000,94001:1000,81001:300,70001:300,20001:100,100001:1000 50
```

逗號分開的是「從第幾份:幾份」，上面只列一部分，全部的組在結果檔。只看一份用 `run.sh compare/fuzz.mjs <編號> 1 5`，前面加 `MISS=1` 才印漏報；問一份存成檔的規格，前面加 `BATCH=<檔案>`，編號只用來決定主張的種類和清單幾筆。

## 哪些確認過跑得起來

2026-12-23 從全新的 clone（沒有 `node_modules`）、Node 24.18.0 跑過：

- `checks/` 全部，結果和下一節寫的相同；`oracle/oracle-check.mjs`，1,003 題全過。
- `compare/fuzz.mjs 1 12`；`compare/wrong-owner.mjs 1 40`（改了 47 處，都沒有遇到結論反過來的，所以還說明不了什麼）。
- `product/` 的 `claims38.mjs full`、`no-data.mjs 40`、`same-evaluator.mjs 1 20`、`example-rows.mjs`、`text-only.mjs`（跑到一半停掉）、`break-lifecycle.mjs`、`break-specs.mjs`。

2026-12-27 在 Node 24.15.0（macOS）重跑：`checks/` 全部、`product/measure.mjs`、`oracle/oracle-check.mjs`、`claims38.mjs` 的三種、`no-data.mjs 40`、`compare/` 的 `fuzz.mjs`、`sweep.mjs`、`unsure.mjs`、`wrong-owner.mjs`、`mutate.mjs`。最後的引擎和驗算（`5ea171dea`、`c2d1480b9`）沒有重跑的：`measure.mjs`、`wrong-owner.mjs`。

沒有在這個位置跑過：`product/perf.mjs`、`oracle/fuzz.mjs`。

## 還沒做完的地方

第四批通過了事先定的標準（設計文件 §13）。引擎定在 `5ea171dea`，驗算定在 `c2d1480b9`。

看過、不能再拿來判斷的編號：1–5000 裡跑過的各段、5001–6000、結果檔列的各組、四批沒看過的（指令在各自的結果檔或設計文件），6501–7020（只比過兩種求值，沒有問驗算），和開發時用的 95001–100000、199001、295001–296000、396001–400000、799001、884001、887001、892001、893001、895001–900000。要再換一批，先和這些核對沒有重複；第四批和 `compare-own-values-2026-12-28.txt` 都沒有用到、可以接著用的有 7021、9141、105341、299361、480841、491841、498701、499361、597461、598501、599661。

正式對照（`formal/`）用過的編號在 `results/formal/step2-pilot.txt` 和 `step3-seeds.txt`，要換新的一批先用 `formal/unused.mjs` 確認沒有重複；`s`、`d` 兩組另外用過 1–60，`x` 用過 1–300，`m` 用過 1–168；第 2 輪要用的先寫在 `step6-seeds.txt`。

驗算不支援 `uuid`、小數和金額的參數。

已知、不會說錯的限制：

- 「主體個數碰不碰得到門檻」是用多放一個主體再問一次的方式對照的（`fuzz.mjs`），引擎比文字嚴，會多一些漏報。
- 反例的圈靠「一直建立新的主體」時，驗算放的個數固定，重放不了，`fuzz.mjs` 另外算一類（84023、70112）。
- 一次呼叫有好幾個可能的結果，不管哪一個都會讓主張成立或不成立時，引擎照樣當成不確定，回沒有查完（853、1676、1911）。

固定檢查裡，下面這些和檔案裡寫的答案不同，是預期的，因為規則換了，還沒有改檔案裡的答案：

- `checks/fx.mjs`：8 個。都是舊規則「看得出有好幾個主體就當成不知道」「只看一份」的題目。
- `checks/ex.mjs`：2 個，和 `fx.mjs` 的「用完次數就沒有路」相同：走不到現在可以是確定的不成立。
- `checks/subjects.mjs`：1 個，產品求值器的差別，見「已知的結果」。
- `checks/rd/d6.mjs`、`d7.mjs`：4 個。`d6` 的兩題在 `SYS=1` 之下當成只有一個變更集；要寫上 `per`，答案應該是「不成立」和「成立」。`d7` 的兩題現在有結論了。
