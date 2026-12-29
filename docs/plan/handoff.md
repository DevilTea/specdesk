# 交接：specdesk 的開發現況（2026-12-12）

這份文件給之後接手 specdesk 開發的環境讀。接手的環境每次都是全新 clone，只讀得到 GitHub 上的 repo，所以這裡把只存在於先前開發 session（本機的專案記憶和對話）裡、接手又需要的事寫下來。

權威來源的順序不變：[AGENTS.md](../../AGENTS.md) → [RFC](../rfc/README.md)（只有〔共識〕〔推得〕是定案）→ [計畫](phase-1.md)。這份文件和它們衝突時，以它們為準；這份文件只描述狀態和做法（2026-12-12 寫成，之後每個工作項目 merge 時更新 §1 到 §3），不新增任何決定。

## 1. 現況

### 1.1 整體

- 第 0 階段已完成（[phase-0.md](phase-0.md)），只剩 issue #64 的手動驗證（需要 gitlab.com、GHES、Linux 環境）。
- 第 1 階段：原本的 P1 項目做完一部分後暫停，先做「恢復第 1 階段之前」的工作（D320，phase-1.md 的「恢復第 1 階段之前」一節）：
  - W-01、W-02、W-04（bedrock 合併、測試最佳化、supply-chain 設定）：完成。
  - F（基礎重構，F-00 到 F-06）：完成，PR #122–#130。
  - W-03（結構化內文）：完成（W-03j 是最後一項，2026-12-14），見下一節。
  - W-06（提早寫一小塊 specdesk 自己的規格，D397）：完成（2026-12-14），`specdesk-spec` main `9f6aec4`，紀錄在 [w06-record.md](w06-record.md)。
  - W-07（正規化覆蓋率，D398）：完成（2026-12-14，#171）。
  - W-05（guard 抽象，D396、D405）：完成（2026-12-15，#173），見 §1.2.2。
  - W-08（數值片段和沒有標示的數字，D413）：完成（2026-12-15，#175），見 §1.2.3。
  - S-01（檢查能力的 spike）：完成（2026-12-15，#178），[報告](../research/2026-12-15-s01-checking-capability-spike/README.md)；結論 owner 在 2026-12-15 照建議決定，記成 D416–D420，見 §1.2.4。
  - Lifecycle 檢查和公式證明的上限改成平台設定（D421）：完成（2026-12-15），見 §1.2.5。
  - P1-33（跨模型的 guard 檢查，D263）：完成（2026-12-15，#181），見 §1.2.6。owner 在 2026-12-15 指定先做這一項。
  - P1-24（Lifecycle 在 Impact 裡的行為差異，D243、D323）：完成（2026-12-15，#182），見 §1.2.7。owner 在 2026-12-15 指定做這一項。
  - P1-29（MCP 工具清單和 skill 內容）其餘的部分：完成（2026-12-15，#183），見 §1.2.8。owner 在 2026-12-15 指定做這一項。
  - P1-28（權限的內容分類）：完成（2026-12-15，#184），見 §1.2.9；Workspace 設定的留言錨點除外（§1.3）。owner 在 2026-12-15 指定做這一項。
  - P1-27（協作的 Workbench 畫面）：這一列點名的畫面都做完了（2026-12-16；owner 在 2026-12-15 指定做這一項）。變更集頁的留言串（#185）、Impact 和影響確認（#186）、收件匣（#187）、寫訊息時挑提及對象（#189）、主題和範例資料的面板（#190）、變更集頁的 `readiness`（#192，owner 在 2026-12-16 選定「按檢查才讀」）；沒有做的和沒有驗證的見 §1.2.10。
  - P1-02（spec-tool 回歸基準）：完成（2026-12-16），見 §1.2.11。owner 在 2026-12-16 指定做這一項。
  - P1-31（結束條件 1–3 的端到端驗收）：完成（2026-12-16），見 §1.2.12，[驗收報告](p1-31-acceptance.md)。owner 在 2026-12-16 指定做這一項。第 1 階段的 P1 項目全部做完；結束條件「全部情境在 CI 通過」以這個 PR 的 CI 為準。
- P1-31 之後的實作（§2.1 第 11 點，不屬於第 1 階段的工作項目；owner 在 2026-12-16 指定開始）：D423（範圍外公式的已知矛盾擋交接）、D425（Agent 讀得到的檢查結果）、D427（兩個固定的 Lifecycle 上限跟著設定走）、D429（狀態謂詞 `enabled`、`deadEnd` 照 guard 判斷）完成（2026-12-16），見 §1.2.13。
- 規格內容循序漸進好讀（D435–D440，owner 在 2026-12-16 指定）：完成（2026-12-17，#209–#221），見 §1.2.16。
- 長期的實例：owner 架在自己的 homelab 上（D441，2026-12-16），見 §1.2.17。
- 變更集頁的審查畫面（owner 在 2026-12-17 指定）：第一輪 #232、#233 完成；第二輪的版面、分層和操作順序記成 D449，2026-12-17 分 PR 做完（#234–#240），見 §1.2.18。
- 2026-12-17 owner 選定先在 homelab 試寫 specdesk 自己的規格的一個領域，第 2 階段同時只做設計（§2.1 第 14 點）：試寫已經做完，之後接著把 RFC 轉移進 `specdesk-spec`（第 15 點）。現在的下一步見 §2.1 第 16 點。
- 試寫 token 這一塊（2026-12-17）：變更集已標成可以審查，D450、D451 (7) 的修正同一天補進同一個變更集（寫入 7–9）；結果和卡住的地方見 [trywrite-record.md](trywrite-record.md)。同一天 owner 決定了試寫碰到的七個設計題（D451）：第 1、3 題排進第 2 階段的設計（P2-15、P2-16；2026-12-18 D473 改排進 phase-1「之後的工作」的「建模擴充」），第 6 題的報告改動排進 phase-1「之後的工作」，其餘是 skill 的指引或照舊。第 6 題同一天實作（#247）：覆蓋報告每條 Rule 帶 `strongestLevel`、摘要帶 `byLevel`，Workbench 的追溯矩陣和 `get_coverage` 顯示兩者；交接（`get_implementation_context`）只在 Rule 的項目帶 `strongestLevel`，不帶依最強層級的摘要。
- 2026-12-17 到 2026-12-18（UTC）的修正，都是 homelab 審查和規格轉移時發現的：#253「改了什麼」列出只改了例子列的 Scenario；#254 影響確認面板的標題、例子列名稱和文案；#257 頁首的狀態標籤在核准規則滿足時寫「符合核准規則」；#259 MCP 工具描述補上照 RFC 的行為。
- 2026-12-17 到 2026-12-18 owner 在對話中決定的事（D452–D462）都只改了文件。要寫程式的部分排在 phase-1「之後的工作」，也各開了 Issue，到 2026-12-19 都還開著：
  - 規格轉移（D452、D456）：D456 (1) 的「已轉移」標示和凍結檢查、D456 (3) 和 D462 的寫入被拒計數表是 Issue #267。
  - 寫規格時碰到的 RFC 問題（D453、D454）：都寫進了 RFC。
  - Issue #251 的三點（D455）：第 (1) 點的範例目標、命中和斷言是 Issue #266。
  - 規格大綱與 Feature 頁（D457、D460）：Issue #268。
  - 取用規格材料（D458、D461）：Issue #269。
  - `readiness` 標出 base 上就有的項目（D459）：Issue #263。
  - Decision 種類的表單（Issue #264）、讀取工具統一收 `at`（Issue #265）：owner 2026-12-17 在對話中選定做法（B2 a、B3 a'），原文記在 Issue 裡，沒有記成 D 編號。#265 的 Issue 寫明 24 §1（D165）把工具的名稱和參數留給實作決定，所以不算 RFC 的契約變更。這兩項 phase-1 還沒有列，Issue 寫明做的 PR 要一併加上。
- 建模擴充和問題的分級（D463–D473，2026-12-18，#274）：只改了文件，實作排在 #263–#269 之後，見 §1.2.21。
- 2026-12-19 owner 在對話中決定的事：D474（specdesk 的定位，寫進 [RFC README](../rfc/README.md)「定位」）和 D475（拿掉核心的 Partition，前台、後台改成第 2 階段 UI 模組的「應用」；取用材料的前後台範圍從畫面和 API 推）。都只改了文件；D475 要寫程式的部分排在 phase-1「之後的工作」，在 #269 之後、建模擴充之前（§2.1 第 16 點）。
- **2026-12-26：0.2.0 收尾，現況和下一步見 §1.2.23。**
- 2026-12-23 的停點見 §1.2.22：建模擴充第 7 步完成，補格式做到組 0a-2a 和 1b，狀態模型在照技術驗證的結果改設計。
- 各項目的狀態以 [phase-1.md](phase-1.md) 表格的「狀態」欄為準，每個 PR merge 後更新。

### 1.2 W-03 的進度

照 D364 的順序單線進行：

| 項目 | 狀態 | PR | 決定 |
| --- | --- | --- | --- |
| W-03r、W-03a | 完成 | #132、#131 | D354–D368 |
| W-03b1 | 完成 | #133 | D369、D370 |
| W-03c1 | 完成 | #134 | D371 |
| W-03c2 | 完成 | #135 | D372、D373 |
| W-03d | 完成 | #136 | D374–D376 |
| W-03e | 完成 | #137 | D377、D378 |
| W-03f | 完成 | #138 | D379–D382 |
| W-03g1 | 完成 | #139 | D383–D386 |
| W-03h1 | 完成 | #143、#146 | D387–D394 |
| W-03b2 | 完成 | #147 | D395 |
| W-03b3 | 完成 | #151 | D409（判讀七項，2026-12-14 確認） |
| W-03g2 | 完成 | #155 | 沒有新的 D 編號；判讀等 owner 整批確認（§3） |
| W-03h2 | 完成 | #158 | D410；其餘判讀等 owner 整批確認（§3） |
| W-03h3 | 完成 | #161 | 沒有新的 D 編號；判讀等 owner 確認，另有一題要 owner 決定（§3） |
| W-03i1 | 完成 | #164 | 沒有新的 D 編號；判讀等 owner 確認，另有一題要 owner 決定（§3） |
| W-03i2 | 完成 | #166 | 沒有新的 D 編號；判讀等 owner 確認（§3） |
| W-03j | 完成 | #168 | 沒有新的 D 編號；判讀等 owner 確認（§3） |

W-03g1（2026-12-12 merge）做了：

- invariant 錨點的 `predicate`：寫入時拒絕、validate（不存在或種類不對擋 merge，已刪除只警告）、MCP 寫名稱存 ID。
- 「例子表都成立」（D327、D355）：範圍是落在錨定處的列（`eventPath` 經過的每個快照、狀態欄），加上依 `demonstrates` 進來、在錨點所在 member 上位置未知的列；事件錨點只看 `eventPath`，狀態欄的列依 `demonstrates` 進來（D385）。
- 覆蓋：D279 的第 2 個條件換成「例子都成立，而且 Predicate 和它的依賴上沒有已知矛盾」；Predicate 已軟刪除時不算依據（D384）；預算沒檢查完時是檢查沒有完成；範圍是空時算未完成。
- 邊界覆蓋只列成資訊；證據帶 kind、level、claim、assumptions；Scenario 新增「例子表一致」的檢查標示；證據層級只算列真正求值到的定義。
- Impact：錨點的 Predicate 和依賴改了時，持有錨點的 Rule 和範圍內的列受影響（D383）；Scenario 的 `eventPath`、`demonstrates`、例子表的欄改了時，每一列受影響。
- 一處只能有一個 invariant 錨點，多個條件用 `all` 合併（D386）。

W-03g1 沒做、留給後面的項目：`assume` 和抽樣、PBT（W-03g2）；交接的 readiness（W-03h1，要把 `computeCoverage().findings` 裡的「範圍是空的未完成」和邊界資訊併進來）。

W-03h1（2026-12-13 merge）做了：

- Implementation Context（18 §2）：來源是長期分支，或開啟中的變更集當預覽（標明「未核准」）；範圍是 Feature、Rule、Scenario 或 Lifecycle。展開照 D336、D389；`constrains` 加進來的 Rule 所屬的 Feature 只列參照。
- `pinned`：每個節點、每一列例子（D357）、動機 Story 和列出的範例資料各一筆 digest；`contextId` 是來源、範圍、節點清單和 digest 的雜湊。帶著之前的 `contextId` 再讀，內容或節點清單不同時標成過期，給之前的 `gitCommit` 時列出差別（D281）。
- `readiness`：已知矛盾（unique 和 deny-overrides 下的矛盾，D392；決策表本身的 guard，D388）、失效的關聯、merge 本來就會擋的其他驗證錯誤（`validationError`，D393）、開著的阻擋性留言串進 `blocking`；未完成、檢查沒有完成、沒有依據的 Rule 進 `advisory`。`computeCoverage().findings` 的「範圍是空的未完成」和邊界資訊已經併進來。
- 留言串和 Decision：算開在長期分支內容上的、已經 merge 而且來源包含那次 merge 的變更集的（D394），以及來源變更集自己的；被放棄的、別的還開著的不算（D387、D391）。
- 介面：`GET /api/projects/:slug/handoff`、`GET /api/projects/:slug/handoff/node?uri=…`，MCP 的 `get_implementation_context`（分頁；2026-12-19 起改名為 `get_spec_materials`，可以用 `materials` 只拿幾類材料，D461、#269）。設定中、未初始化的專案拒絕讀取（29 §8）。

W-03h1 沒做、留給後面的項目：tag 當來源（D390，第 6 階段）；Lifecycle 的內容（`lifecycles[]`）、Lifecycle 自己的診斷、定義沿依賴遞移展開和它們的 pin（W-03h3）；Decision 的種類和豁免（W-03h2）；「覆蓋缺口是否擋 G2」的 Workspace 設定還不存在，照預設不擋；從長期分支匯出 Gherkin（11 §2 提到「等交接需要讀 Git 物件時一起做」）不在 W-03h1 的驗收裡，沒有做。

W-03b2（2026-12-13 merge）做了：

- `bedrock/expression` 的 `proveExpression(handle, claim, { limits? })`：主張有 `always`、`never`、`range`、`defined` 四種，都用名稱指到定義裡的公式或 Predicate，可以加 `assume`；結果是 `proved`、`counterexample`（附一組輸入，回傳前用 `evaluateExpression` 重算過）或 `incomplete`（附 `reason` 和用到的 `method`）。另外公開 `analyzeExpressionRanges(handle)`，回傳區間分析算出的每個公式、Predicate 的範圍。
- 兩種方法依序嘗試：區間分析（sound，只能證明）；線性整數算術（值換成格點上的整數，simplex 加分支定界，求主張的否定有沒有解）。list 有 `maxItems` 時展開成每一筆各一組變數；兩個隨輸入改變的值相乘、除以隨輸入改變的值、沒有 `maxItems` 的 list 回報沒有完成（`nonlinear`、`unbounded-list`）。不隨輸入改變的 `min`、`max` 直接算出來，外面的乘除才留在片段裡。
- 有理數和線性整數的求解放在內部的 core（`packages/bedrock/src/core`），不從公開 subpath export。
- 「求值不出錯」（`defined`）的證明只涵蓋除以 0 和超出宣告的範圍，位數上限不算（D395）；一次求值的工作量和 list 的筆數照同樣的道理不算（11 §6〔推得：D395〕）。
- 測試：小值域上和暴力列舉比對、沒有界的名詞用小視窗比對、反例一律重算；expression 的 mutation 分數（不算 timeout）93.66%（5,413 個 mutant，本機跑 66 分鐘），門檻 90%；`linear.ts` 單檔 89.98%，存活的大多是等價的 mutant。

W-03b2 自己定的實作細節（RFC 說是實作細節的部分，之後可以調）：

- `always`、`never`、`range` 只看求值成功的輸入；`assume` 對所有輸入都不成立時主張成立。
- `defined` 把除以 0 和引用的公式超出範圍合在一起，反例是哪一種要用 `evaluateExpression` 重算那組輸入才知道。
- 新的 diagnostic code `PROOF_LIMIT`（上限用完、反例重算不成立；片段外沿用原有的 `PROOF_UNSUPPORTED`）和 `reason` 的五個值（11 §6：診斷碼的名稱是實作細節）。
- 上限：搜尋節點 10,000、拆情況 1,024 來自 W-03 設計第三版 §3.11；運算量 2,000,000、變數 2,000、限制式節點 100,000 是 W-03b2 定的，數值都是暫定的。

W-03b2 沒做、留給後面的項目：直接寫在性質裡的 Predicate（D361 的 `assume`、`holds`）當主張、每個 if 分支走不走得到的證明（W-03b3，目前主張只能用名稱指到定義裡已有的公式或 Predicate）；證明結果接到 specdesk 的證據層級和標示（W-03g2，D395 的「標示寫明涵蓋什麼」在那裡做）。

W-03b3（2026-12-13 merge）做了：

- **性質**：expression 的格式升到版本 2，定義多了 `properties`；每個性質有 `assume`、`followUp`（純量寫運算式，list 寫 `map`）、`holds`，`holds` 裡的引用加 `run: "followUp"` 讀第二組輸入的結果（D361）。`evaluateExpressionProperty(handle, name, inputs)` 求一個性質在一組輸入上的結果；第二組輸入超出範圍時是 `discarded`。
- **證明**：`proveExpression` 的主張多了 `property` 和 `vacuous`（性質是不是什麼輸入都檢查不到）。性質先改寫成一份衍生的定義（`derive.ts`），再交給 W-03b2 的證明層，所以證明層本身沒有新的方法。
- **抽樣**：`sampleExpression(handle, claim, options)` 依型別、範圍、精度、幣別產生合法輸入，順序是角落、一次動一個位置（偏向端點和門檻兩側）、隨機；seed 沒給時由定義的內容決定（key 的順序不影響）。找到反例後縮到局部最小（`minimal`）。`checkExpression` 先證明，證不出才抽樣：結果是 `proved`、`counterexample`、`sampled`（附證不出來的原因）或 `incomplete`（`invalid`、`no-samples`、`limit`、`vacuous`）。
- **自動性質**：`analyzeExpressionBranches`（`if` 的每個分支走不走得到）、`analyzeExpressionMonotonicity`（從結構推出單調性，推得出來的就是證明）；「結果在宣告的範圍裡」「求值不會失敗」沿用 W-03b2 的 `range`、`defined` 主張，這次接上抽樣。
- **mutant**：`generateExpressionMutants`（數值字面值 ±格點、大小比較互換比較子）和 `assessExpressionMutants`（依序用測試向量、區間分析、抽樣、證明層判斷抓到、等價、存活或答不出來；存活的附上分得出兩邊的例子，等價的用 `method` 標是 `interval` 還是 `linear`）。
- **轉正**：AGENTS.md、`packages/README.md`、`docs/packages/README.md`、`package.json` 拿掉「實驗性」字樣，`wire-format.md` 標明版本 2 是定稿；打包後的使用端檢查（`packages/bedrock/tests/expression/consumer`）釘住公開的 export 和格式版本。
- 測試：bedrock 1,320 個測試；隨機小定義加完整列舉對照分支、單調性、mutant 的每個答案。expression 的 mutation 分數（不算 timeout）92.19%（8,229 個 mutant），門檻 90%；各檔的分數和怎麼跑的記在 PR #151 的留言。

W-03b3 自己定的實作細節（RFC 沒有寫到這麼細，PR #151 的說明逐項列出；owner 在 2026-12-14 整批確認，記成 D409，預設的上限仍是暫定值）：

- 「等價的 mutant」定成：原本求得出值的每一組合法輸入，mutant 也求得出相同的值；原本就求不出值的輸入不算。區間分析之外，線性整數算術證得出等價的也排除，用 `method` 分開標，呼叫端可以只認 `interval`（D345 第 4 點的字面只寫區間分析）。
- 比較有一邊直接是數值字面值時不另外互換比較子（在格點上和改字面值是同一個 mutant）；字面值直接是比較的一邊時，格點照比較另一邊的型別的小數位數（`in` 的選項照被比的那一邊），其他位置用字面值自己的位數。
- 分支「走得到」的定義：有一組合法輸入直接求那個公式求得出值，而且求值時走過這個分支。只有求值失敗的輸入才走得到的分支算走不到，失敗由 `range`、`defined` 主張回報。
- `checkExpression` 對「證明了沒有任何輸入走得到 `holds`」的性質回報 `incomplete`（`vacuous`），不回報 `proved`（D360 第 2 點、D361）；前提不可能成立、第二組輸入一定超出範圍、求值一定失敗三種原因合成一個 `vacuous`，沒有另外附診斷。證不出它檢查不到時維持 `proved`。
- 新的 diagnostic code `SAMPLE_LIMIT`（沒有任何樣本檢查到主張，結果是 `incomplete` 的 `no-samples`）。縮小的步數用完時不是診斷，反例照樣回報，只是 `minimal` 是 false。
- 預設的上限：抽樣 200 個、縮小 500 步、mutant 200 個，數值都是暫定的（11 §6 把預算的數值列為實作細節）。

W-03b3 沒做、留給後面的項目：PBT 放進 specdesk 的 validate、seed 用編譯後定義的 digest、反例和 `vacuous` 的歸類與標示、規格 mutation 的回報（W-03g2）。

W-03g2（2026-12-14 merge）做了：

- **撰寫的性質**（D361）：存在 Rule 的 `expression.properties`，以元素 ID 為 key；MCP 和 HTTP 用名稱寫、讀回名稱。寫入檢查、引用、編譯都接上（`expression-format.ts`、`expression-key-view.ts`、`expression-compile.ts`）。
- **validate 裡的證明和抽樣**（`expression-sampling.ts`、`index-contributors.ts` 的 `checkRule`）：每條 Rule 的公式查範圍和求值、Predicate 查求值、`if` 的分支、性質；先證明，證不出再抽樣。seed 是編譯後定義的內容，改 `key` 不改變結果。歸類照 11 §6、§7.4：超出範圍和性質的反例是已知矛盾；除以 0、證明走不到的分支、證得出永遠不成立的 `assume` 是未完成；抽樣沒走到的分支是資訊；預算用完、或證得出沒有合法輸入檢查得到 `holds` 是檢查沒有完成。
- **invariant 錨點的 `assume`**（D368）：格式、寫入拒絕、引用（`anchors.ts`、`compileAnchorAssume`）；只在滿足 `assume` 的樣本上抽樣，覆蓋的格子多了 `sampled_under_assume`、`assume_counterexample`（`coverage.ts`），證明了 `assume` 永遠不成立時是 `assume_vacuous`、不算依據（D579）。
- **讀取時的證據層級**（`expression-reads.ts`、`reads.ts` 的 `checks`）：每個公式、Predicate、性質的每個主張標證明或抽樣通過，證不出時附原因，證明不涵蓋位數上限時寫明（D395）。
- **建議的例子列**：反例附在診斷的 `sampling`；沒涵蓋的邊界附在 `example.boundary_uncovered` 的 `suggestions`（`boundary-suggestions.ts`）；存活的 mutant 附在規格 mutation 的結果。輸入填好、預期留空、不儲存。
- **規格 mutation**（`spec-mutation.ts` 的 `ruleSpecMutation`）：按需計算、不放 validate；運算式和決策表共用每條 Rule 200 個 mutant 的上限；存活的是資訊 `example.weak`。
- **Impact**（`expression-impact.ts`，21 §2、§5 補了兩句〔推得〕）：性質引用的名詞、公式、Predicate 和錨點 `assume` 引用的東西被波及時，持有它的 Rule 受影響。
- **bedrock**：`findExpressionBoundaryInputs`（找落在比較切換點上的輸入：抽樣碰到的、證明層找到的、證明沒有的）；`generateExpressionMutants`、`assessExpressionMutants` 多了 `within`（只改指定的公式和 Predicate）。
- 測試：根目錄 2,228 個通過（本機，§5.5 的已知項目除外），bedrock 1,341 個。mutation 只在本機分檔跑過這次動到的三個檔：`mutants.ts` 90.23%、`boundaries.ts` 92.09%、`branches.ts` 90.56%；整個 expression target 沒有重跑。獨立 review 三輪，發現和修法記在 PR #155 的說明。

W-03g2 自己定的判讀（RFC 沒有寫到這麼細；PR #155 的說明逐項列了 28 點，還沒有經 owner 確認，見 §3）。和 RFC 字面有出入、或 bedrock 和 specdesk 分法不同的幾點：

- bedrock 把「`holds` 沒有輸入檢查得到」合成一種結果（D409 第 4 點）；specdesk 再分成兩種：證得出 `assume` 永遠不成立是未完成（`property.vacuous`），不管 `holds` 證不證得出；`assume` 成立得了、但第二組輸入永遠超出範圍或求值永遠失敗，是檢查沒有完成（`property.sampling_incomplete`）。specdesk 為此另外問一次 `assume` 是不是永遠不成立（11 §6〔推得：D360、D361〕）。`assume` 自己求值永遠失敗時，證明層也算它永遠不成立。
- 規格 mutation 的「抓到」：改過的規格讓原本一致的列變成已知矛盾或未完成都算。未完成也算這一點比 11 §6 原文寬（11 §6〔推得：D345、D360〕）。
- 錨點只抽樣、不嘗試證明；例子一致的條件仍然要先成立，抽樣只把層級往上提。
- 名詞值域端點的建議列把算得到這條 Rule 的每一種方式都試過（讀這個名詞的每個定義、決策表、不讀這個名詞的定義）；全部證明走不到才列進 `unreachable`。定義自己有比較時，它求不出值不能拿來說走不到。
- 診斷碼的名稱（`property.sampling_incomplete`、`formula.sampling_incomplete`、`formula.branch_not_sampled`、`anchor.assume_counterexample`、`anchor.assume_unmet`、`anchor.sampling_incomplete`、`semantic.anchor_assume_misplaced`、`semantic.anchor_assume_invalid`）是實作取的；種類和嚴重度照 11 §6、§7.4，沒有新增種類。
- validate、覆蓋、讀取、規格 mutation 各有自己的預算，數值都是暫定的實作細節。

W-03g2 沒做、留給後面的項目：覆蓋（包括沒涵蓋的邊界和建議列）、規格 mutation 的 MCP 和 HTTP 出口（W-03i1、W-03i2；在那之前 `ruleSpecMutation` 只有測試在用）。 2026-12-16：HTTP 出口在 W-03i1、W-03i2 做了；覆蓋和邊界的 MCP 出口在 D425 做了（§1.2.13），規格 mutation 的 MCP 出口沒有。

W-03h2（2026-12-14 merge）做了：

- **Decision 的種類**（D278，`reviews/decision-binding.ts`）：resolve 留言串時的 `decision` 可以是文字，或 `{ body, kind, finding? }`；`kind` 是 `waive` 或 `accept_as_evidence`。綁定的節點和 digest 由系統在留言串指定的版本上算，呼叫端不能自己給。資料庫的 `review_decisions` 多一欄 `binding`（migration 21）。
- **牽涉的節點**（D410，`semantic/contradiction-scope.ts`）：回報矛盾的單位加上那項檢查依賴的全部節點，和 Impact 的依賴範圍相同；例子列寫 `row`（D357）。
- **豁免有沒有效**（D329，`handoff/waivers.ts`）：綁定的每個 digest 都沒變、而且那個 `finding` 還在，才有效。只綁一個節點、沒寫 `finding` 的豁免涵蓋那個 digest 下只牽涉它自己的全部已知矛盾（11 §6）。
- **歸檔**（27 §4，`reviews/archive-format.ts`）：`thread.json` 的 `decision` 多了 `kind`、`binds`、`finding`，讀回時驗證，和記錄時一樣嚴格；`ARCHIVE_FORMAT` 維持 1。
- **交接**（18 §2，`handoff/readiness.ts`、`handoff/context.ts`）：有效的豁免涵蓋的已知矛盾從 `readiness.blocking` 改列 `advisory`、帶 `waiver`；`decisions[]` 裡有種類的 Decision 列出 `kind`、`binds`、`finding`、`inEffect`。`accept_as_evidence` 和整份 Lifecycle 的豁免接到既有的覆蓋率計算（`coverage.ts`）。
- 測試：根目錄 2,243 個通過（本機，§5.5 的已知項目除外）。獨立 review 兩輪，發現和修法記在 PR #158 的說明。

W-03h2 自己定的判讀（PR #158 的說明逐項列了 15 點；第 1 點「牽涉的節點」owner 已經選定，記成 D410，其餘 14 點還沒有經 owner 確認，見 §3）。比較要緊的幾點：

- 記錄時會拒絕的寫法（`review.invalid_input`）：`finding` 的節點不是留言串錨定的節點、位置不在錨定的那一列、那個版本沒有這個已知矛盾、沒寫 `finding` 而那個節點沒有只牽涉它自己的已知矛盾、`accept_as_evidence` 不是記在 Rule 上或帶了 `finding`、留言串不是錨定在節點或例子列上、牽涉的節點超過 500 個。這些是新的寫入拒絕規則，照 §4.1 要 owner 確認。
- Rule 的錨點上的矛盾，`finding.path` 存那筆錨點內容的 digest（`/anchors/sha256:…/assume`）：錨點沒有元素 ID，順序不算進 Rule 的 digest（11 §7.3）。另一條路是讓錨點也有元素 ID，那要改 RFC。
- 同一個位置、同一個診斷碼有好幾筆矛盾時，一份寫了 `finding` 的豁免全部涵蓋（11 §7.4 的 `finding` 只有診斷碼和位置）。
- 牽涉的節點比記錄當下多了，而新的節點不在綁定裡：豁免不涵蓋。
- 豁免的矛盾列在 `advisory`；好幾份都涵蓋時取留言串 ID 最小的。記錄豁免、豁免失效不改 `contextId`。
- 指定了 `finding` 的 Lifecycle 豁免只涵蓋那一個矛盾，不當成整份 Lifecycle 的豁免；覆蓋率只認沒寫 `finding` 的。
- 定案權限只看留言串錨點所在的分類，綁定裡別的分類的節點不另外檢查。

W-03h2 沒做、留給後面的項目：`lifecycles[]` 和 Lifecycle 自己的 readiness 項目（W-03h3）；留言串和記錄 Decision 的 Workbench 畫面（還沒有排進哪一項，目前只能從 HTTP API 記錄）。

W-03h3（2026-12-14 merge）做了：

- **展開**（18 §2.1，`handoff/expansion.ts`）：範圍內 Rule 的錨點和決策表的 Lifecycle 條件、Scenario 的 `eventPath` 和例子表狀態欄指到的 Lifecycle 整份帶進來；範圍是 Lifecycle 時它自己也在。名詞、公式、Predicate、決策表照 D362 沿依賴遞移展開，只帶定義，持有它的範圍外 Rule 列參照。
- **`pinned`**（`handoff/pinned.ts`）：Lifecycle 列行為投影的 digest（改 `key` 不過期）；名詞和每一個定義各一筆，定義那筆帶 `holder`。依賴鏈上任何一個定義改了，交接過期，`stale.changes` 指出是哪一個。
- **`readiness`**（`handoff/readiness.ts`）：帶進來的每一份 Lifecycle 的診斷照四種分。必要 assertion 的 FAIL 列 `blocking`，有效的豁免涵蓋時改列 `advisory`；探索性 assertion 的 FAIL 列 `advisory`（項目種類 `information`）。帶進來的 Lifecycle 和名詞上的留言串照 `pinned` 的資源算。
- **內容**（`handoff/structured.ts`、`handoff/context.ts`）：`lifecycles[]`、`nouns[]`、`definitions[]` 和整份的 `assumptions[]`。`detail: full` 和 `uri` 讀取可以拿 Lifecycle（key 檢視、檢查結果、可用事件表、衍生路徑）、名詞、公式、Predicate、決策表（含檢查器的分析）的內容。
- 測試：根目錄 2,253 個通過（本機，§5.5 的已知項目除外）。獨立 review 兩輪，發現和修法記在 PR #161 的說明。

W-03h3 自己定的判讀（PR #161 的說明列了 8 點，RFC 18 §2、§2.1 都標〔推得〕，還沒有經 owner 確認，見 §3）。比較要緊的幾點：

- 公式、Predicate、決策表的 digest 取整個元素，`key`、標題改了也算變。另一種讀法是只算值，和 D330 的比較範圍一致。2026-12-16 owner 確認維持取整個元素（D428）。
- 探索性 assertion 的 FAIL 列進 `advisory`、種類 `information`：P1-25 的驗收明寫要列，11 §7.4 寫它只列成資訊、不屬於四種，兩邊取了這個寫法。
- 帶進來的 Lifecycle 和名詞上的留言串全部照算（W-03h2 當時只列有種類的 Decision）；持有定義的範圍外 Rule 上的留言串和診斷不算；例外是依賴鏈上範圍外的決策表（D411，#163）：表上的已知矛盾擋交接，那條 Rule 上記錄這張表的豁免的留言串算（`readiness.ts` 的 `expandedTableHolders`，2026-12-16 D423 擴及公式之後改成 `expandedDefinitionPositions`）。
- `lifecycles[].anchors` 列到的範圍外 Rule 列成參照，不算進 `pinned`：別的 Feature 在同一份 Lifecycle 上加減錨點，這份交接的 `contextId` 不變。

W-03h3 沒做、留給後面的項目：決策表條件引用兩份 Lifecycle 時的假設說明（D282）等跨模型的檢查做了才輸出（P1-33）。2026-12-15 P1-33 做了，開始輸出，見 §1.2.6。

W-03i1（2026-12-14 merge）做了：

- **四個讀取**（`src/server/projects/semantic-views.ts`、`src/server/semantic-views-http.ts`）：`GET /api/projects/:slug/semantic`（大綱）、`/semantic/nodes/:nodeId`、`/semantic/traceability`、`/semantic/relations/:nodeId`。來源一律明確指定（`branch=` 或 `changeSetId=`，D84），每個回應帶 `source` 和 `gitCommit`；所有成員都能讀（D122），唯讀。「從 Git 讀一個來源的規格」抽成和交接共用的 reader。
- **畫面**（`app/pages/projects/[slug]/spec.vue`、`app/components/spec/`）：專案的 Spec 分頁。大綱樹（Story → Feature → Rule，Scenario 在它示範的節點底下；沒有 Story 的 Feature、名詞、Lifecycle 各自一組）；節點檢視（Rule 的錨點和決策表）；追溯矩陣（一列一條 Rule，欄只有 Scenario 和 Lifecycle，D46；依據的種類和證據層級是兩個分開的標示，D312；檢查標示寫出實際檢查了什麼，D265；permission 錨點的事件可達另外標成不算依據，D264；能用 Feature 篩選）；局部關聯圖（一到兩層，和 Impact 共用衍生索引，D142；SVG 之外有內容相同的清單）。看哪裡、哪個檢視、哪個節點、矩陣的篩選都在網址上。
- 追溯矩陣和交接的需求覆蓋是同一份計算（`coverageWithDecisions`）。分支頁的資料多一欄 `defaultTarget`（D83）。
- 測試：根目錄 2,291 個通過（本機，§5.5 的已知項目除外）；瀏覽器測試 5 個在 CI 通過。獨立 review 三輪，發現和修法記在 PR #164 的說明。

W-03i1 自己定的判讀（RFC 沒有逐字寫的地方〔推得〕，還沒有經 owner 確認，見 §3）：

- 來源：長期分支（服務最近一次從遠端更新時的位置）或開啟中變更集的預覽；沒指定時是新變更集的預設目標分支（D83），沒有就是第一條長期分支。
- 畫面寫的 commit 是畫面顯示的那一個：大綱、節點、關聯圖、矩陣各自讀取，讀到不同的 commit 時互相對齊（各重讀一次，`app/composables/useSpecCommit.ts`），分頁讀到一半來源往前走了就整份重讀，不把兩個 commit 的內容接在一起。
- 矩陣在 Rule 旁邊有一欄「依據（種類和層級）」：11 §6 要每一列寫出依據；D46 管的是模組的欄，這一欄不是模組的欄。
- 矩陣只有 Feature 篩選：第 1 階段的語意節點沒有 Partition 欄位。篩選清單只列有 Rule 的 Feature；篩選的 Feature 不在這個來源裡時伺服器回 404 `semantic.node_not_found`。
- 節點讀取多帶 `decisionTableColumns`（每個輸入欄在 key 檢視的 `when` 裡用的鍵和顯示名稱）：只有 Workbench 的路由要，MCP 的 `get_semantic_node` 輸出不變。畫面照它排欄，不自己猜。
- 局部關聯圖列出索引裡所有的關係（包括 `derivedFrom` 和 Rule 的 `parent`）和所有有索引的資源；語意規格以外的資源和不存在的目標只列出來、不做成連結。畫面一次最多列 30 個節點（讀取本身預設 80、上限 200），超過時寫出來。
- 讀取的輸出不帶 `revision`（唯讀畫面用不到）。
- 文案檢查（`tests/workbench-copy.test.ts`）：英文的「decision table」和中文的「決策表」一樣不算 Review 的 Decision。

W-03i1 沒做、留給後面的項目：Lifecycle 的狀態圖、折疊圖、可用事件表，決策表的區域和檢查結果，名詞和公式的細部，沒涵蓋邊界的建議列畫面，規格 mutation 的出口（W-03i2）。覆蓋的 MCP 出口沒有做：24 §1 的工具清單沒有這個工具，要不要加等 owner 決定（§3）。

W-03i2（2026-12-14 merge）做了：

- **讀取**（`src/server/projects/semantic-views.ts`、`src/server/semantic-views-http.ts`）：節點的讀取多帶決策表的檢查結果 `decisionTableCheck`（和 validate 同一份判斷，區域換成 key 檢視的寫法）、名詞的 `referencedBy`、例子表每個欄的稱呼 `examplesColumns`；這三項只有 Workbench 的路由帶，MCP 的 `get_semantic_node` 輸出不變。新的讀取 `GET /api/projects/:slug/semantic/rules/:nodeId/examples[?mutation=true]`：一條 Rule 的公式和 Predicate 在例子列上的值、邊界、例子還沒涵蓋的地方和建議的例子列；`mutation=true` 才算 spec mutation。只有讀取，沒有新的診斷、型別規則或寫入規則。
- **畫面**（`app/components/spec/`）：節點檢視多了結構化的內文。Lifecycle：模型檢查做了哪兩項、做到哪裡、找到什麼，每個 member 一張狀態圖（手寫的 SVG，排版在 `app/utils/state-diagram.ts`）和同樣內容的表格，折疊圖，按了才算的可用事件表。決策表：分析做到哪裡、有沒有缺口和矛盾（附實際的例子）、各個區域。名詞：型別、幣別、單位、交接時給下游的 JSON Schema、被誰引用。公式和 Predicate：statement 和由結構產生的文字並排（D306）、依賴、每個主張驗到哪一級。Rule 在例子上的值、邊界、建議的例子列（只顯示，不儲存）、按了才算的 spec mutation。例子表：每一格預期一致或矛盾、算出的值、每一列的位置。每一句寫的是實際做了哪一項檢查和結果（P1-26）。
- 測試：根目錄 2,328 個通過（本機，§5.5 的已知項目除外）；瀏覽器測試多 3 個，在 CI 通過（多出來的內容放在測試資料的另一個長期分支 `fees`）。獨立 review 五輪，發現和修法記在 PR #166 的說明。

W-03i2 自己定的判讀（RFC 沒有逐字寫的地方〔推得〕，還沒有經 owner 確認，見 §3）：

- 「在例子上的值」：把 Rule 自己的公式和 Predicate，用求值走到這條 Rule 的每一列例子的輸入算一次（D328 第 3 點的同一個求值器）；最多 100 列，超過時寫出總數。只有決策表、沒有公式的 Rule 沒有這張表，照實寫。
- Spec mutation 的出口是 Workbench 按了才算的讀取，不放進 validate（D360）。
- 帶刪除標記的 Rule，決策表的檢查結果照常顯示，不另外降級。
- 名詞的「被誰引用」用局部關聯圖同一份索引，最多 200 個節點，超過時寫出來。
- 求不出值的格寫出求值器給的代碼。
- 區域最多列 20 個方塊、每一類最多 50 組，都帶實際的總數。
- `examplesColumns`：例子表每個欄的稱呼由伺服器給（和 key 檢視同一份判斷），畫面不自己猜哪個 key 是哪一欄。
- 狀態圖和折疊圖跟著節點一起讀；可用事件表要列舉可達狀態、spec mutation 要重算很多次，兩個都是按了才算。

W-03i2 之後，P1-26 的畫面都做完了。覆蓋的 MCP 出口還是沒有做，等 owner 決定（§3）。

W-03j（2026-12-14 merge）做了：

- **skill 原始檔**：`skills/specdesk-semantic-spec/` 的入口 `SKILL.md`，加上 D266 的兩份文件 `authoring.md`（撰寫方法）和 `review.md`（審查準則），只寫結構化內文的部分，英文。撰寫方法照驗收逐項寫（預期值從需求寫、例子列的 `source`、粒度、命名紀律、單位的寫法和換算、決策表或公式、性質的寫法），另外照 11 §2 寫介面 Feature 的 Rule 標 `uiNotNeeded`（D336）。審查準則是讀變更集的順序加上 12 項檢查。P1-29 其餘的內容當時在兩份文件開頭各列一行（2026-12-15 補上，見 §1.2.8）；發佈（npm、MCP SEP-2640）照計畫留到後面，原始檔放在 repo 根目錄的 `skills/`，還沒有加進 `package.json` 的 `files`。**2026-12-25 改寫（D522、D523）**：`SKILL.md` 只留怎麼判斷需求的種類、工作順序和一定要守的規則；`authoring.md` 是共同的方法，細節拆進 `authoring/`，要寫哪一種才讀哪一份，`worked-example.md` 是選讀的一個從頭到尾的例子；`tools.md` 是工具說明；`review.md` 照舊是審查準則，16 項。測試限制每一份的大小，並把每份檔案的完整例子寫入、驗證一次。上面的章節和項數是改寫之前的。
- 測試（`tests/skill-semantic-spec.test.ts`）：fenced code 以外的文字裡像工具名稱的 snake_case 都要在 `MCP_TOOLS` 裡；`種類.代碼` 的代碼要是 `src/` 回報的代碼，大寫的代碼要在 bedrock 的原始碼裡。獨立 review 用真的批次寫入流程跑過文件裡每一個 JSON 範例，都通過、沒有診斷。

W-03j 自己定的判讀（skill 是撰寫指引，不是型別規則、診斷或寫入拒絕規則；還沒有經 owner 確認，見 §3）：決策表或公式的選擇準則（RFC 沒有明寫，照兩者能做的事整理）；驗收的 `source` 解讀成例子列的 `source`（D356）；`derived` 是手算或從另一份規格推得，不是照抄工具對同一條 Rule 算出的值（D356 和 D328 並讀）；「一條 Rule 一條業務規則」來自 W-03 的提案；「不要在 `holds` 重寫公式的定義」從 D347 第 2 點推出。

W-03 全部完成。

### 1.2.1 W-06 開工前的確認（2026-12-14）

設計題已定（D400、D401）。開工前要確認的三件事都試過了（main 0b0db14，沒有改程式）：

- **雲端環境跑得起平台**：`pnpm build` 之後用暫時的 `SPECDESK_HOME` 和 `SPECDESK_SECRET_KEY_FILE` 啟動 `.output/server/index.mjs`；`specdesk account create <名稱> --admin --origin <網址>` 拿到設定連結，`POST /api/auth/set-password`、`/api/auth/sign-in` 登入；`POST /api/projects` 建專案；G0 四步（`PUT …/repository`、`PUT …/repository/credential`、`POST …/verify`、`POST …/clone`）；開初始化的變更集建 Workspace，核准、merge 走 HTTP；`specdesk project member set` 給寫入的角色；`POST /api/projects/<slug>/tokens` 建 Agent token；`/projects/<slug>/mcp` 的 `tools/list`、`get_identity` 正常（回應是 SSE）。以上是綁本機 bare repo（`SPECDESK_ALLOW_LOCAL_REMOTES=true`）時走通的。
- **push 到 `specdesk-spec`**：這個環境沒有 `ssh`，只能用 HTTPS，認證種類 `https_token`。出站的 git 走 session 的 proxy，proxy 自己處理 GitHub 的認證：用假的 token 對 `specdesk-spec` 做 `git push --dry-run` 成功。伺服器會把 `HTTPS_PROXY` 和 `GIT_SSL_CAINFO` 傳給它跑的 git，所以 G0 綁 `https://github.com/DevilTea/specdesk-spec`、token 填任意值應該可行；實際綁定還沒有做。`specdesk-spec` 現在只有一個 `Initial commit`（README），不是空的（D175 的 `repository.empty` 不會擋）。平台 merge 時直接 push 到 `specdesk-spec` 的分支，不經過 GitHub 的 PR（D401 的做法）。
- **寫入工具寫得出這一小塊**：在本機的實例上用 Agent token 和 `write_semantic_nodes` 試寫了一版（不是要留的那一版）：1 個 Feature、5 個有型別的名詞、Lifecycle（成員 `status`：draft→ready→merged／abandoned，`sync`：inSync↔conflicted；6 個事件，其中 `mergeAccepted`、`mergeRefused` 是條件事件）、4 條 Rule（其中 merge 前的限制是 hit policy first 的決策表，兩個條件錨點、兩條 guard）、2 個帶 `eventPath` 和例子表的 Scenario。全部寫得進去，`validate_change_set` 沒有 error，`get_derived_scenarios` 列出 9 個衍生案例。第 1 階段還沒做的項目沒有一項擋到寫入。

試寫時看到的事（給 W-06 的紀錄和 W-05、W-07 的設計參考，都還要在正式那一版確認）：

- eventPath 上的 guard 用那一步之前的狀態算決策表，例子列 expected 欄的決策表輸出用走完之後的狀態算；成功路徑上把 `allowed` 放進 expected 會得到 `example.mismatch`。
- Lifecycle 的模型不含 guard：`replay_event_path` 讓「衝突之後還 `mergeAccepted`」走得到 merged（寫下這一點時 P1-33、W-05 還沒做；兩項在 2026-12-15 完成，這一條沒有重新確認）。試寫的版本連到 1 張帶 guard 的決策表、2 條 guard。
- merge 一次回報全部不滿足的限制，決策表的三種 hit policy 都只給一個結果；要嘛每個限制各一條 Rule，要嘛只寫 `allowed`。
- 核准規則（分類、角色、不同的核准人）要跨集合的量詞（D313 延後），只能用兩個整數近似；push 重試次數只能寫成名詞加 Predicate，接不到 Lifecycle（次數在 S-01）。
- 限制的代碼（例如 `merge.draft`）只能寫在 `why` 的文字裡。

W-06 在 2026-12-14 完成，經過和結果見 [w06-record.md](w06-record.md)。和上面的確認不同的一點：這個環境的 proxy 擋 push 到分支以外的 ref（`refs/specdesk/*`，平台的寫入檢查和變更集備份都用到），`git push --dry-run` 看不出來；照 D401「不行就回報 owner」回報之後，G0 改綁 `specdesk-spec` 的本機副本，merge 完用 git 把副本的 main push 到 GitHub（owner 2026-12-14 選定，紀錄 §2）。下一項是 W-07。

### 1.2.2 W-05（2026-12-15，#173）

- **做法**：`bedrock/lifecycle` 的 `verifyLifecycleAssertions` 多一個通用選項 `allowTransition`（回傳 false 的邊不探索，給了就不做因式分解）。specdesk 的 `src/platform/semantic/guard-abstraction.ts` 從 guard 所在決策表的輸入欄合成變數，依表的區域把值分類、每類取一個代表值，對每一組值重做 assertion 檢查和可達分析，再照 D405 分類。結果接到 validate、交接（假設、`underGuards`、`unreachableUnderGuards`）、`get_derived_scenarios`、覆蓋的必要 assertion 和豁免的範圍（D410）。
- **判讀**（RFC 11 §7.4 標〔推得：D405〕，還沒有經 owner 確認）：公式和 Predicate 當成獨立的變數；invariant 類在任何一組不成立就不成立、可達類在任何一組成立就成立；巢狀 `defs` 照原本的結果；表沒有決定時留著邊、落在不可能區域的組合不算；狀態謂詞 `enabled`、`deadEnd` 照模型本身判斷、不看 guard（2026-12-16 改成看 guard，D429，同一天實作，§1.2.13）；寫入回應（只看幾個資源的驗證，`ValidationContext.focused`）不做 guard 抽象；超過上限、表不能分析或每一組都不可能時回報檢查沒有完成，原本的結果照舊。
- **上限**：可以調整（owner 2026-12-15 確認，D415）。`SPECDESK_GUARD_COMBINATION_LIMIT` 預設 1,048,576（原本固定 4096，D414）、`SPECDESK_GUARD_WORK_LIMIT` 預設 50,000,000（原本固定 2,000,000）；預設之下最久約 5 到 30 秒會做完或回報檢查沒有完成。設定的名稱、兩個預設值、工作量上限也開放、不用時間當上限，都是實作時推得的，owner 還沒有逐項看過。`specdesk-spec` 唯一的 Lifecycle 是 128 組、約 80 毫秒；合成大表的量測在 11 §7.4「上限」。工作量上限每一組開始前都看一次（#176 修正，原本狀態很多的模型會跑過頭）。
- **測試**：`tests/guard-abstraction.test.ts`（8 個），bedrock `model-assertions.unit.test.ts` 加 3 個。

### 1.2.3 W-08（2026-12-15，#175）

- **做法**：Rule 的 statement 多數值片段 `{ number }` 和純文字片段 `{ plain }`（`fragments.ts`；MCP 字串是 `{{number:…}}`、`{{plain:…}}`，`batch.ts`）。正規化的提示只看數值片段，和 invariant 錨點連到的 Predicate 裡的字面值比對（`normalization.ts` 的 `linkedLiterals`、`numberAppears`）。文字片段裡沒有標示的數字是 validate 的資訊 `semantic.text_number_unmarked`（`index-contributors.ts`），Rule 的讀取多 `unmarkedNumbers`，Workbench 的 Rule 檢視列出。
- **判讀**（RFC 21 §2、11 §6 標〔推得：D413；W-08〕，還沒有經 owner 確認）：標記裡的原文連前後的空白照存；數字前面緊接著負號時和 x、−x 都算相同；百分比符號要緊接在數字後面；遞移用到的定義不存在或已刪除時跳過那一個；單獨的百分比符號、「A1」這類名稱裡的數字也列進沒有標示的數字；只有零寬字元的原文算空的；沒有整數部分的小數（`.5`）當成 0.5；Workbench 不另外標出數值片段。
- **既有資料**：`specdesk-spec`（`9f6aec4`）的 6 條 Rule 沒有數值片段，提示數是 0；statement 裡引用的章節和 D 編號現在列在沒有標示的數字裡。把它們標成純文字會改 Rule 的 digest，沒有做，等 owner 決定（§3）。2026-12-16 定為搬到 Rule 的 `notes`（D438）。
- **測試**：`tests/number-fragments.test.ts`（19 個）、`tests/normalization-coverage.test.ts`、`tests/platform-projects-impact.test.ts`（寫入回應）、`tests/workbench-spec-browser.test.ts`（Rule 檢視的清單）。既有測試裡 statement 有數字的 fixture 改成數值片段。
- **沒有處理的小邊界**（獨立 review 指出，影響小）：沒有標示的數字裡，全形逗號會把前後兩個數字併成一項（`1，2`）；像內部 ID 的字串只看數字開頭的位置，緊貼著 ID 前後的數字可能多列或漏列。

### 1.2.4 S-01 的決定（2026-12-15，#179）

- **決定**：owner 對 S-01 報告的「要 owner 決定的事」回答「照建議訂」。D416：預設照舊用具名事件，次數會影響之後能發生什麼、上限是固定小數字時可以寫成計數器 member，上限 10 以內、好幾個計數器時（上限 + 1）的乘積大約 1,000 以內（指引，系統不擋），修訂 D243 第 4 點。D417：上限狀態標 `final`；會歸零的計數器也可以寫，檢查到的是每一輪的上限。D418：D263 的固定說明改成「不算次數，除非作者把次數寫成模型裡的狀態；沒有時間」，修訂 D405 第 (3) 點。D419：專用的計數器語法等 dogfood，會看資料的 model checking 照舊不做。D420：D313 不變，單一 list 的量詞寫法進 skill。
- **改了什麼**：`decisions.md` 加 D416–D420，D243、D263、D345、D405 那幾列加註；11 §7.5「次數和時間」（舊的文字劃掉，寫法、成本和沒有驗證的事標〔推得：D416、D417〕）、§2 名詞那一條、§7.4、§9 第 7 題；18 §2.1 的假設說明；26 §7 第 2、6 題加註；backlog §11 三項；`src/platform/semantic/coverage.ts` 的 `LIFECYCLE_ANALYSIS_ASSUMPTIONS` 第三句和註解，`tests/handoff-context.test.ts` 寫死的那一句；skill `authoring.md` §3 加量詞的寫法；phase-1.md 的 P1-29、S-01 和「這一輪不處理的缺口」；報告的狀態列。skill 還沒有 Lifecycle 的撰寫方法（P1-29 的其餘部分），計數器的指引等那時寫進去，P1-29 的列寫明了。
- **量測**：11 §7.5 和 D416 的數字是 2026-12-15 在產品的管線重跑的（Node 24、雲端開發環境、單次執行，工作量上限 1,000,000），不是報告裡 Node 22、bedrock 預設上限的數字。
- **自己定的判讀**（還沒有經 owner 逐項看過）：(1) 五題拆成 D416–D420 五個編號，D416 是指引和大小、D417 是上限狀態和歸零、D418 是固定說明、D419 是專用語法和會看資料的 model checking、D420 是量詞。(2) 常數的英文："The model does not count how many times something happened, unless the author wrote the count as states of the model; it has no time."，三句的條數不變，前兩句不動。(3) 11 §7.5 的寫法細節：計數器只有 `inc`（歸零的另有一個事件）、不用列進 `finalMembers`、上限是名詞時照舊用具名事件；這些來自報告的實驗，標〔推得〕。(4) skill 的量詞範例用「數量小於 1 的品項數」（`sum` 字面值 1、`where` 用 `not` 包 `gte`），寫入和 validate 在暫時的 Workspace 試過沒有錯誤；「至少一筆」寫成「符合的筆數大於 0」；證明拿不到的說明套在性質和帶 `assume` 的錨點 Predicate 上，寫成「大約 4 筆以上」。(5) 26 §7 第 2、6 題和 11 §7.4 那一條也加註 S-01 的結論，報告只提到 11 §7.5、18 §2.1 和 backlog。
- **沒有驗證的**：計數器加上 guard 抽象（W-05）；計數器經過 MCP 寫入、Workbench 顯示和 Gherkin 匯出；彼此會互相影響的計數器。

### 1.2.5 Lifecycle 檢查和公式證明的上限（2026-12-15，D421）

- **決定**：owner 在 2026-12-15 回答「照建議訂連同先前兩件一起開新卡處理」，兩組上限和 guard 抽象的上限（D415）同一個做法：改成平台設定，預設值量過之後定；specdesk 自己帶證明的上限，bedrock 的預設不動。
- **改了什麼**：新的 `src/platform/semantic/check-limits.ts`（兩個設定、跟著走的上限怎麼算、目前生效的值）；`src/platform/config.ts` 讀 `SPECDESK_LIFECYCLE_WORK_LIMIT`（預設 4,000,000）和 `SPECDESK_PROOF_CASE_LIMIT`（預設 4,096），`setPlatformConfig` 時生效；`lifecycle-check.ts`、`guard-abstraction.ts`、`derived-paths.ts` 改用生效的 Lifecycle 上限，原本的常數 `LIFECYCLE_DEFINE_LIMITS`、`LIFECYCLE_ASSERTION_LIMITS`、`DERIVED_PLAN_LIMITS` 拿掉；`expression-sampling.ts` 呼叫 `proveExpression`、`checkExpression`、`analyzeExpressionBranches` 時帶上限。文件：11 §7.2「上限」、§6「證明的上限」、§7.5，29 §4，README 的設定表，skill 的撰寫方法（「大約 4 筆」改成「大約 5 筆」）。
- **量測**：都在 11 §7.2 和 §6。2026-12-15、產品的管線、Node 24、雲端開發環境、單次執行；公式證明放大倍數的那一組是直接呼叫 bedrock 量的，4 筆和 5 筆另外在產品的管線確認過。
- **測試**：用 `ringModel(12)` 之類「超過上限」的模型的測試是照 1,000,000 做的，這些測試（或整個檔案）用 `setCheckLimits` 固定在 1,000,000，結束時改回預設。
- **自己定的判讀**（〔推得：D421〕，還沒有經 owner 逐項看過）：(1) 每一組只開一個設定，其他上限照固定比例跟著走；(2) 設定的名稱和範圍；(3) 預設值 4,000,000 和 4,096；(4) Lifecycle 的 `define()`、assertion、衍生路徑和 guard 抽象裡不帶 guard 的分析共用一個設定；(5) 證明的上限只用在需要證明的主張，邊界建議和 mutant 照舊用 bedrock 的預設；(6) 「檢查沒有完成」的訊息寫出設定的名稱和現在的值；(7) 不加時間上限，檢查中途不讓出執行緒，檢查不搬出寫入路徑。
- **沒有驗證的**：數字都是單次執行、雲端開發環境，沒有在正式部署的機器上量；調到很高時服務會停多久只從每 1,000,000 工作量的時間推算；會歸零的計數器沒有在新的預設下重跑；`specdesk-spec` 目前的內容太小（沒有加總、Lifecycle 很小），看不出上限的影響。
- **沒有改的**：~~整合層檢查列出可達轉移的上限（`LIFECYCLE_ANALYSIS_LIMITS`，工作量 20,000,000）和 `eventPath` 重放的上限（`EVENT_PATH_REPLAY_MAX_WORK`，1,000,000）還是固定值~~（2026-12-16 改成跟著設定走，D427，§1.2.13）；邊界建議和 mutant 的證明用 bedrock 的預設。

### 1.2.6 P1-33：跨模型的 guard 檢查（2026-12-15，#181）

- **和先前的重疊**：通用的兩半 W-03 時已經在 bedrock（`getLifecycleReachableProjections`、`analyzeDecisionTable` 的 `exclude`）；表本身的 guard 診斷是 D388；W-05 的 guard 抽象是另一層（把決策表條件帶進 Lifecycle 的探索），沒有動。這次補的是 specdesk 的組合（D307）：把 Lifecycle 走不到的狀態組合當成排除區域交給決策表的分析。
- **做法**：新的 `src/platform/semantic/cross-model-check.ts` 只算資料；`decision-table-check.ts` 的 `checkDecisionTable` 接上它、產生診斷。三個新的診斷代碼：`decision_table.guard_never_occurs_reachable`、`decision_table.guard_always_occurs_reachable`、`decision_table.reachable_check_incomplete`。分析結果的 `gap`、`gaps` 換成可達組合上的結果，宣告狀態上的留在 `reachable.declared`。交接的假設說明改由 `decisionTableAssumptions` 產生（`coverage.ts`），表讀兩份不同的 Lifecycle 時多一句 D282。文件：11 §7.4、§8，18 §2.1。
- **自己定的判讀**（RFC 標〔推得〕，還沒有經 owner 確認）：(1) 兩個新的 guard 診斷照 D276 算已知矛盾，那個範圍裡表還有缺口或矛盾時算未完成（比照 D388）；(2) 只有缺口改看可達組合，矛盾、重疊、到不了和不會生效的規則、輸出值的區域照舊看宣告的狀態，所以只落在走不到的組合上的 unique 矛盾仍然是已知矛盾；(3) 覆蓋的「通過檢查器」、Workbench 和交接都用可達組合上的缺口，D388 判斷種類時看的缺口也是；(4) guard 的條件事件所屬的 Lifecycle 由持有表的 Rule 的 condition 錨點決定，表沒有讀那份 Lifecycle 時改看表讀到的 Lifecycle 的可達組合，條件事件在任何可達快照上都不能發生時不評估；(5) 表本身的 guard 診斷已經成立時不重複回報；(6) 表上宣告的狀態本來就沒有缺口、也沒有 guard 時不列可達快照，Lifecycle 超過預算也不產生診斷；(7) 假設說明多一句「Lifecycle 欄只取可達的狀態組合」，固定的那一句改成「不推論公式之間、Lifecycle 和其他欄之間的關聯」；(8) 已軟刪除的 Lifecycle 照樣限制可達組合。
- **測試**：`tests/cross-model-check.test.ts` 15 個；把檢查關掉時第一版的 14 個裡 11 個失敗，另外 3 個本來就是驗證結果不變。獨立 review（Opus subagent）沒有 blocker，照它的意見改了：沒有缺口也沒有 guard 的表不再因為 Lifecycle 超過預算多一個「檢查沒有完成」。
- **沒有驗證的**：大的 Lifecycle 或大表上的耗時（每次檢查都列一次每份 Lifecycle 的可達快照，每個 guard 多一次表的分析，`checkDecisionTable` 在 validate、覆蓋、guard 抽象、交接和讀取都會呼叫，沒有快取）；Lifecycle 編得過、列可達快照才超過預算的分支，以及排除之後表的分析才超過預算的分支，只有用替身測過；Workbench 沒有在瀏覽器裡看過。
- **沒有處理的**：Workbench 的決策表檢查畫面沒有顯示 `reachable`（哪些組合走不到、可達快照上的 guard 結果），走不到的狀態沒有規則命中時畫面只顯示「沒有缺口」，沒有說明原因；可達快照的投影沒有快取。

### 1.2.7 P1-24：Lifecycle 在 Impact 裡的行為差異（2026-12-15，#182）

- **和先前的重疊**：比較函式（`compareLifecycleBehavior`、`analyzeTestPlanImpact`、`generateTestPlan`）已經在 bedrock；元素 ID、ID 衍生的編譯名稱（D323、D337）、行為投影的 digest（D339）、錨點表（`anchors.ts`）、路徑重播（`event-path.ts`）都在。specdesk 沒有任何地方呼叫比較函式；這次補的是組合，bedrock 沒有改，沒有新的 D。
- **做法**：新的 `src/platform/semantic/lifecycle-impact.ts`（比照 `decision-table-impact.ts`）只算資料；`src/server/projects/impact.ts` 把它附在 `get_impact` 的 `lifecycles`（給 `refs` 時沒有），`src/server/projects/reviews.ts` 附在影響確認的讀取（`get_impact_confirmations` 的 `lifecycles`）。每份 Lifecycle 的結果：`status`（`same`、`different`、`incomplete`、`not_comparable`、`unavailable`）、`alignment`、依 ID 算的元素增減（`elements`）、見證路徑（`witness`）、錨點（`anchors`）、衍生路徑的影響（`paths`）。驗收照 D323 改寫（phase-1.md 的 P1-24 列）。
- **自己定的判讀**（RFC 21 §5 標〔推得〕，還沒有經 owner 確認）：(1) 附在影響確認的讀取上、讀的時候算，不存進留言串、不進封存，單一留言串的讀取沒有加；(2) 行為相同的 Lifecycle 也列（`same`）；編譯結果一樣時不跑比較，也不算進筆數上限；(3) 只有新增了名稱或形狀變大時才用 `project`，其他用完全對齊；刪掉 member 這類對不齊的是 `not_comparable`，不算相同；(4) 一邊不存在、已軟刪除、編不過或模型檢查超過預算是 `unavailable`；(5) 預算用 Lifecycle 檢查的平台上限（D421），超過是 `incomplete`；(6) 一次最多比 20 份 Lifecycle、每個清單 50 筆，其餘列數量；(7) RFC 沒有寫的兩個欄位：`elements`（依 ID 的結構增減）和 `digestChanged`（行為投影的 digest 有沒有變）；(8) 錨點只看新版裡沒有軟刪除的 Rule，分成落在有變化的元素上（`element`）和見證上（`witness`：見證路徑的最後一個事件、走完之後前後不同的狀態），狀態錨點只比狀態 ID、不比 member 路徑（兩個 member 共用同一台機器時，沒有變的那個 member 上的錨點也會列出來），route（signal）帶到的效果沒有往下追；(9) 衍生路徑的影響照 bedrock 逐步比整份觀察，所以經過「可用事件有變」的狀態的舊路徑都算有變，另外加 `differs`（哪些欄位不同）和 `walks`（新版還走不走得完），走不完的排前面（路徑上的事件在新版已經不存在也算走不完）；行為相同時不算路徑；新版才有的路徑不列。
- **測試**：獨立 review（Opus subagent）沒有 blocker，照它的意見改了：經過被拿掉的事件的舊路徑算走不通；新增公開事件時不先跑一次完全對齊；補影響確認讀取的測試。`tests/lifecycle-impact.test.ts` 5 個（改 title、改名和換 ID、刪轉換、新增和刪掉名稱、只改旗標、新的 Lifecycle、筆數上限）；`tests/platform-projects-impact.test.ts` 加一個服務層的（`get_impact` 有 `lifecycles`、給 `refs` 時沒有）；`tests/platform-projects-impact-threads.test.ts` 加影響確認讀取的欄位（沒有改到 Lifecycle 時是空的；新建 Lifecycle 時和 `get_impact` 同一份）。
- **沒有驗證的**：大的 Lifecycle 上的耗時（`get_impact` 每一頁和每次影響確認的讀取都重算，沒有快取；最壞是每份 Lifecycle 兩次比較（新增的只有 signal 或 observable 時先完全對齊、再 `project`）加一次測試計畫和每條有變的路徑一次重播，各用 D421 的上限）；超過預算的 `incomplete`、軟刪除的一邊、合成裡經過 dispatch 的錨點沒有自動測試（review 時手動試過合成的錨點）；Workbench 沒有顯示（P1-27）。

### 1.2.8 P1-29：MCP 工具清單和 skill 其餘的內容（2026-12-15，#183）

- **和先前的重疊**：工具目錄（`src/mcp/tools.ts`，57 個工具）、依權限和專案狀態列出、沒啟用的模組不列出工具並拒絕呼叫（`tests/mcp-tools.test.ts`，D46、D82）在這之前都有，驗收的第 2 點沒有新增程式。skill 的入口和兩份文件、結構化內文的部分、「提到的工具名稱和診斷代碼都存在」的測試是 W-03j（#168）；D412、D413、D420 的寫法是 W-08 和 D416–D421 那次（#175、#179）加的。這次沒有新的 D，沒有改 RFC。
- **做了什麼**（只有 skill、工具說明和測試，沒有改行為）：
  - `skills/specdesk-semantic-spec/SKILL.md`：工具照 24 §1 的分組列成一張表（15 組，57 個工具各出現一次），加上一般的工作順序，以及哪些事不是工具（核准、merge、resolve、確認影響、豁免）。（2026-12-25 起這張表在 `skills/specdesk-semantic-spec/tools.md`，下面說的 `authoring.md` 第 10 到 18 節也拆進 `authoring/` 和 `tools.md`。）
  - `authoring.md` 加第 10 到 18 節：句型（EARS 的六種句型對應到 Rule 和錨點；Design by Contract 的前置條件、後置條件、不變式對應到四種錨點）、每條需求要回答的九個問題、表示法的選擇和不該用 Lifecycle 的反例（D232、D260、D262）、定義放在哪裡（名詞、公式的權威、非功能需求，D267、D264）、Lifecycle 的寫法（key 檢視、七個步驟、各種診斷怎麼處理，含 P1-33 的 guard 診斷）、次數和時間（預設具名事件；計數器 member 的條件、寫法、上限狀態標 `final`、會歸零的計數器、成本、還沒驗證的事，D243、D416、D417、D421）、暫時代號、先查 Impact（含 P1-24 的行為差異，D147、D243）、主題和 review 留言串（D63–D65、D144、27）。
  - `review.md` 加第 13 到 16 項：IEEE 29148 的品質特性（單一需求九項、一組需求五項）、Lifecycle 合不合適和誤用、statement、Scenario 和關聯、主題、留言串和影響確認。
  - `get_changes` 的工具說明拿掉 `get_impact` 才有的 `decisionTables` 那一段（§1.3 原本的第一項），連同「值沿依賴遞移」那一句（受影響的節點只有 `get_impact` 回傳），改成一句指到 `get_impact`；`review.md` 讀變更集的第 1 步跟著改。
- **review**：獨立 review（Opus subagent）一個 blocker、五個該修，都照改了：事件錨點不能帶 `member`（原本的句型表寫錯）；`lifecycle.user_cannot_finish` 是資訊、不是缺陷（D296）；guard 檢查印出的假設照程式的字寫；D144（主題先放進只含主題的變更集 merge）補上，待確認問題的出處改成 D65；只改 `key` 仍然讓直接引用方受影響（21 §5）；`get_changes` 的說明。
- **測試**（`tests/skill-semantic-spec.test.ts` 加兩個，都確認過拿掉實作會失敗）：分組表列出目錄裡每一個工具、各一次（之後增減工具而沒改 skill 會失敗）；兩份文件各有 D266 和 P1-29 那一列點名的章節、四種錨點和九項品質特性。這兩個只檢查項目在不在，內容對不對靠 review。Lifecycle 的 JSON 範例用 `lifecycleFromKeyView` 和 `validateLifecycleElements` 跑過一次（合法），沒有留成測試。
- **自己定的判讀**（RFC 只列了題目、沒有逐字寫內容，還沒有經 owner 確認，見 §3）：
  1. EARS 六種句型各自對應到哪一種錨點（例如 state-driven 對 `invariant` 錨在狀態上、event-driven 對 `data` 或錨在事件上的 `invariant`、unwanted behaviour 對條件事件加 `condition` Rule）。
  2. Design by Contract 的前置條件拆成兩種：看資料的是 `condition`，看發動者的是 `permission`；後置條件是 `data`；順序不寫成前置條件（D232）。
  3. 「每條需求都要回答的失敗和例外問題」定成九題（觸發、缺漏或不合法的輸入、拒絕、做到一半失敗、重複、上限、同時操作、能不能結束、邊界）。
  4. 不該用 Lifecycle 的反例列七類；其中「使用者的工作流程不是主體」和「誤用的四個徵兆」是自己加的，其餘來自 11 §7.1、D260、D262、D416。
  5. 工具分組的 15 組和每個工具放哪一組：24 §1 的分組是共識、名稱在實作時決定，程式裡沒有「組」的欄位，分組只寫在 skill；Asset 和 Workspace 配置的工具也列進去（沒啟用或沒權限時本來就不會列出）。
  6. 審查準則把 IEEE 29148 的「一組需求」的特性套在一個 Feature 的 Rule 和整個變更集上。
  7. skill 沒有寫上限的環境變數名稱，只寫「上限是部署的設定」（D421）：Agent 調不了，而且 skill 的測試把反引號裡的大寫代碼當成 bedrock 的診斷代碼檢查。
  8. P1-33 的兩個判讀（§1.2.6）在 skill 裡寫成「目前檢查的讀法，不是確認過的決定」。
- **沒有驗證的**：skill 的內容沒有拿給 Agent 實際照著寫一次規格（驗收沒有要求；D266 寫明 dogfood 期間修訂）；合成的 Lifecycle（多個 member、計數器）在 skill 裡只有文字、沒有 JSON 範例，文字照 11 §7.2、§7.5 寫，沒有另外用 MCP 寫入跑一遍；發佈（npm、MCP SEP-2640）照計畫留到第 6 階段。

### 1.2.9 P1-28：權限的內容分類（2026-12-15，#184）

- **和先前的重疊**：這一列點名的四件事，規則在各資源的工作項目都已經做完，這次沒有改行為，沒有新的 D，沒有改 RFC：
  - 新資源的分類對應：`src/platform/change-sets/categories.ts`（Workspace 設定是 `config`；Story、Feature、Rule、Scenario、名詞、Lifecycle 是 `semantic`，D243；範例資料是 `fixture`；主題是 `topic`）。寫入照實際寫到的資源判斷（`change-sets.ts` 的 `requireCategories`），對不到分類的在那之前就拒絕（`categoriesOfChanges`，`change_set.unknown_resource`）。
  - 依權限列出 MCP 工具：`src/mcp/tools.ts` 每個工具的 `listing` 和 `toolListed`（P0-17 起，各資源加工具時各自填）。呼叫時的拒絕在服務（`auth.scope_denied`，帶 `requiredKeys`），MCP 和 HTTP 同一套。
  - Asset 的撰寫規則：任一分類的撰寫權限（D154），不需要核准（D249），P1-07 做的。
  - 各種錨點的定案權限：`reviews.ts` 的 `finalizeKeys`（P1-10、D167、D289）：`{ node }` 看 `semantic.finalize`，`{ topicId }` 看 `topic.finalize`，`{ resourceId }` 看那種資源的分類（Asset 是任一內容分類），`{ changeSetId }` 看變更集改到的分類，沒有時看 `changeset.merge`。
- **沒有做的**：`{scope:"workspace"}` 錨點（27 §3；D167：看 `config.finalize`）。Workspace 設定沒有內部 ID、不在衍生索引裡，`{ resourceId }` 錨不到它；P1-10 把這個錨點留到之後（`threads.ts` 的註解）。owner 在 2026-12-15 決定這次先不做，記在 §1.3。設定的修改仍然可以在變更集的留言串上討論：只改設定的變更集，`{ changeSetId }` 的留言串由 `config.finalize` 定案（這次的測試有涵蓋）。
- **做了什麼**（只有測試和一處註解）：
  - `tests/permission-categories.test.ts`（新檔，不需要資料庫）：產品登記的每種集合資源和 Workspace 設定對到的分類，Asset 和不認得的種類沒有分類；每個分類都有撰寫、核准、定案三個權限，Agent token 拿不到核准和定案；每個會寫入的工具都要在測試裡宣告範圍（新增寫入工具而沒宣告會失敗）；十個分類各自「只有這個分類的撰寫權限」和「有其他九個、沒有這一個」時列出的寫入工具；完全沒有撰寫權限時（核准、定案、流程類的權限全給）不列任何內容和 Asset 的寫入工具。
  - `tests/platform-projects-reviews.test.ts` 加「P1-28 權限矩陣」：有資源的四個分類（config、semantic、fixture、topic）各跑一次撰寫、核准、定案。每一格都用四個人：只有這個分類的撰寫、只有核准、只有定案，以及「其他所有權限都有、就是沒有這個分類的三個」；只有對的那一個人做得到，其他三個得到 `auth.scope_denied` 和正確的 `requiredKeys`。另外一個測試是 Asset：`ui.write`（這個階段沒有資源的分類）能寫，沒有任何撰寫權限的不能；只改 Asset 的變更集沒有人能核准（`approval.nothing_to_approve`）；錨在 Asset 上的留言串任一分類的定案權限能定案，撰寫、核准和流程類的權限不能（十個分類的撰寫和定案權限各自單獨試過）。定案那一欄 resolve、dismiss、改阻擋性都試。
  - `reviews.ts` 的註解原本把 Workspace 設定列在 `{ resourceId }` 能錨定的資源裡，改掉。
- **測試確認過會失敗**：分別弄壞九個地方（範例資料的分類對應、寫入的分類檢查、Asset 的撰寫檢查、核准的分類檢查、定案的權限檢查、Asset 的定案權限、一個工具的 `listing`、resolve 不檢查定案權限、把主題對到別的分類），新的測試每一次都有失敗的。
- **自己定的判讀**（見 §3）：
  1. 驗收的「每個分類」在服務那一層只跑有資源的四個分類；其餘六個分類（sketch、ui、design-system、dictionary、api、test）還沒有資源，只在「別人的權限加起來也不行」那一邊和工具列出的矩陣裡出現。之後的階段加資源時，要在 `permission-categories.test.ts` 的分類表和這個矩陣加上那個分類。
  2. 「呼叫不了對應的寫入工具」用服務層的拒絕證明（MCP 工具直接呼叫同一個服務）；經過 MCP 端點的拒絕只有先前各資源的測試（`platform-projects-mcp.test.ts`：設定、語意節點、範例資料、主題各一個工具），這次沒有把每個工具都經過端點跑一次。
  3. Workspace 設定的定案用 `{ changeSetId }` 錨點測（D167 的「改到的分類」），因為它自己的錨點還沒做。
- **review**：獨立 review（Opus subagent）沒有 blocker；一個該修的（Partition 錨不到沒有記下來，補進 §1.3）和幾個小地方（定案那一欄原本只試 dismiss；Asset 原本只各試一個分類；「涵蓋每個有資源的分類」的檢查原本恆真，改成和分類對應比對；這份文件寫錯拒絕的函式名稱）都照改了。它另外指出兩件這次沒有改的事：矩陣用的是成員的職責、不是 token（token 的選定權限由 `platform-projects-mcp.test.ts` 把關，見下面第 2 點）；影響確認串的定案（D148）不在這個矩陣裡（P1-14 的測試有）。
- **沒有驗證的**：PostgreSQL 上的矩陣只在 CI 跑（本機沒有 PostgreSQL）；`{scope:"workspace"}` 錨點要怎麼記版本和 digest、歸檔格式怎麼加，沒有看到 RFC 寫，做的時候要先確認。

### 1.2.10 P1-27：協作的 Workbench 畫面（2026-12-15 起，分幾個 PR）

- **開工時已經有的**：這一列點名的畫面裡，只有 Asset（變更集頁的 Asset 面板，P1-07）做了；另外有 P1-26 的語意規格分頁。主題、範例資料、留言串、收件匣、Impact、影響確認、`readiness` 在 Workbench 都沒有畫面（服務、HTTP 路由和 MCP 工具在各資源的工作項目做完了；主題和範例資料沒有讀取用的 HTTP 路由）。
- **第一個 PR（#185）：變更集頁的留言串**
  - `app/components/change-sets/ReviewThreadsPanel.vue`、`ReviewThreadItem.vue`：列出屬於這個變更集的 Review 留言串（`GET review-threads?changeSetId=`，和 merge 檢查數的是同一批），預設只列進行中的（`open`、`ready`），可以切到全部；每串顯示狀態、阻擋性、錨點、Decision 和每一則訊息（誰、經由哪個 token、狀態或阻擋性的變更）。能做的動作：開新的串（錨在變更集，選阻擋或不阻擋）、回覆、標成 `ready`、退回 `open`（要寫理由）、解決（可以同時記 Decision）、駁回、切換阻擋性。解決和駁回先確認。merge 或放棄之後的變更集仍然看得到留言串，回覆記的版本是目標 branch；這時不能再把串改成阻擋性（服務會拒絕，按鈕不出現）。
  - `app/utils/review-threads.ts`：哪些按鈕要出現（照 27 §2、D122、D125、D167、D288 的規則推，只是提示；服務才是把關的地方，被拒絕時畫面顯示服務的訊息並重讀）。
  - merge 前的檢查清單加一列 `merge.review_threads`（還有幾個阻擋的串沒收掉；頁面自己數，和服務的 `mergeBlockers` 同一個條件），`merge.impact_confirmations`、`merge.impact_finalizers` 先列成「merge 時才知道」（Impact 的畫面做了之後改成頁面自己知道）。
- **測試確認過會失敗**：把 `merge-checklist.ts` 還原成改之前的樣子，`tests/workbench-merge-checklist.test.ts` 新加的斷言會失敗；`tests/workbench-review-threads.test.ts` 測的是新檔 `review-threads.ts`，把其中的規則改錯（例如讓沒有定案權限的人能駁回）會失敗。瀏覽器測試（`tests/workbench-review-threads-browser.test.ts`）這個環境跑不了（見下面），只在 CI 跑，沒有示範過「沒有實作時失敗」。
- **自己定的判讀**（見 §3）：
  1. 變更集頁列的是「屬於這個變更集」的串（錨在變更集上的，加上在這個變更集的版本上開在節點、主題、資源上的），因為 merge 擋的就是這一批；在這一頁開新的串只能錨在變更集。錨在節點、主題、資源上的串要從各自的內容畫面開，那些畫面還沒做。
  2. 開新的串預設「阻擋」（27 §3、D126 的預設）。
  3. 沒有定案權限的人看不到「解決」以外的定案按鈕；開串的人自己可以解決但不能記 Decision（服務的規則）。錨在變更集或資源上的串，定案權限要看變更集改到的分類，頁面只用「有任何一個定案權限或 `changeset.merge`」當提示，可能出現按了被服務拒絕的按鈕，這時顯示服務的訊息。
  4. Agent 的訊息標出 token 名稱；Agent 開的串標「由 Agent 開」。
  5. 影響確認的串（`kind: impact`）不在這個面板，留給 Impact 的畫面。
- **這個 PR 沒有做的（留言串的部分）**：編輯和收回訊息、修改 Decision；寫訊息時挑 @提及 的對象（還沒做；成員和職責的 API 夠用，見 #187）；一次超過 100 串時用「載入更多」，沒有搜尋。
- **第二個 PR（#186）：變更集頁的 Impact 和影響確認**（只在開啟中的變更集顯示）
  - `app/components/change-sets/ChangeSetContent.vue`、`app/utils/change-summary.ts`：變更集頁的「改了什麼」（D182，核准的版本）。讀語意 diff（`…/changes`，核准等它讀到）寫出各狀態、各種類的數量，再依種類分組列出節點（名稱讀變更集版本的大綱，連到語意規格分頁；讀不到名稱時顯示 ID，不擋核准），寫出只改了 notes、來源、所屬的 Feature 或順序的；內嵌的例子列不另外列。Workspace 設定沒改時只寫一行，不是語意節點的檔案只寫數量（展開看路徑）。頁面順序是檢查清單、「改了什麼」、影響到誰、核准，完整的檔案路徑收在最下面。
  - `app/components/change-sets/ImpactPanel.vue`、`ImpactNodeLabel.vue`、`app/utils/impact-view.ts`：改了哪些節點寫在「改了什麼」，這裡不再列；受影響的資源依內容分類分組，每個寫出上游原因和確認的狀態（還沒列、等待確認、已確認、確認已失效和原因），這個變更集也改到的只寫數量、展開才列出（不用確認，D149）；分類沒有人有定案權限、或資源對不到分類時警告（D149）。每個分類的影響確認串顯示兩組清單（已調整、判定不受影響，D151）：還開著的是「現在確認會記下的」，確認過的是當時記下的；被之後的修改取代的節點標出來（D152）。可以開影響確認串（還有沒被涵蓋的受影響資源時）、在串裡回覆、標成 `ready`、退回；有該分類定案權限的人按「確認影響」（先確認框，送出時帶頁面讀到的 `writeSequence`）。節點名稱讀變更集版本的大綱，連到語意規格分頁。
  - 行為差異（只是補充，不縮小範圍）：決策表的（哪些區域結果不同）和 **P1-24 的 Lifecycle 行為差異**（狀態、見證路徑、落在變化上的 Rule、幾條測試路徑結果不同）都列在這個面板。P1-33 的「到不了的組合」沒有放進來（它是決策檢查的結果，不在 Impact 的回應裡）。
  - 合併前清單的 `merge.impact_confirmations`、`merge.impact_finalizers` 改成頁面自己知道（照 `impactMergeDiagnostics` 的條件讀同一份 `impact-confirmations`）；讀不到時退回「merge 時檢查」；讀到的不是變更集現在的版本（寫入序號、起點、head）時當成還沒讀到，讀到的比較新時補讀變更集。頁面知道會被擋時 merge 按鈕停用。
  - 順便修 #185 第二輪 review 留下的一點：變更集關閉之後，留言串的狀態改變（`ready`、退回、解決、駁回）不再帶 `at`（服務不要求；目標 branch 讀不到時帶了會被拒絕）。回覆和附 Decision 的解決照樣帶。
  - 測試確認過會失敗：`tests/workbench-impact-view.test.ts` 測新檔 `impact-view.ts`；`tests/workbench-merge-checklist.test.ts`、`tests/workbench-review-threads.test.ts` 新加的斷言在還原 `merge-checklist.ts`、`review-threads.ts` 之後失敗。瀏覽器測試 `tests/workbench-impact-browser.test.ts` 只在 CI 跑；它走的每個 HTTP 和 MCP 呼叫（開變更集、Agent 寫入、讀影響確認、開串、確認、再寫入之後服務自動重開一串）在本機對打包後的服務跑過一次。
  - 自己定的判讀：(6) Impact 面板只在開啟中的變更集顯示（影響確認只有開啟中的讀得到；關閉之後影響確認串目前沒有畫面可以讀）；(7) 影響確認串在這個面板裡用和一般留言串同一個元件顯示對話，定案只有「確認影響」；(8) zh-TW 的文案照 RFC 用英文的「Impact」當名稱（加進 i18n 的允許清單），「影響」留給一般的說法；(9) 行為相同但模型改過的 Lifecycle 照樣列一行，行為相同且沒改的不列。
  - 沒有做的：影響確認串只讀變更集的前 500 個留言串；頁面讀影響確認的時間點在伺服器 merge 前的同步之前，目標分支剛動過時頁面可能先顯示被擋（和核准那一項一樣，重新讀就對）；節點名稱最多讀 5000 個大綱節點，超過的顯示 ID；決策表差異只列區域和前後結果；Lifecycle 差異不列元素層級的改動和每一條路徑；確認時不能附留言；沒有定案權限的人看得到提示但看不到是誰能確認。
- **第三個 PR（#187）：收件匣**
  - `app/pages/projects/[slug]/inbox.vue`（專案的「收件匣」分頁）、`app/composables/useInboxUnread.ts`、`app/utils/inbox-view.ts`：列出 mention 到我（或我擁有的職責）的訊息（`GET inbox`，由新到舊），預設只看未讀，可以切到全部，一次 50 則，有「載入更多」。每一則顯示為什麼收到（提及我、提及我擁有的職責、兩者）、留言串的狀態、是不是影響確認串、誰寫的（Agent 的標出 token 名稱）、訊息內容；屬於變更集的可以打開變更集頁。讀不到的訊息（`content: "unavailable"`）照樣列出、可以標成已讀；標記刪除的訊息顯示狀態（歸檔前撤回的訊息，服務會把通知刪掉，通常不會出現）。
  - 讀取不會標成已讀（D150、服務的規則）：每一則自己標成已讀或標回未讀，或一次全部標成已讀（`POST inbox/mark`）。
  - 專案的分頁列在「收件匣」上顯示未讀數（`GET inbox/unread-count`；0 不顯示，超過 99 寫 `99+`）：進專案、換分頁、標過之後重新讀；沒有即時推送。不是成員、或專案的狀態不讓讀內容（設定精靈、還沒初始化）時不顯示這個分頁、也不讀未讀數；讀取失敗或剛換專案時不顯示數字。
  - 測試確認過會失敗：`tests/workbench-inbox-view.test.ts` 測新檔 `inbox-view.ts`（把規則改錯會失敗）。瀏覽器測試 `tests/workbench-inbox-browser.test.ts` 只在 CI 跑；它走的 HTTP 呼叫（開串並 mention 成員、mention 職責、讀收件匣、標已讀、讀未讀數、全部標成已讀）在本機對打包後的服務跑過一次。
  - 自己定的判讀：(10) 收件匣是專案裡的一個分頁（服務的收件匣是每個專案一份），沒有做跨專案的收件匣；(11) 預設只看未讀；(12) 打開收件匣或打開變更集都不會自動標成已讀，要自己標；(13) 不屬於變更集的留言串（開在長期分支的內容上）只列出來，寫明目前沒有畫面可以打開。
  - 沒有做的：寫訊息時挑 @提及 的對象（成員和職責的 API 已經夠用，不用加路由；留言串和影響確認串的表單都要加）；從收件匣打開變更集之後不會捲到那一串、也不會自動展開；未讀數不會自己更新（要換分頁或重新整理）；跨專案的未讀總數。
- **第四個 PR（#189）：寫訊息時挑提及對象**（27 §5、D150、D293、D295）
  - `app/components/change-sets/MentionPicker.vue`、`app/composables/useMentionCandidates.ts`、`app/utils/mention-targets.ts`：留言串的每個表單（開新串、回覆、標成 `ready`、退回、解決、駁回、切換阻擋性）和影響確認串的表單（開串、回覆等）都可以挑要通知的成員和職責；送出時帶 `mentions`，內文不解析。候選是專案的成員（`GET members`，一頁讀一次）和職責（頁面已經讀的那一份），可以用文字篩選；選到 50 個（`REVIEW_MENTION_MAX`，測試釘住頁面的上限和服務的一樣）就不能再選。開影響確認串時寫明系統會自動提及有該分類定案權限的職責（D148）。
  - 測試確認過會失敗：`tests/workbench-mention-targets.test.ts` 測新檔 `mention-targets.ts`（把規則改錯會失敗）。瀏覽器測試 `tests/workbench-mention-picker-browser.test.ts` 只在 CI 跑。
  - 自己定的判讀：(14) 帶提及的訊息送出失敗之後重讀候選（對象可能剛被移出專案，服務會整則拒絕，`review.mention_not_found`）；(15) 重讀之後已經不在候選裡的對象從選取裡拿掉，並寫出拿掉了誰；(16) 自己也列在候選裡（服務不擋提及自己）；(17) 順序照服務回的，先成員、後職責；(18) 挑選的區塊預設收合，展開才畫出候選。
  - review：獨立 review（Opus subagent）找到一個該修的：在篩選框按 Enter 會把外層的表單送出去（訊息帶著挑到一半的提及送出）。已經修掉，瀏覽器測試加了「按 Enter 不會送出」的檢查。
  - 沒有做的：影響確認面板的「確認影響」按鈕不帶那一串表單裡挑的提及（確認時本來就不能附留言）；成員很多時沒有分頁，只有文字篩選。
- **第五個 PR（#190）：主題和範例資料的面板**（10 §2–§4、19 §4、D9、D122、D142、D251）
  - 讀取用的 HTTP 路由（`src/server/topics-http.ts`、`src/server/fixtures-http.ts`）：`GET change-sets/:changeSetId/topics`、`topics/:topicId`、`fixtures`、`fixtures/:fixtureId`，呼叫既有的服務，所有成員都能讀（D122）。沒有寫入的路由：主題和範例資料只由 Agent 透過 MCP 撰寫（D9），`tests/server-route-table.test.ts` 釘住這兩種資源沒有 GET 以外的路由。MCP 的 `list_topics`、`list_fixtures` 和 ID、狀態的 schema 改成用這兩個模組的，工具的輸入 schema 沒有變。
  - `app/components/change-sets/TopicPanel.vue`、`FixturePanel.vue`、`ReferenceNodeList.vue`、`app/utils/topic-fixture-view.ts`：開啟中的變更集頁多兩個只能讀的面板，放在 Asset 面板後面。主題：列出標題和狀態，可以只看進行中、已封存，或包括已刪除的；展開一個才讀內容，顯示想法簡述、user story 草稿、連結（只當文字）、參考資料（讀一次變更集的 Asset 列表，顯示名稱和類型；點陣圖在新分頁開啟，其他類型下載，做法和 Asset 面板一樣；已刪除或找不到的寫明）、用 `derivedFrom` 指向它的語意節點（連到語意規格分頁）。範例資料：列出名稱；展開一份顯示縮排的 JSON（超過 100,000 個字元只顯示開頭並寫出來）、型別（名詞）、引用它的 Scenario。變更集的內容一變就重新讀。
  - 測試確認過會失敗：`tests/platform-projects-topics-fixtures-http.test.ts`（已加進 `scripts/test-plan.mjs` 的 PostgreSQL 清單）、路由表、`tests/workbench-topic-fixture-view.test.ts` 各有把實作改錯之後失敗的示範，細節在 PR 的說明。瀏覽器測試 `tests/workbench-topics-fixtures-browser.test.ts` 只在 CI 跑。
  - 自己定的判讀：(19) 面板放在變更集頁、只在變更集開著時顯示（比照 Asset 面板，D251；服務只讀得到開啟中的變更集）；(20) 沒認得的查詢參數忽略、認得的參數值不對才回 400（和語意讀取的路由一樣；Asset 的路由對 `includeDeleted` 的解析寫法不同，沒有去統一）；(21) 讀一個的路由不另外檢查 ID 的格式，交給服務回 not found；(22) 主題的連結只顯示文字，不做成可以點的連結（repo 沒有審過的外部連結元件）；(23) 引用的語意節點顯示種類和 ID，不顯示標題；(24) 一次只展開一個，主題的篩選是單選；(25) JSON 顯示的上限是 100,000 個字元；(26) Asset 列表只在展開的主題有參考資料時才讀，已刪除的 Asset 不給開啟的連結；(27) 篩選的預設選項叫「未刪除的」，Asset 面板同一個篩選仍然叫「目前的」，沒有動它。
  - review：獨立 review（Opus subagent）沒有 blocker；該修的一個（主題的參考資料原本只顯示 Asset 的 ID，10 §2、D153 的截圖和手繪稿看不到）已經修掉，小地方（列表的 key、用字、註解、瀏覽器測試裡「剛好讀一次」的判斷）一併改了。它另外指出從面板開不了主題的留言串（主題的待決問題，D65），這次沒有做，列在下面。
  - 沒有做的：已經 merge 進長期分支的主題和範例資料沒有畫面（服務只讀開啟中的變更集）；從這兩個面板開以主題或範例資料為錨點的留言串（D65），這些串目前只會出現在變更集頁的留言串面板；主題和範例資料很多時沒有分頁（服務一次給全部）。
- **第六個 PR（#192）：變更集頁的交接準備度（`readiness`）**（18 §2、§2.1，01 §3 的 G2，11 §7.4，D84、D126、D265、D387、D393）
  - RFC 只寫 `readiness` 是讀一個範圍的交接時算出來的，沒有寫變更集頁怎麼呈現。2026-12-15 把四個選項提給 owner（按「檢查」才讀、打開頁面就讀、放在語意規格分頁、這一階段不做），owner 在 2026-12-16 選定第一個（「選 1，按檢查才讀」）。
  - `app/components/change-sets/ReadinessPanel.vue`、`app/utils/readiness-view.ts`：開啟中的變更集頁多一個只能讀的「交接準備度」面板，放在 Impact 面板後面。打開頁面時讀變更集的語意 diff（`GET change-sets/:id/changes`）和變更集版本的大綱（`GET semantic?changeSetId=…&kinds=feature,scenario,lifecycle&includeDeleted=true`），列出這個變更集改到的交接範圍；按「檢查」才對每個範圍各讀一次 `GET handoff?scope=…&changeSetId=…`，一個接一個讀，顯示阻擋幾項、建議幾項、幾項由 Decision 豁免，展開看每一項的種類、訊息（經過 `SpecFindings`）、所在的節點（連到語意規格分頁）、來自哪一串留言串或由哪個 Decision 豁免（顯示 ID）。變更集的內容變了，讀過的結果標成過期，不自動重讀。面板寫明這是從開著的變更集讀出的預覽、標成未核准（D84），`readiness` 本身不擋 merge，阻擋的項目擋的是正式交接（G2）。沒有改伺服器，沒有新的路由。
  - 範圍怎麼推（`readinessScopes`）：改到的 Feature、Lifecycle 自己是範圍；改到的 Rule 算進所屬的 Feature，Scenario 算進它示範的 Feature 和它示範的 Rule 所屬的 Feature，對不到的自己當範圍；例子列（diff 裡是自己的節點，D357）算成持有它的 Scenario 被改；搬到另一個 Feature 的 Rule 新舊兩個 Feature 都算；這個變更集刪掉的 Rule 和軟刪除的 Scenario 算進還在的 Feature；已刪除的節點不當範圍，只寫出有幾個。
  - 測試確認過會失敗：`tests/workbench-readiness-view.test.ts` 測 `readiness-view.ts`，每條規則改錯都有對應的測試失敗（清單在 PR 的說明）。瀏覽器測試 `tests/workbench-readiness-browser.test.ts` 只在 CI 跑。
  - 自己定的判讀：(28) 範圍的清單打開頁面就讀，只有交接等按了才讀；(29) 上面那一段的對應規則（Rule 和 Scenario 算進 Feature、示範兩個 Feature 的兩邊都算、對不到的自己當範圍、例子列算 Scenario、搬移的 Rule 兩邊都算）；(30) 刪掉的 Rule 和 Scenario 算進還在的 Feature，在 base 就已經刪除的不算；(31) 只改 `notes` 或只改 Rule 順序的不列（`readiness` 只看診斷、覆蓋和留言串），只改來源（`derivedFrom`）的要列（失效的關聯會進阻擋）；(32) 只是用到被改的名詞、決策表或其他定義，或 Rule 錨定被改的 Lifecycle 的 Feature 不列，面板一直寫著這一點；(33) 上限：語意 diff 和大綱各讀最多 10 頁、一頁 500 個，一次按鈕最多讀 20 個範圍，讀失敗的下一次先重讀，超過時面板寫出來；(34) 全部檢查過之後按鈕變成「從頭重新檢查」（留言串和 Decision 改了不會改變變更集的版本，結果不會自己過期）；(35) 範圍清單還在重讀、或和現在的版本對不上時不能按「檢查」和「重試」，檢查途中版本變了，這一批剩下的不讀；(36) 項目的訊息經過 `SpecFindings` 顯示（介面語言的句子在外面，伺服器的原句在「詳細資料」）；(37) zh-TW 叫「交接準備度」，RFC 的「正式交付」在介面上寫成「正式交接」（「交付」是用語檢查不准用的譯法）。
  - review：獨立 review（Opus subagent）兩輪，沒有 blocker。第一輪該修的：範圍原本從 Impact 的出發點推，只改例子列的變更集會被說成沒有東西可以檢查，搬移的 Rule 不會列（改成讀語意 diff）；清單和版本可能對不上；預覽的說明寫「還沒有核准」在核准齊了但還沒 merge 時是錯的；進度寫成「正在檢查第 0 個」。第二輪該修的：刪掉的 Rule、Scenario 只數數量，它原本所屬或示範的 Feature 沒有列出；沒有範圍時的文字在只有刪除或只改 notes 時不對。都修掉了。
  - 沒有做的：(32) 那些間接受影響的 Feature；Scenario 的 `demonstrates` 從 Feature A 改成 B 時只列 B（diff 不帶改之前的 `demonstrates`），例子列搬到另一個 Scenario 時同樣只算新的；檔案整個移除（不是軟刪除）的 Scenario 不在大綱裡，對不到它示範的 Feature；長期分支上的 `readiness`（面板只讀開啟中的變更集的預覽）；從項目直接打開對應的留言串或 Decision；讀一次交接要花多久、範圍很多時的耗時沒有量。
- **目前的狀態（2026-12-16）**：#185、#186、#187、#189、#190、#192 都 merge 了，分支 `feat/p1-27-review-threads`、`feat/p1-27-impact`、`feat/p1-27-inbox`、`feat/p1-27-mention-picker`、`feat/p1-27-topics-fixtures`、`feat/p1-27-readiness` 和各次的文件分支（`docs/p1-27-handoff`、`docs/p1-27-mentions-topics-fixtures`、`docs/p1-27-readiness`）可以刪。P1-27 這一列點名的畫面都做完了。
- **P1-27 還沒做的**：這一列點名的畫面沒有剩下的。沒有排進任何一項、各 PR「沒有做的」列過的：已經 merge 進長期分支的主題和範例資料的畫面；從主題和範例資料的面板開以它們為錨點的留言串（D65）；長期分支上的 `readiness`；不屬於變更集的留言串的畫面；（這一列沒有點名，可做可不做）P1-33 的「到不了的組合」在決策檢查畫面的顯示。
- **不在這一項裡的**：`{scope:"workspace"}` 錨點和 Partition 錨不到留言串（§1.3），owner 沒有說要做。
- **沒有驗證的**：這個環境下載不了 Playwright 的 Chromium（下載位址被擋），畫面沒有在真的瀏覽器裡看過，只有 CI 的瀏覽器測試（#189、#190、#192 也一樣）；#185 到 #187 的面板用到的每個 HTTP 呼叫在本機對真的服務跑過一次，回應格式和畫面假設的一致；#190 的瀏覽器測試只有準備步驟（Agent 透過 MCP 寫入、從新路由讀回來）在本機跑過，後來加的 Asset 上傳沒有在本機跑；#192 的面板讀的語意 diff 沒有對 HTTP 路由直接打，只用同一個服務的既有測試確認形狀（只改例子列、搬移的 Rule）。很多串、很長的串、很多成員或很多主題時的效能沒有量。本機沒有 PostgreSQL，PostgreSQL 上的測試只在 CI 跑。

### 1.2.11 P1-02：spec-tool 回歸基準（2026-12-16）

- **做了什麼**（只有文件和測試，產品程式沒有改，沒有新的 D，沒有改 RFC）：
  - [對照表](../../tests/spec-tool-regression.md)（原本在 `docs/plan/p1-02-spec-tool-regression.md`，那裡留一個指過去的連結）整份照基礎重構之後的格式改寫：spec-tool c153b6b `src/v1/` 的 15 個測試檔、73 個案例，保留 7、改寫 39、不搬 27；另外有 G1、G2 子案例的對應、spec-tool 錯誤碼對到 specdesk 診斷的表，以及結束條件 1 功能清單各自落在哪個測試。
  - `tests/spec-tool-regression.test.ts`（新檔，不需要資料庫）：保留和改寫的 46 個案例各一個測試，名稱開頭是案例代號；最後一個測試讀對照表，檢查 73 列、代號不重複、各檔案的案例數、有測試的代號和「保留、改寫」的列一致、「不搬」的列沒有落點、統計表的數字對得上。
  - spec-tool 的原始碼照[起點](phase-1.md#起點)取得，放在 `.reference/spec-tool-c153b6b/`（不進版控）；雲端環境拿得到。
- **測試確認過會失敗**：分別弄壞十五個地方（`constrains` 指向自己的 Feature、關係目標的種類、單行檢查兩處、重複的關係、重複 ID、目標不存在的等級、目標已刪除、`constrains` 指向自己、舊的 `steps` 欄位、內容沒變不寫入、revision 檢查、revision 衝突的代碼、Gherkin 的 `@spec:id:` 和 `@spec:demonstrates:`），每一次都有對應代號的測試失敗。有三次單獨弄壞沒有測試失敗，原因都查過：只拿掉批次裡的 revision 比對時，儲存層的比對仍然擋下（兩處一起拿掉 C5 才失敗）；拿掉「移到原位直接回傳」時，內容沒變不寫入仍然讓結果是空的；另一處代碼這些測試走不到。
- **自己定的判讀**（見 §3）：
  1. 回歸測試打服務那一層（`applySemanticBatch`、讀取、衍生索引和驗證），不經過 MCP 端點；請求形狀的子案例（不認得的 op、多的欄位、`data` 不是物件）用 MCP 的輸入 schema（`semanticBatchSchema`）驗，因為這些在 schema 那一層擋。
  2. 一個案例一個測試，全部放在一個檔案，加一個把對照表和測試綁在一起的檢查；之後改對照表或測試而沒有同步會失敗。
  3. 每個案例只有一種處理。第一版把混合的案例照第一個算（15、32、26），這一版照主要的處理重新歸類，所以數字不同。
  4. D336 之後的歸類：K1、K3、K4、K5、K6 改寫成 Rule 的 `constrains`；K2（Contract 內繼承範圍）不搬，因為沒有這個機制了；Y1–Y7 改寫成 Rule 在 Feature 之間移動和改 `constrains`（Y3 原本的衝突在 D336 之後不存在，Rule 的 `constrains` 可以指向另一條 Rule）；Y8 不搬。
  5. 步驟順序：S5 改寫成「結構上不可能」（三段結構，D331）；P4（順序錯誤的補償）不搬。
  6. W2（已有 Workspace 時拒絕再初始化）不搬：行為還在，但不屬於語意模型，`tests/platform-projects-workspace-config.test.ts` 已有。N1 不搬，理由寫在表裡。
  7. 「落點」欄寫實際的測試檔，不寫工作項目編號。
- **過程中看到、沒有動的**（讀程式和跑測試看到的，不在這一項的範圍）：
  - 已刪除的 Feature 底下的 Rule 即使本身也刪除了，驗證還是對那個 Feature 報一筆 `validation.target_deleted` 警告。
  - `applySemanticBatch` 直接呼叫時不檢查操作上多的欄位（靜默忽略），`data` 是 `null` 時丟 `TypeError`；經過 MCP 和 HTTP 時輸入 schema 先擋掉，所以使用者碰不到。
- **review**：獨立 review（Opus subagent）沒有 blocker。照改的：這份文件把 W2 寫錯；P4 的理由改成指到實際的測試檔；J1、J2、U5 寫明測的是整批全有或全無，不是寫到一半的復原；K5 補上還在的引用方只得到警告；一處只檢查「有被拒絕」的斷言改成檢查代碼；對照表檢查補上代號重複和被跳過的測試。沒有改的：W7 留在「保留」（review 認為比較像「改寫」，因為 spec-tool 是拒絕整個 Workspace，specdesk 是 `validate` 報診斷）；結束條件 1 寫「對照表放在測試旁邊」，表搬到 `tests/spec-tool-regression.md`（CI 的範圍判斷把 `docs/` 底下的檔案當成只改文件，表放在那裡改了不會跑這個測試）。
- **沒有驗證的**：PostgreSQL 上沒有跑（這個測試不碰資料庫）；spec-tool 的測試沒有在 spec-tool 自己的環境跑過，對照是讀原始碼做的。

### 1.2.12 P1-31：結束條件 1–3 的端到端驗收（2026-12-16）

- **做了什麼**：
  - Workbench 的語意規格分頁在 Story、Feature、Rule、Scenario 等節點上有「在這個節點上開留言串」（D422）：看長期分支時串不屬於任何變更集、擋交接；看開著的變更集的預覽時屬於那個變更集、擋 merge；Scenario 可以選例子表的一列。已 merge、已放棄的變更集的預覽只能看、不能開。共用變更集頁的 `ReviewThreadsPanel`，變更集頁的行為不變。
  - `tests/platform-projects-phase1-acceptance.test.ts`：結束條件 2 的七步，SQLite 和 PostgreSQL 各一次（D430、D431）。
  - `tests/workbench-spec-threads-browser.test.ts`：第 3 步人在畫面上的操作，只在 CI 跑。
  - `tests/lifecycle-exit-sync-cost.test.ts`：結束條件 3 原本沒有測試的三點（slice A 的 26 條 Rule、C2、C3）。
  - [驗收報告](p1-31-acceptance.md)寫明每一步在哪個資料庫、怎麼跑、本機或只在 CI。
- **自己定的判讀**（見 §3）：
  1. 試作的 `R-open-who` 是錨在狀態上的權限 Rule，現在的格式不允許（權限錨點只能錨事件），轉成沒有錨點的 Rule。
  2. 第 6 步「`readiness` 有內容」照實際的情境斷言 `advisory` 的三種項目（事件、狀態沒有用語，介面 Feature 的 Rule 沒有驗證依據）；情境沒有刻意放會擋的東西（D426 (3)）。
  3. 第 5 步「等待時間還沒過不歸檔」在等待時間結束前最近一次離峰時段的下一分鐘跑（第一次看到專案時只算最近一小時內的時段）。
  4. C2 只驗了 Rule 的錨點不用改：試作的 Rule 沒有決策表條件和 `eventPath`，結束條件 3 那一點的這兩項靠既有的 F-04b 測試。
- **review**：獨立 review（Opus subagent）一個 blocker 照改（zh-TW 標題漏了「Review」，`tests/workbench-copy.test.ts` 會擋）；照改的還有第 5 步的時鐘、第 6 步 `readiness` 的斷言太弱、瀏覽器測試改在變更集的預覽上開串、關掉的變更集不能開串、例子列標題的雙向隔離、分頁之後不帶 `pinned` 的斷言、20 個條件事件的對照。沒有改的：語意規格頁的 `THREAD_NODE_KINDS` 是伺服器 `NODE_KINDS` 的複本，目前一致，沒有東西讓兩邊同步（記在 §1.3）。
- **沒有驗證的**：瀏覽器測試本機沒有 Chromium，只在 CI 跑；本機的 PostgreSQL 是 16，CI 是 17；`smoke:package`、`smoke:server` 沒有在本機跑。

### 1.2.13 P1-31 之後的實作（2026-12-16 起，各自一個 PR）

- **D423：範圍外公式的已知矛盾擋交接**（18 §2.1）：
  - **做了什麼**：`readiness.ts` 把 D411 的「依賴鏈上範圍外的決策表」推廣成「決策表或公式」：持有展開定義的範圍外 Rule → 那條 Rule 檔案裡要算的位置（表是 `/decisionTable`，公式是 `/expression/formulas/<id>`，`expandedDefinitionPositions`）。已知矛盾在這些位置（或底下）時列進 `blocking`；那條 Rule 上的豁免照 D411 的規則算（寫了 `finding` 的看位置，沒寫的看現在涵蓋不涵蓋這些位置上的矛盾）。`context.ts` 讀豁免和略過覆蓋的節點改用同一份清單。公式在 Rule 檔案裡的位置抽成 `expression-format.ts` 的 `definitionPath`，和 `expression-sampling.ts` 回報的位置同一個寫法。MCP `get_implementation_context` 的說明照改。
  - **自己定的判讀**（見 §3）：
    1. 算的是公式自己位置上的已知矛盾；展開的 Predicate 只算報在它位置上、歸屬依賴的公式的超出值域（公式自己的值域主張沒有抓到、Predicate 抽樣時碰到的那種，D314），它的其他診斷、性質和持有它的 Rule 上沒有展開的公式不算。第一版只算公式，獨立 review 指出 Predicate 位置上的那筆照 D423 的理由一樣是「在交接裡看不到」，改成也算。
    2. 位置比對是「完全相同」或「在它底下」（`位置/` 開頭），和 D411 的表一樣。
    3. 同一條 Rule 同時持有展開的表和公式時，各個位置都算；豁免寫了 `finding` 的，落在任一個位置就算，只涵蓋它寫的那一筆。
  - **測試**：`tests/handoff-context.test.ts` 新增三個：直接給 readiness 展開和診斷，算哪些位置、哪些不算（含 Predicate 的位置和同一條 Rule 的表和公式）；只用字面值的公式上沒有寫 `finding` 的豁免，涵蓋時算、改好之後不再列；和一個完整的情境：範圍外的 Rule 持有兩個宣告非負的公式，只有一個沿依賴展開；只有展開的那個的矛盾擋、記錄它的豁免改列 `advisory`、別的公式的豁免和開著的串不算、改好之後不擋、豁免列成沒有效力。拿掉公式的位置時這個測試會失敗（確認過）。

- **D425：Agent 讀得到的檢查結果**（24 §1）：
  - **做了什麼**：(1) MCP 的 `get_semantic_node`（`semantic.ts` 的 `node`、`nodeByKey`）讀有決策表的 Rule 時帶決策表的檢查結果（`decisionTableCheck`）；讀沒有刪除、有例子表的 Scenario 時帶 `boundaries`：它示範的（覆蓋的 `scenarios` 欄有它）或例子列算到的每條 Rule，附上那條 Rule 的邊界覆蓋和沒涵蓋的邊界（建議的例子列換成名詞的 `key` 和標題，和 Workbench 的 Rule 檢視同一份）。(2) 新工具 `get_coverage(at, feature, offset, limit)`：呼叫 `semanticViews().traceability`，回應和追溯矩陣的 HTTP 讀取相同；權限照交接（`content.read`，所有成員）。`McpServices` 加上 `semanticViews`。名詞被誰引用（`referencedBy`）、標題的計算從 `semantic-views.ts` 搬到 `src/platform/semantic/node-extras.ts`，兩邊共用。這三項都在變更集 head 的索引上算（`ChangeSetReader.headIndex`：資料庫記的 head commit，從 Git 物件讀，和 Workbench 讀變更集同一條路，照 tree 快取，不拿變更集的鎖），節點本身照舊從 worktree 讀。skill 的 SKILL.md（工具分組）、authoring.md 第 1 節、review.md（怎麼讀、第 7、9、10 項）照改；24 §1 的工具表那一列和「讀取」那一條寫上實作。
  - **自己定的判讀**（見 §3）：
    1. MCP 讀名詞也帶 `referencedBy`：24 §1 結構化內容「讀取」那一條也寫了「名詞附上……被誰引用」，和 D425 (1) 是同一種缺漏，一起補。
    2. Scenario 的邊界是 Rule 的邊界覆蓋（整個 Workspace 算到那條 Rule 的例子列），不是只算這個 Scenario 的列：建議的例子列只能用整份覆蓋那一份（共用抽樣預算），單算一個 Scenario 會和 Workbench、追溯矩陣不一致。列哪些 Rule 是「示範」或「例子列算到」，`via` 寫出是哪一種；沒有門檻也沒有值域端點的 Rule 不列，有例子表但一條都沒有時是空陣列。
    3. 邊界覆蓋和建議列不看 Decision，所以 MCP 這邊用不帶留言串的覆蓋（`coverageWithoutDecisions`，每份索引算一次），不去讀留言串。
    4. 工具名稱 `get_coverage`（24 §1 寫「名稱照樣在實作時決定」）；來源和交接一樣用 `at`，可以讀長期分支或開啟中變更集的最新寫入。
    5. 規格 mutation 不在 D425 裡，MCP 照舊讀不到（skill 照寫）。
    6. Scenario 每條 Rule 的 `findings` 只列沒涵蓋的邊界（`example.boundary_uncovered`），不像 Workbench 的 Rule 檢視列出那條 Rule 所有的覆蓋發現（正規化提示、空的 invariant 錨點範圍）：欄位是邊界，其他發現在 `get_coverage`。
    7. 決策表檢查、邊界和被誰引用從變更集 head 的索引讀，不從 worktree 建：review 指出 worktree 的索引每次都重建（不進快取），讀一個 Scenario 就要重算整份覆蓋，Rule 的決策表檢查也在變更集的讀鎖裡跑、會拖住寫入。每次寫入都 commit，所以 head 和 worktree 的內容相同；代價是和節點本身的讀取是兩次分開的讀取，中間有寫入時這幾項可能來自較新的 head（工具說明寫了）。
  - **測試**：`tests/platform-projects-semantic-views.test.ts`：MCP 讀 Scenario 的 `boundaries` 和 Workbench Rule 檢視的邊界、建議列相同，沒有門檻的 Rule 是空陣列，沒有例子表、標記刪除的 Scenario 和其他種類不帶；只被例子列算到的 Rule 的 `via` 只有 `examples`；MCP 讀 Rule 的 `decisionTableCheck`（main 上的表和變更集裡新寫的表）、讀名詞（用 ID 和 key）的 `referencedBy` 和 Workbench 相同；`get_coverage` 在 main 和變更集上和 HTTP 的追溯矩陣相同、篩選、分頁和各種拒絕；沒有任何權限的 token 也列得到。拿掉 `decisionTableCheck` 或 `boundaries` 時測試會失敗（確認過）。獨立 review（Opus）沒有阻擋問題，五點該修的照改：索引改讀 head（判讀 7）、說明寫準、判讀 6、補測試。`tests/mcp-tools.test.ts` 把它列進不帶 `changeSetId` 的工具。

- **D427：兩個固定的 Lifecycle 上限跟著設定走**（11 §7.2）：
  - **做了什麼**：`check-limits.ts` 加上整合層檢查的上限（`lifecycleAnalysisLimitsFor`：工作量的 5 倍、快照數 1/200、轉換數 1/40）和 `eventPath` 重放的工作量（`eventPathReplayWorkFor`：1/4），`setCheckLimits` 時跟著換算。`lifecycle-lint.ts` 的常數 `LIFECYCLE_ANALYSIS_LIMITS` 改成 `lifecycleAnalysisLimits()`，`event-path.ts` 的 `EVENT_PATH_REPLAY_MAX_WORK` 改成 `eventPathReplayMaxWork()`，都讀生效的設定。預設 4,000,000 之下是原本的 20,000,000 / 20,000 / 100,000 和 1,000,000。README 的設定表、11 §7.2、bedrock 盤點表照改。
  - **自己定的判讀**（見 §3）：
    1. 整合層的快照數和轉換數也跟著設定走（D427 只寫工作量）：只放大工作量時，調高設定的大模型會改在快照數或轉換數停下，D427 的理由（只在這裡回報「檢查沒有完成」）一樣成立。比例照預設值換算，預設之下數字不變。
    2. 用完時的訊息和 `define()` 一樣寫出設定的名稱和現在的值（D421 第 (6) 點的做法）；整合層只在用完的是快照數、轉換數或工作量時寫，重放另外寫明它用的是設定的 1/4。
  - **測試**：`tests/lifecycle-lint.test.ts`：預設之下的數字；設定調到 8,000,000 時，預設之下查不完的 13 個切換變成查得完；調到 1,000,000 時 12 個切換在轉換數停下，調到最低的 10,000 時 9 個切換在快照數停下，訊息都寫出設定。`tests/event-paths.test.ts`：重放的預算是設定的 1/4，剛好夠時走完、少一單位時停下，訊息寫出設定。`tests/platform-config.test.ts`：設定生效和清掉時兩個新的上限跟著換。獨立 review（Opus）沒有阻擋問題，該修的一點照改（說明時間跟著設定變），小建議補了測試和 README。
  - **沒有量的**：整合層檢查和重放在預設之下最久約 5 秒、1.2 秒（F-05 時量的），調高設定時大約按比例變長；D427 實作時沒有在其他設定下重量。調低設定時整合層的快照數、轉換數上限和重放也一起降（以前不會）。

- **D429：狀態謂詞 `enabled`、`deadEnd` 照 guard 判斷**（11 §7.4）：
  - **做了什麼**：`bedrock/lifecycle` 的 `verifyLifecycleAssertions` 帶 `allowTransition` 時，每個被分析的宣告（巢狀的 `defs` 也是）自己的、沒有 `member` 的 `enabled` 和 `deadEnd` 也照那個宣告的過濾判斷（guard 抽象只拿掉根宣告的邊）：被濾掉的事件不算可用，不是 final、可用的事件全部被濾掉的快照是 `deadEnd`（`model-predicates.ts`，每檢查一條邊扣一單位工作量；`model-assertions.ts` 每個求值的地方都帶上過濾）。specdesk 的 guard 抽象本來就把 guard 拿掉的邊交給這個過濾，程式不用改，只補了說明。bedrock 的 README 和 11 §7.4 照改。
  - **自己定的判讀**（見 §3）：用 `member` 選的謂詞照那個 member 自己的模型判斷、不看過濾。過濾看的是根的快照和根事件，member 的模型上沒有對應的邊；D429 的例子和理由都是根上的謂詞。
  - **量測**（雲端開發環境，Node 24）：`specdesk-spec` 唯一的 Lifecycle（128 組、2 種被拿掉的邊）跑 30 次，guard 檢查的中位數改之前 11.2 毫秒、改之後 10.0 毫秒，工作量 11,905 → 12,947；「有未解的衝突時不能 merge」改之前在 guard 之下不成立，改之後 7 條 assertion 都成立。bedrock 的合成模型（N 個各 4 個狀態的計數器，不變式 `not deadEnd`、結果不變）：6 個 312 → 323 毫秒、8 個 8.6 → 8.9 秒，多約 3%。原本因為只看模型而在 2 個快照就失敗、現在成立的 invariant，要走完整個可達圖（8 個計數器約 8.5 秒），和任何成立的 invariant 一樣。
  - **測試**：`packages/bedrock/src/lifecycle/model-assertions.unit.test.ts` 新增 7 個（根上被濾掉的 `enabled`、出口全被濾掉是 `deadEnd`、final 不算 `deadEnd`、`member` 選的 `enabled` 和 `deadEnd` 不看過濾而根上的 observable 看、transition 的 `when` 和 `assert`、`response` 的 `when` 和 `assert`、巢狀宣告自己的過濾）；原本「過濾時狀態謂詞看模型」的測試改成新的結論。`tests/guard-abstraction.test.ts` 新增一個：`not enabled` 的 invariant 在 guard 擋住時從不成立改列資訊，`not deadEnd` 在 guard 拿掉所有出口時改成不成立並附上反例的值。改回舊的 bedrock 時兩邊的新測試都會失敗，拿掉 transition 和 `response` 的 `when` 帶的過濾時新測試也會失敗（確認過）。specdesk-spec 本身不在這個 repo，驗收的情況由 `guard-abstraction.test.ts` 用同樣形狀的模型重現。獨立 review（Opus）沒有阻擋問題，該修的兩點照改（說明寫準是每個被分析的宣告、補 transition 和 `when` 的測試），小建議一起改。
  - **沒查清的**：跑 13 個 Lifecycle、guard、衝擊、覆蓋、交接相關的測試檔時，第一次有一個隨機性質測試（`lifecycle-elements-properties` 的「隨機模型：對回元素之後……」）失敗，輸出沒有留下；之後整批重跑兩次、單獨跑 31 次都沒有重現。這個測試不經過 guard 抽象，原因不明（可能是機器忙時的逾時）。

### 1.2.14 第一位平台管理員改用一次性連結（2026-12-16，D433、D434）

- **為什麼**：owner 把 specdesk 架在 homelab 之後，覺得進主機下 `specdesk account create --admin` 太麻煩；同意的方向是平台沒有任何帳號時伺服器印一次性連結，不建臨時帳號，CLI 保留（D433）。
- **做了什麼**：`AccountService` 加 `issueFirstAdminLink`、`inspectFirstAdminLink`、`createFirstAdmin`（連結只在記憶體）；`src/server/first-admin.ts` 在啟動時印連結、到期時重印（`server/plugins/project-runtime.ts` 取代原本「用 CLI 建立」的說明）；`POST /api/auth/first-admin-link`、`POST /api/auth/first-admin` 不需要登入；頁面 `app/pages/setup-admin.vue`。
- **自己定的細節**：D434 的八點（見 §3），RFC 29 §2 標〔推得：D434〕。
- **測試**：`tests/platform-first-admin.test.ts`（SQLite、PostgreSQL：建立、作廢、過期、換新、CLI 建帳號後作廢、同時送出只有一個成立、啟動和到期時印連結、HTTP）；`scripts/smoke-server.mjs` 檢查印出的連結用第一個設定的 origin、能用，CLI 建帳號之後回 410。拿掉 PostgreSQL 的表鎖時同時送出的測試三次失敗兩次。
- **沒有測的**：頁面的瀏覽器測試（雲端環境沒有 Chromium，沒有新增）。

### 1.2.15 語意規格頁的版面（2026-12-16，#208）

- **為什麼**：owner 在 homelab 上用規格頁時覺得難讀，選了提案的前三點：Spec 分頁用滿寬度、大綱固定可收合、節點頁摘要置頂其餘分段收合。第四點（手機分頁列可以橫向捲的提示）沒有做。
- **做了什麼**：子頁用 `definePageMeta({ projectWidth: 'full' })` 讓 `[slug].vue` 不套 `max-w-6xl`；`max-w-measure`（68ch）限制沒有框、也沒有 `flex-1` 的段落；大綱在 `lg` 以上 `sticky`；新元件 `SpecSection` 和 `useSpecSectionOpen`（`specdesk.workbench.specSections`），收合用 `v-show`，內容照常載入。預設收合：例子怎麼用到 Rule、折疊圖、可用事件表。
- **驗證**：homelab 的 devbox 用 Chromium 在 1440、1920、390 寬對照 main 截圖（PR #208 的留言，圖在分支 `verify/pr-208-screenshots`）。發現來源框的 commit 不再靠右（說明段落被限寬），已修並加瀏覽器測試。
- **量到的限制**：1440 寬展開大綱時節點欄只比 main 多 24px（側邊欄占 264px）；10 欄的決策表（約 1338px）在 1440 收不收大綱都要橫向捲，1920 收合大綱才放得下。

### 1.2.16 規格內容循序漸進好讀（2026-12-16 到 2026-12-17，#209–#221）

- **為什麼**：#208 之後 owner 覺得畫面改善了，規格內容的呈現對理解沒有幫助，一打開就揭露全部的資訊、不夠循序漸進。owner 和 Claude 分五段討論後同意（D435–D438），Claude 寫 RFC 時定的細節是 D439（owner 還沒逐點看過）。
- **分幾個 PR**：(1) RFC（D435–D439，這一份）；(2) 資料格式：Feature 的 `mainScenario`、狀態的 `title`，含 MCP 說明和 validate；(3) Workbench 的節點檢視：閱讀和作者模式、Feature 閱讀畫面、Rule 和 Scenario 分層、狀態圖上的 Scenario 路徑、`{{value:…}}` 填值、決策表「是／否」、名詞滑過、node 和 row 的留言 pin，可能分兩個 PR，merge 前請 homelab 對照畫面；(4) `specdesk-spec` 變更集（D438），push 到 `specdesk-spec` 的 main 之前先回報、等 owner 說可以，而且狀態的 `title` 要等 homelab 跑的版本支援才推。
- **不做**：更細的留言錨點（決策表的一條規則、statement 的一句、Lifecycle 的狀態）要新的 D；Scenario 路徑的逐步播放。
- **決策表的例子**（D440）：owner 決定由作者指定，Rule 選填的 `decisionTableExample` 指自己決策表裡的一條規則，不算進 digest；沒有寫時照舊取第一條。`specdesk-spec` 的 `mergeRestrictions` 之後指定一列。
- **做完的**（2026-12-17）：(1) RFC #209；(2) 資料格式 #210；(3) 節點檢視 #211–#218，之後的修正 #220、#221，D440 的 `decisionTableExample` 是 #219。UI 的 PR merge 前都請 homelab 對照畫面，截圖在各 PR 的留言（圖在 `verify/pr-2xx-screenshots` 分支）。(4) `specdesk-spec` main：`0015f80`（D438，引用搬到 `notes`）、`deff7e8`（狀態的 `title`，D437）、`7abc524`（`mergeRestrictions` 的 `decisionTableExample`，D440）。
- **和計畫不同的一點**：D438 寫「照 D401 由平台的變更集 merge 直接 push」，這三個 commit 沒有 `Specdesk-*` trailer，是用 git 直接寫進 `specdesk-spec`，沒有經過平台的變更集。之後 `specdesk-spec` 的修改是不是一律經過平台，等 owner 決定（§3）。
- **留到之後**（要做時各自開工作）：決策表一列的留言 pin、更細的留言錨點（新的 D）、Scenario 路徑的逐步播放；作者模式下 13 列的 `mergeRestrictions` 表要橫向捲（之前就是這樣）。

### 1.2.17 長期的實例：homelab（2026-12-16，D441）

- **是哪一台**：owner 架在自己 homelab 上的 specdesk，由 owner 電腦上管 homelab 的 Claude Code 工作階段部署和維護；跟著 main 的 commit 升級（D432），要不要重新部署由 owner 決定。
- **接手開發的雲端環境連不到它**（主機名稱只在 owner 的區網裡）。畫面對照、部署和在那一台上的操作，都經過 owner 轉給 homelab 的工作階段；homelab 的 devbox 有 Playwright Chromium，可以截圖對照。
- **雲端環境的暫時實例**：照 D401、D441 不再綁 `specdesk-spec`。W-06 那一台的資料庫本來就不保留（D401）。
- **試寫之前要 owner 決定的**：2026-12-17 都決定了，見 §3「試寫規格之前要 owner 決定的事」和 D442–D444。
- **職責和 token**（2026-12-17 owner 選「照建議設定」）：owner 在 `specdesk-spec` 專案替自己加上 PM 職責，負責核准、定案和 merge；owner 用自己的帳號發一張只帶 PM 職責的 Agent token，自己交給 homelab 的工作階段去寫（Agent token 本來就帶不了核准、定案和 merge，D85、D123）；Claude 用的暫時帳號拿掉專案管理和專案設定，只留成員身分，給畫面對照用（2026-12-17 homelab 的工作階段回報：`temp_claude` 在 `specdesk` 專案有 PM、專案設定、專案管理三個職責，帶 `semantic.approve` 和 `changeset.merge`；雲端沒有查過）。token 不經過雲端環境的工作階段。設定由 owner 在 Workbench 做，做完之前試寫不能開始。
- **試寫的領域**：token（RFC 22 §1.2，加上 29 §4 的最長效期；D85、D123、D179、D186、D198–D200）。它和 W-06 的「變更集從草稿到 merge」不重疊，有生命週期也有權限的判斷，看得出表達力缺口實際的影響。這是 Claude 選的，owner 可以換。
- **試寫的結果**（2026-12-17）：homelab 的工作階段寫了 31 個節點，變更集標成可以審查，寫入被拒 0 次；細節、RFC 寫不清楚的兩點、表達力缺口和工具不順的地方見 [trywrite-record.md](trywrite-record.md)。

### 1.2.18 變更集頁的審查畫面（2026-12-17，#232–#240，D449）

- **第一輪**（owner 在 homelab 審查試寫變更集時指定）：#232 把「改了什麼」改成先列改到的語意節點、按種類分組，檔案清單收合；#233 修標籤單獨換行、收合處的箭頭，影響區塊收起不用確認的資源。都經 homelab 截圖比對後 merge。
- **第二輪**：owner 覺得變更集頁和語意規格頁原本的問題一樣（沒有分層、留言不是 pin、版面限寬置中、區塊看不出在做什麼、操作順序不直覺）。Claude 分五段提案，owner 逐段同意，記成 D449（27 §7）。
- **分幾個 PR**：(1) RFC（D449，這一份）；(2) 版面和操作順序：整頁寬度、兩欄、右欄的狀態句和 merge、「⋯」選單、衝突移到左欄最上面、影響沒有要確認的資源時不強制開確認串、範例資料和 Asset 顯示名稱；(3) 分層：共用閱讀／作者模式；(4) 「改了什麼」的節點留言 pin；(5) 區塊標題、副標和「這是什麼？」。每個 UI PR 經 homelab 截圖比對後 merge。
- **待查**：刪除的語意節點能不能開留言串（伺服器不接受就不顯示 pin）。
- **完成**（2026-12-17）：(1) #234；(2) #235、#236；(3) #237；(4) #238；(5) #239；homelab 審查之後的修正 #240。

### 1.2.19 token 表單和 MCP 審查的修正（2026-12-17）

在 homelab 上用唯讀 MCP token 審查試寫變更集時發現的四點，owner 決定修。四點都對照程式確認過。下面是 RFC 沒有規定、Claude 自己定的判讀：

- **建立 token 的表單一開始不勾任何權限**：22 §1.2 只規定上限和「建立時可以再縮小」，沒有規定表單預設勾什麼。原本選了類型或職責就把上限裡能授予 Agent token 的權限全勾上（包括撰寫和 `handoff.deliver`），容易沒注意就帶上寫入權限。現在一開始都不勾、建立按鈕旁邊說明沒勾就是唯讀（放在權限表下面要捲到底才看得到，homelab 比對時發現）；上限縮小（換類型、改職責）時只拿掉超出上限的，不會替成員勾回。`POST /tokens` 沒帶 `permissions` 時照舊選上限裡能授予 Agent token 的部分，那是 API 的約定，這次不改。

### 1.2.20 MCP 審查的修正（2026-12-17）

在 homelab 上用唯讀 MCP token 審查試寫變更集時發現的三點 MCP 問題，owner 決定修（token 表單的那一點見 §1.2.19）。四點都對照程式確認過。24 §1 說工具的名稱和參數在實作時決定，下面是 Claude 自己定的判讀：

- **`get_changes` 的節點帶顯示名稱**：每個節點多 `title`（head 的；`removed` 是 base 的）：Rule 是 statement 的顯示字串，其他資源是標題，Asset 是名稱，例子列是空字串、另外帶持有它的 Scenario 的標題 `holderTitle`。HTTP 的 `/changes` 是同一份 body，Workbench 自己另外查名稱，畫面沒有變。
- **`validate_change_set` 標出 base 上就有的診斷**：validate 檢查的是整個 Workspace，原本分不出哪些診斷是這個變更集造成的。現在在變更集的 base（目標分支同步到的 commit）上跑同一組檢查，等級、診斷碼、檔案、位置、節點、目標都相同的診斷標 `preExisting: true`（同樣的有幾筆就最多標幾筆），回應多 `base` 和每個等級的 `preExisting` 數量。不比訊息：Lifecycle 的反例等文字可能因為不相關的修改而不同。base 讀不到（Git 資料遺失）時不標，兩個欄位是 null。代價是每次 validate 多跑一次 base 的檢查（base 的索引照 tree 快取，Lifecycle 檢查照內容快取）。merge 前的限制不變。
- **`validate_change_set` 的診斷帶所在的資源和 key 檢視的位置**：每筆多 `resource`（種類、ID、標題），Lifecycle 檔案裡的多 `keyPath`（元素換成 key 的位置）。D353 規定 validate 維持元素格式的 ID 位置，所以 `path` 不改，只另外加欄位〔推得：D353〕。這也部分處理了 §1.3「同一筆 Lifecycle 發現在交接裡有兩種位置寫法」：validate 的這一層現在兩種寫法都有；交接的 `readiness` 還是只有 ID 的路徑。
- **沒有做的**：`get_impact` 的 `sources` 和 `affected` 還是只有 ID 沒有名稱，這次審查沒有提到，沒有順手改。

### 1.2.21 建模擴充和問題的分級（2026-12-18，#274，D463–D473）

- **來由**：owner 要把規格裡值得建模的部分都建模（owner 在本機 session 的原話：「讓 Spec 最大程度有意義的被可格式化撰寫表達與驗證」），並統一哪些矛盾、衝突擋在哪個階段。Claude 寫整體設計，owner 逐題回答，經四輪獨立 review 之後記成 D463–D473，套進 RFC 各章、計畫和 backlog。
- **設計和問答**：[research/modeling-extension.md](../rfc/research/modeling-extension.md)。§0.4 是擴充後的種類和關係的索引，§0.1、§10、§13.5 是 owner 的回答，§11 是實作順序，§13 是問題的分級。它是研究紀錄，定案以 decisions.md 和各章為準。
- **對既有行為的影響**（建模擴充第 0 步要改，D472、21 §4「問題的分級」）：
  - 寫入時只拒絕 A 級：無法存放，包括同一個資源內部的結構錯誤，以及這次寫入新加、會讓名稱解析不唯一的名稱空間重複。型別、單位、循環這類語意錯誤改成 B 級：寫入不擋，validate 擋 merge 和 G2，不能豁免。現在寫入時拒絕這類錯誤的程式和測試都要改。
  - merge 擋這個變更集新造成的已知矛盾（C 級；和目標分支 merge 前的狀態比，比對方式同 D459）。原本已知矛盾只擋 G2。
  - 顯示提示引用別的資源時（`keyScenarios`、`chapter`）一律是 warning，`keyScenarios` 的目標種類不對原本寫入拒絕；`decisionTableExample` 指向同一張表的規則，照 A 級。
  - 覆蓋缺口（E 級）可以用 Workspace 設定改成擋 G2，預設關。
- **排程**（D473）：在 #263–#269 之後，順序見 phase-1「之後的工作」的「建模擴充」。P2-15、P2-16 從第 2 階段移出；D469（畫面）、D470（i18n）跟著第 2 階段的模組做（P2-06、P2-08–P2-10），API operation 的對應（D463 (5)）跟著第 4 階段的 API 模組。
- **Claude 自己推的兩點**：見 §3「建模擴充自己推的兩點」。

### 1.2.22 補格式和狀態模型（2026-12-22 到 2026-12-23，#299–#305，D495–D503）

2026-12-23 owner 換裝置時的停點；之後的現況在 §1.2.23。

已經 merge 的：

| PR | 內容 |
| --- | --- |
| #299 | 建模擴充第 7 步：結論衝突的比對（D464 (2)、D495） |
| #300 | 盤點 `specdesk-spec` 和三個外部領域、補格式的設計（D496–D501） |
| #301 | 組 1a：文字的樣式、不分大小寫、先後；修掉兩個既有的假證明 |
| #302 | 組 0a-1：證明和抽樣改在 worker thread 算，照讀到的內容快取 |
| #303 | 組 0a-2a：validate 和 merge 不等證明，還沒算完時講明 |
| #304 | 組 1b：沒給的值；每次證出來都用合法的輸入核對（`proof-audit.ts`） |
| #305 | 狀態模型的語意定稿（D502） |
| #307 | 組 0a-2b：寫入、讀取不等證明，交接和豁免等不到就不給 |
| #308 | 組 1c-1：`record`（D498 (3)、D504） |
| #309 | 修掉可以不給的值造成的錯的「已證明」 |
| #310 | 組 0a-3a：「新造成的」用重放判斷，抽樣找到的也擋 merge（D505） |
| #311 | 組 0a-3b：「算完後 merge」，畫面一直重讀到算完（D506） |
| #312 | CI 的 compose smoke 只綁 127.0.0.1 |
| #313 | 組 0b-1：改良公式證明的搜尋，同樣的上限做得完更大的清單 |
| #314 | 組 0b-2：證據多一層「限定大小」，沒有 `maxItems` 的清單也查 |
| #315 | 測試的伺服器搶同一個 port 時不再失敗 |
| #316 | 組 0b-3：總預算維持限制主張的數量，補上量測（D507） |
| #317 | 組 1c-2：`record` 和清單的欄位可以是清單（D508） |
| #318 | 組 1c-3a：欄位可以寫 `onlyIf`，看同一筆的 enum 欄位才有（D509） |
| #319 | 組 1c-3b：Rule 可以錨在名詞的欄位上（`shape`），依據多一種「形狀」 |
| #320 | 組 1d：名詞可以由另一個名詞放寬而來（`loosen`），收得下要拒絕的輸入 |

做到一半、已經 push、沒有開 PR 的分支。每個分支自己的 `docs/plan/phase-1.md` 寫了驗收清單、下一步、已定的判讀和還沒決定的問題，**以分支上的為準**：

| 分支 | 內容 | 狀態 | 下一步第一件事 |
| --- | --- | --- | --- |
| `docs/state-model-ownership` | 狀態模型照 D503 改（名詞加 `per`），附試做的程式和獨立驗算 | （2026-12-27：後續在 `docs/state-model-check`，已經通過驗算、定案，見 §1.2.23；驗算之後收緊的兩處（D555 (10)、D559）還沒對照；以下是當時的狀態）文字改完，prototype 還有錯，隨機對照只跑了 200 份（目標 2,000 份以上），7 份不同還沒修；**不能當定稿** | 讀分支上 `docs/rfc/research/state-model.md` 開頭的「進行中」和 `docs/research/2026-12-23-state-model-spike/README.md` 的接續步驟；先修「先少放資料」沒查被省略的資料會不會不合型別（31 條主張裡 21 條的成立靠它） |

建議的順序：照 phase-1「補格式」：組 2、3、5、6、7，再做建模擴充第 8 步。狀態模型可以同時做，它只改文件。

**狀態模型的技術驗證**：照當時的設計不通過，owner 決定了三題（D503）。設計另外要改的：會加也會減的整數比照清單限定筆數；先把主張沒有直接讀到的資料當成不知道問一次；只讀一份 Lifecycle 狀態的主張不列「只看一份」；時間的標準以編譯過的求值器量，所以 4a 要先替 `bedrock/expression` 做編譯過的求值器。D503 (3)（條件可以讀不會被自己觸發的 member）和狀態模型無關，可以先單獨實作。照新設計改完、驗算過，再實作 4a。

這一段學到的做法：

- **「隨機對照 0 個不一致」要先證明它抓得到錯。** 三次假的「已證明」都是產生器沒有產生那種組合（三個以上的運算元、一定沒有值的公式、超過 `maxLength` 的文字）。先把關鍵邏輯改壞，確認對照會紅，再相信結果；對照用的求值器不和產品共用程式碼。
- **文字錯的時候，prototype 和驗算會一起錯。** 語意設計要另外用真實的例子手推正確答案。
- **獨立 review 都找得到要改的問題**，CI 全過也一樣：#299 五輪，#301–#304 各一輪，每一輪都有必須改的。修完只複查改到的地方，不重跑整輪。
- review 找到過的類型：等待時佔著鎖；封存和關機擋不住在外面等的工作；一次停掉很多個時逐一重開；有人在等的排在背景後面；主執行緒停住超過 50 毫秒；沒有步數上限的輸入；訊息叫作者做已經做過的事；結論隨 Rule 或清單的順序改變；兩個意思在 Workbench 寫成同一句。
- `tests/workbench-i18n-guard.test.ts` 要在本機先跑：新的診斷碼要有自己的句子，zh-TW 不能有允許清單以外的英文。
- `platform-projects-handoff` 在機器忙的時候會超過 20 秒的時限，單獨跑會過。`platform-projects-g0` 有兩個「marks the credentials failed…」在開發機上失敗，`f69f2c02` 也一樣，原因沒查，CI 會過。
- PR 有衝突時 CI 不會跑，先併 `main`。

### 1.2.23 0.2.0（2026-12-24 到 2026-12-26，#321–#346）

**先讀這一節。** 範圍照 D522：補格式做到組 3，加上 skill 改寫和升級說明。

- **已完成**：組 2（清單的一筆，#321–#328）、組 3（操作的回傳、清單增減、系統自己挑的值，#330–#339）、skill 重寫（#340）、嚴格化的幾項（D523–D531）。對外的變化寫在 [release-0.2.md](release-0.2.md)。
- **寬容的地方**：[strictness.md](strictness.md)。放寬任何一項都要列進去。
- **104 題規格細節（D545–D552）**：owner 2026-12-26 全部照建議定案。逐題對照程式的結果，和要改的 5 個 PR 在 [owner-104.md](owner-104.md)。
- **下一步（D532）**：在長期實例上用 0.2.0 改寫 `specdesk-spec`（D444，清單在 [spec-migration-record.md](spec-migration-record.md) §4.7、§4.8）；同時改組 4 狀態模型的設計。設計 2026-12-27 通過驗算、定案（D553–D564、D566，格式細節也定了；驗算之後收緊的兩處，D555 (10) 和 D559，還沒對照），工作項目在 [state-model.md](state-model.md)，下一步是做 4a；組 5–7 照改寫時卡住的 Rule 數量排。
- **0.2.1**（#348–#351）：記憶體、第一次檢查的時間、兩種誤報和 D533–D536，見 [release-0.2.md](release-0.2.md) 的「0.2.1」。改寫的進度和缺口記在 #347。
- **0.2.2**（#353–#356、#358–#361）：merge 和同步停住、關機太久、讀長期分支慢、錯的「已證明」，以及 D537–D539、D541–D544，見 [release-0.2.md](release-0.2.md) 的「0.2.2」。
- **0.2.3**（#357、#364–#395）：求不出值的條件說得太肯定、結果不明時照實說、D540、D545–D552、D565、D568、D577–D583，和狀態模型的欄位（只檢查寫法），見 [release-0.2.md](release-0.2.md) 的「0.2.3」。
- **0.2.3 之後**：`specdesk-spec` 改完了，五項暫時的相容做法 2026-12-29 全部拿掉（D477 (4)，[spec-migration-record.md](spec-migration-record.md) §4.8）；其他規格 repo 升級前要做的事見 [release-0.2.md](release-0.2.md) 的「0.2.3 之後」。
- **還沒做**：沒有建立 tag、release，也沒有發布映像。
- **待辦：畫面顯示「目標分支已前進」**（#347 第 45 項）：讀變更集時已經有 `targetMoved`、`targetCommit`，變更集頁還沒有顯示。
- **待辦：merge 之後要不要立刻同步其他變更集**（#347 第 45 項）：先不改，照舊等下一次 fetch 才同步，merge 那個變更集時也會先同步（23 §4、§5）。
- **review 留下來的建議**（都不會讓結論出錯）：
  - 訊息裡的名詞和 Rule 用 ID 稱呼。改成名稱要先調整「改 `key` 不改變診斷」的規則。
  - 反例太長被截斷時，最後可能剩半個 ID（`expression-compile.ts` 的 `show`）。
  - 例子列只給了不可能的組合的一部分欄位時，就算給的值已經不在組合裡，也當成不知道，所以 `operation.selection_check_incomplete` 可能多留。
  - 上千列的決策表配上百個結果時，第一次檢查可能要 10 秒左右。
  - 只改了排序鍵、順序沒變的 Rule 和 Feature，在 `get_changes` 裡不列，在變更集的檔案清單裡卻有，兩邊的數量對不上（#347 第 2 項）。可以多一個數字，寫「其中 N 個只改了排序鍵，順序沒變」。
  - 讀很多檔案的讀取會佔著引擎的鎖直到讀完，排在它後面的寫入和讀取最久等 15 秒就逾時；讀取之間互相等的部分已經修掉（#347 第 17 項）。方向：節點的內容從已經 commit 的索引讀，不在鎖裡讀檔。

### 1.3 已知的遺留項目（沒有排成工作項目）

這些是 review 時發現、判斷不擋 merge、留到之後處理的事。處理前照 AGENTS.md 確認 RFC 有沒有依據。

- **Impact 的決策表行為差異**（W-03e）：只改 guard 或只改來源名詞的單位時，`get_impact` 的 `decisionTables` 不會列出這張表的行為差異；受影響的範圍（`affected`）照樣包含它。21 §5 把 guard 和名詞的 `type` 列為值的語意改變。
- **bedrock 的決策表 define 工作量上限**（W-03c1）：10,000,000 單位是估計值，沒有用真實的表量測過。W-03e 已經讓 specdesk 的寫入上限保證通過檢查的表 define 得過。
- **方塊代數的分割沒有最小化**（W-03c2）：結果正確，但區域可能比必要的多。
- **語意規格頁可以開留言串的節點種類**（P1-31）：`app/pages/projects/[slug]/spec.vue` 的 `THREAD_NODE_KINDS` 是伺服器 `NODE_KINDS`（`src/server/projects/reviews.ts`）的複本，目前一致；伺服器加種類時畫面不會跟著變，沒有測試擋。
- **Workspace 設定的留言錨點 `{scope:"workspace"}`**（P1-28）：27 §3 列了這個錨點，D167 定了它的定案權限（`config.finalize`），還沒有實作；owner 在 2026-12-15 決定 P1-28 先不做。同一件事的另一半：27 §3 把 Partition 列在 `{ resourceId }` 的例子裡〔推得：D76〕，但 Partition 存在 Workspace 設定裡、不在衍生索引裡，現在用它的 ID 開留言串會得到 `review.anchor_not_found`（獨立 review 讀程式發現的，沒有另外跑測試確認）；owner 還沒有看過這一點。要加錨點的種類、看到的版本怎麼記、歸檔格式（`archive-format.ts` 的解析是嚴格的）、HTTP 和 MCP 的輸入、Workbench 的顯示；RFC 沒有寫版本和 digest 怎麼記，做之前先確認。 2026-12-16：Partition 錨不到也等這個錨點一起處理，27 §3 加註（D424）。2026-12-19：D475 拿掉 Partition，D424 不再適用，這一半不用處理了；應用能不能錨定是第 2 階段的設計題（27 §3）。
- **guard 抽象的成本**（W-05）：每一組值都重新建可達圖、重做 assertion 檢查，巢狀 `defs` 也每組重算，沒有因式分解；超過工作量上限時會正確回報檢查沒有完成，只是效能。
- **`model-assertions.ts` 的 mutation 分數**：W-05 之後 87.69%，main 上 W-05 之前是 87.31%，都低於 CI mutation 工作流程的 90 門檻；存活的大多是既有的 `budget.consume()` 和錯誤訊息。這個工作流程不在 gate 裡。
- **Workbench 的 `readiness` 面板沒有顯示 `preExisting`**（2026-12-19，#277）：變更集頁的 `readiness` 面板（`app/components/change-sets/ReadinessPanel.vue`）讀到的項目已經帶 `preExisting`，畫面還沒有標出來。D459 只規定交接的輸出，沒有寫畫面。
- **validate 沒有增量檢查**：每次 validate 都重新編譯和分析每條 Rule 的閉包、每張決策表、每個例子表。D345 的工程改進（增量檢查、跨變更集快取）照計畫「實作時一起考慮」，目前是線性成本，還沒做。
- **一致性檢查的預算單位**（W-03f）：一次 validate 共用一份求值預算（預設 200,000），單位是「一次求值或一次 match」，不是 bedrock 內部的工作量；數值是實作細節。
- **交接查變更集狀態是一個一個查**（W-03h1）：`src/server/projects/handoff.ts` 的 `threadsOf` 對每個不同的變更集各查一次，沒有批次查詢。結果正確，只是多幾次查詢。
- **交接少了三種伺服器層的測試**（W-03h1）：合併變更集的預覽算來源分支上已經 merge 的變更集（18 §2〔推得：D394〕，只讀過程式確認）；`handoff.source_unavailable`；「放棄時 merge 結果不明、後來確認已經 merge」（D219）和查不到紀錄的變更集只在平台層用給定的狀態測。
- **測試直接讀 bedrock 內部**（W-03e）：`tests/decision-tables-size.test.ts` 用動態 import 讀 `packages/bedrock/src/decision/table-define.ts` 的 `compileTable`，因為它沒有從公開 subpath export。只在測試裡，`src/` 沒有引用 bedrock 內部。
- **證明的拆情況上限會在小定義上用完**（W-03b2）：情況是照公式的結構拆的，和輸入有幾組無關。隨機產生的小定義上量過 11,961 個主張：上限 1,024 時 13 個用完，4,096 時 8 個，16,384 時 2 個（最慢的一個約 1 秒）。調高換到的不多，所以維持設計第三版的 1,024；用完時回報 `incomplete`（`budget`），不會證錯。
- **帶 `where` 的 `sum` 展開後證得慢**（W-03b2）：量過的一個主張，list 20 筆時約 0.4 秒證得出，30 筆以上用完上限（約 0.7 到 0.9 秒）；欄位沒有界、又有好幾個帶 `where` 的 `sum` 時，2 筆就會用完拆情況的上限。試過把 `where` 換成 0/1 變數的線性寫法，20 筆反而從證得出變成用完上限，所以沒有採用；瓶頸在 simplex 的運算量。
- **抽樣的門檻只取定義裡寫出來的數字**（W-03b3）：產生器偏向的「門檻兩側」來自比較裡直接寫出的字面值，不會沿著算術反推（`x × 3 ≥ 100` 不會推出 33、34）。D347 第 1 點 (a) 的字面比這個寬；這類邊界目前靠證明層找反例。
- **性質檢查不到東西的判斷不完整**（W-03b3）：`holds` 或前提是非線性、證明層答不出來時，判斷不出性質是不是檢查不到任何輸入，`checkExpression` 照一般的結果回報；`vacuous` 也只有一種原因，沒有分是前提、第二組輸入還是求值失敗造成的。W-03g2 在 specdesk 這一層分成兩種（見 §1.2）；bedrock 的結果沒有改。`holds` 和 `assume` 都證不出來時，specdesk 一樣判斷不出來，照抽樣的結果回報。
- **expression 的 mutation 單檔分數**（W-03b3）：整個 target 92.19%，但 `derive.ts`（83.50%）、`proof.ts`（87.32%）、`mutants.ts`（89.03%）、`branches.ts`（89.25%）、`core/rational.ts`（89.04%）單檔低於 90%。存活的大多是診斷訊息的文字、「不應該發生」的內部錯誤分支和等價的 mutant；`derive.ts` 把改寫後的診斷位置對回性質的那一段（`locate`）有 9 個 mutant 沒有測試走到。
- **expression 的 mutation target 一次跑不完**（W-03b3）：8,229 個 mutant，4 核的機器上整個 target 要兩個小時以上，見 §5.3。
- **例子列的 Impact 一列只列一個原因**（W-03f、D404 的 review）：有 base 時，Scenario 共用的部分改了就只列 Scenario，同時改到的依賴或錨點不列在那一列的 `via`；一列有兩個依賴各被不同的來源改到時也只列第一個。受影響的節點沒有少，少的是原因。補齊會讓影響確認多出要逐一確認的組合（確認以「節點 × 上游」為單位，D302），所以沒有順手改，要不要補由 owner 決定。沒有 base 的 `get_impact(refs)` 同時給 Scenario 和 Rule 時兩個原因都列（D404）。 2026-12-16 owner 確認維持（D426）。
- **規格 mutation 沒有跨變更集的快取**（W-03g2）：結果依索引快取，D345 (C) 的跨變更集快取還沒做。
- ~~**證明落不上去的切換點仍然算沒涵蓋**（W-03g2）：另外列在 `unreachable`，門檻數沒有扣掉。要不要扣，等 dogfood 時問 owner。 2026-12-16 owner 確認先維持，dogfood 時看實際數量再說（D426）。~~ 2026-12-26 由 D538 修訂：缺的全部證明了不可能時不報、不算。
- **`defined` 證明之後不抽樣位數上限**（W-03g2）：照 11 §6「證得出的主張標證明，否則抽樣」，求值不會失敗一旦證明就不再抽樣，位數上限造成的失敗這時不會被碰到；讀取的標示已經寫明證明不涵蓋位數上限（D395）。要不要另外補抽樣由 owner 決定。 2026-12-16 owner 確認維持（D426）。
- **validate 和覆蓋各抽樣一次**（W-03g2）：兩邊各有一份預算，同一個定義各算一次，沒有共用結果。
- **名詞值域端點少兩種方式的測試**（W-03g2）：「不讀這個名詞的定義」和決策表這兩種算得到 Rule 的方式，沒有單獨的測試（`boundary-suggestions.ts` 的 `waysToReach`）。
- **validate 的診斷位置不保證唯一**（W-03h2）：同一個位置、同一個診斷碼可能有好幾筆已知矛盾（例如一張決策表的兩組矛盾都回報在同一條規則，或同一列違反兩條 Rule 的 invariant），豁免分不出來、全部涵蓋。要分得出來，診斷得帶更細的位置。
- **`readiness` 的位置和 `decisions[].finding.path` 寫法不同**（W-03h2）：前者用 validate 的順序位置，後者用列 ID 或錨點內容的 digest，不能直接用位置比對；對得起來的是 readiness 項目上的 `waiver`。
- **帶 Decision 的覆蓋率每份索引最多記 16 種組合**（W-03h2，`handoff/context.ts` 的 `DECIDED_COVERAGE_MAX`）：數值是暫定的實作細節。
- **同一筆 Lifecycle 發現在交接裡有兩種位置寫法**（W-03h3）：`readiness` 的項目用 ID 的路徑，`lifecycles[].diagnostics` 用 key 檢視的路徑，沒有欄位把兩邊對起來。
- **`detail: full` 的第一頁不受 `limit` 限制的部分**（W-03h3）：每一份 Lifecycle 的可用事件表和衍生路徑（各最多 1000 列）、每一個定義的內容都在第一頁。範圍大的時候第一頁會很大；要不要也分頁還沒有設計。
- **定義的展開每個範圍內節點各走一次依賴鏈**（W-03h3，`handoff/expansion.ts`）：為了算出每個定義的 `from`。依賴鏈短的時候沒有差別，很長的時候可以改成每個定義只算一次。
- **語意規格畫面的幾個小地方**（W-03i1）：大綱重試之後還是讀不到同一個 commit 的完整一份時，畫面只寫「無法載入大綱」和重試，沒有說明是來源一直在變；矩陣自己重讀失敗時，錯誤旁邊還留著先前讀到的列（節點檢視和關聯圖會收起來）；網址上的 Feature 不在這個來源裡時，篩選選單寫的是它的 ID；矩陣讀到比頁面新的 commit 時會多讀一次第一頁。
- **狀態圖的排版還有的限制**（W-03i2，`app/utils/state-diagram.ts`）：圖是輔助，同樣的內容底下的表格完整列出。同一個狀態往下一欄六個以上的狀態時，線還是可能壓到鄰居（線只往行進方向的左邊彎）；別的線不會繞開自己到自己的圈；事件名稱最多畫 26 個字，字寬是估的（全形 11、大寫 8.5、其他 6.5），估得太小時名稱可能超出一點；很密的圖上名稱還是可能互相疊住或碰到狀態（隨機 6,000 張圖：名稱碰到狀態 9 處、名稱互相疊住 133 處、線壓到狀態 111 處）。
- **結構化內文畫面的幾個小地方**（W-03i2）：節點的讀取每次都跑決策表的完整檢查，沒有快取（2026-12-16 起 MCP 讀 Rule 也是，D425；在 head 的索引上算，不拿變更集的鎖）；有 member 的圖說、折疊狀態的文字清單、換 commit 之後重讀這三處沒有自動測試（瀏覽器測試的資料沒有這幾種情況）；清單裡 key 之間的 `, ` 和 ` · ` 是寫死的分隔符號；名詞的型別只顯示型別的字串（幣別和單位已經在字串裡）。
- **MCP 讀不到邊界覆蓋、規格 mutation 和決策表的檢查結果**（W-03j 寫 skill 時發現）：24 §1 寫 Scenario 的讀取附上邊界和建議的例子列、讀決策表時附上檢查器的結果，但這些只有 Workbench 的路由帶（W-03i2 的判讀）；`readiness` 也不列資訊類的發現。Agent 只能從 `validate_change_set` 看決策表的檢查、用 `evaluate_expressions` 的 `comparisons: true` 自己看邊界。skill 照現況寫；和 §3「覆蓋要不要有 MCP 工具」一起由 owner 決定。 2026-12-16 定案：照 RFC 補上，另外加測試依據覆蓋的讀取工具（D425），實作在 P1-31 之後（§2.1 第 11 點）。 **2026-12-16 完成（§1.2.13）**；規格 mutation 照舊只有 Workbench 讀得到。
- **批次寫入的 HTTP schema 說明過時**（W-03j）：`src/server/semantic-http.ts` 裡名詞的 data 還寫著 type 尚未提供、Rule 的 data 沒提 `expression`；MCP 的 `write_semantic_nodes` 說明是新的。
- **手機上來源框的說明擠成窄欄**（#208 的截圖比對時發現，main 也一樣）：390 寬時「看的是哪一份」框裡的說明文字只剩很窄的一欄（約 6 行）。
- **Scenario 的步驟顯示原始的值片段**（#208 的截圖比對時發現，main 也一樣）：步驟文字裡的值片段照原樣顯示成 `{{value:approvalsRequired}}` 這類字串（截圖看到的，沒有查原因）。 2026-12-16 查過：這是讀取時刻意產生的顯示字串（`src/platform/semantic/reads.ts`）；D435 定為閱讀模式填第一列例子的值，排在 §1.2.16。
- **只看幾個資源的驗證不含 D380 的候選表**（2026-12-20，#290 的 review 發現，既有的問題）：寫入回應這類只看幾個資源的驗證（`focused.ts`），沒有讀進例子表沒有引用、但例子列給齊了輸入的決策表（D380 的候選；直接讀輸入名詞或經過上游輸出都一樣），這些表上的結果（例如 `example.infeasible`）只在整個 Workspace 的 validate 出現。11 §2「由定義算出的名詞」的現況寫了這個範圍；要修就在 `focused.ts` 依例子表的輸入名詞和 Lifecycle 另外讀候選表。
- issue #108：高負載時的逾時和計時斷言不穩定（見 §5.4）。
- issue #25：研究提案，沒有排進計畫。
- **初始化變更集還沒有 Workspace manifest 時讀 outline 是內部錯誤**（2026-12-19，#281 實作時看到）：在未初始化專案的初始化變更集裡，還沒寫入 Workspace manifest 就呼叫 `get_semantic_outline`，回 `request.internal_error`（log 是 PersistenceError「Create a current-policy Workspace manifest…」）。路徑是 `ChangeSetService.read`，#281 沒有改它；main 上應該也一樣，沒有實際驗證。應該回一個明確的錯誤碼，要不要做由 owner 決定。

## 2. 下一步

### 2.1 順序

1. ~~照 D364 的順序：W-03j~~ W-03 全部完成（W-03j 2026-12-14 merge，#168）。
2. ~~W-06~~ 完成（2026-12-14），紀錄在 [w06-record.md](w06-record.md)，§6、§7 是給 W-05、W-07 的資料。
3. ~~W-07~~ 完成（2026-12-14，#171）。
4. ~~W-05~~ 完成（2026-12-15，#173），見 §1.2.2。
5. ~~W-08~~ 完成（2026-12-15，#175），見 §1.2.3。
6. ~~S-01~~ 完成（2026-12-15，#178），[報告](../research/2026-12-15-s01-checking-capability-spike/README.md)。產出是研究報告，沒有改產品和 RFC；結論 owner 在 2026-12-15 決定（D416–D420），RFC、skill 和產品的固定說明照改，見 §1.2.4。
7. ~~P1-33~~ 完成（2026-12-15，#181），見 §1.2.6；owner 在 2026-12-15 指定先做這一項。
8. W-03、W-06、W-07、W-05、W-08 和 S-01 都完成了，S-01 的結論也決定了（D416–D420）；兩組檢查上限也改成設定了（D421，§1.2.5）；下一步等 owner 決定恢復第 1 階段剩下的項目的時機，在那之前不開始新的項目。
9. ~~P1-27~~ 點名的畫面都做完了（2026-12-16；owner 在 2026-12-15 指定）：留言串（#185）、Impact 和影響確認（#186）、收件匣（#187）、挑提及對象（#189）、主題和範例資料（#190）、變更集頁的 `readiness`（#192），見 §1.2.10。第 1 階段剩 P1-02、P1-31，下一項由 owner 指定。
10. ~~P1-02~~ 完成（2026-12-16；owner 在 2026-12-16 指定），見 §1.2.11。第 1 階段剩下的 P1 項目只有 P1-31，要不要接著做由 owner 指定。
11. 2026-12-16 整理第 1 階段待看的判讀：owner 說「你覺得沒什麼好讓我決定的就都採取你的建議吧，只留下優劣相等難以取捨的」，照建議記成 D422–D427；留給 owner 的兩件同一天由 owner 回覆「照建議記下」，記成 D428（定義的 digest 維持含 `key` 和標題）、D429（狀態謂詞 `enabled`、`deadEnd` 照 guard 判斷）。
    - **P1-31 一起做**：Workbench 的語意規格分頁可以在節點上開留言串（D422）。沒有它，結束條件 2 第 3 步只能開錨在變更集上的串，那份 Decision 不進交接，第 6 步的 `decisions` 讀不到。
    - **P1-31 寫斷言時照的讀法**（D426）：(1) `validate` 沒有錯誤不代表沒有已知矛盾（已知矛盾在 `validate` 是 advisory，只有 `readiness` 放進 `blocking`），第 2 步之後另外斷言 `readiness.blocking` 只有預期的留言串；(2) 第 4 步的 Impact 算到節點（D247），Scenario 出現時列出每一列（D404）、每列只給一個原因，影響確認依內容分類各一串、確認前擋 merge（27 §3.1），Impact 面板只在開著的變更集上；(3) 第 6 步的 `readiness`：探索性 assertion 失敗是 advisory 的資訊，只落在走不到的組合上的矛盾照算已知矛盾、會擋，只落在走不到的組合上的缺口不算缺口（P1-33），數字沒標和正規化的提示是資訊；情境裡的 Lifecycle 和決策表要避開會擋的；(4) 情境的 Lifecycle 帶 guard 時照 §1.2.2 的讀法算，情境要小到碰不到 D415、D421 的上限；(5) 結束條件 1 的回歸測試打服務層、不碰資料庫（P1-02 判讀 1），不另外在兩個資料庫各跑一次，驗收報告寫明（D430；結束條件 3 同樣跑一次，端到端情境兩邊各跑、第 5、6 步的時鐘照 D431）；(6) 結束條件 3 的改名「相同」靠 ID 對齊（D323），專案對齊「相同」靠 P1-24 判讀 (3)；決策表的出口測試只比 bedrock 的檢查器和 P1-20 的 baseline，P1-33 的跨模型檢查不在比較裡。
    - **P1-31 之後的實作**（順序是建議，各自走 PR）：D423（範圍外公式的已知矛盾擋交接，18 §2.1）；D425 (1)（MCP 讀 Rule 帶決策表檢查結果、讀 Scenario 帶邊界和建議列）和 (2)（測試依據覆蓋的讀取工具）；D427（兩個固定的 Lifecycle 上限跟著設定走）；D429（`bedrock/lifecycle` 的狀態謂詞跟著邊過濾走，先量耗時，再讓 `specdesk-spec` 的「有未解的衝突時不能 merge」在 guard 之下成立當作驗收）；`specdesk-spec` 6 條 Rule 的引用改標純文字，在下一個 `specdesk-spec` 變更集順手做。 2026-12-16 起照順序做：D423、D425、D427、D429 完成（§1.2.13）；引用改標純文字沒有做（這次沒有 `specdesk-spec` 的變更集）。

12. ~~P1-31~~ 完成（2026-12-16），見 §1.2.12。第 1 階段的 P1 項目全部做完；下一步（§2.1 第 11 點「P1-31 之後的實作」、第 2 階段）由 owner 指定。 2026-12-16：第 11 點的 D423、D425、D427、D429 都做完了（#199、#200、#202、#203），只剩 `specdesk-spec` 引用改標純文字，等下一個 `specdesk-spec` 變更集；接下來是第 2 階段，由 owner 指定開始。
13. 2026-12-16 owner 同意先讓規格內容循序漸進好讀（D435–D439），見 §1.2.16。`specdesk-spec` 的引用改成搬到 Rule 的 `notes`（D438，取代上一點的改標純文字）。
14. 2026-12-17 owner 選定「先試寫規格，第 2 階段只做設計」：先在 homelab 上試寫 specdesk 自己的規格的一個領域，記下卡住的地方；第 2 階段同時只做計畫和設計（另一個工作），程式等計畫確認。試寫前先問 owner §3 列的四件事；2026-12-17 都問完了（D442–D444，職責和 token 見 §1.2.17）。同一天試寫完 token 這一塊（trywrite-record.md），變更集 2026-12-17 12:10Z merge。第 13 點做完了（§1.2.16）。同一天 owner 決定了試寫碰到的七個設計題（D451）：skill 補了指引和例子；「事件宣告會改哪些名詞」和「建立」的錨點排進第 2 階段的設計（[phase-2](phase-2.md) 的 P2-15、P2-16，不寫程式；2026-12-18 D473 改排進 phase-1「之後的工作」的「建模擴充」，見第 16 點）；覆蓋報告的最強證據層級排在 [phase-1](phase-1.md)「之後的工作」，同一天實作（#247，見 §1.1）。
15. 2026-12-17 owner 決定把 RFC 逐步轉移進 `specdesk-spec`（D452）：homelab 的工作階段用 Agent token 透過 MCP 寫、用 `temp_claude` 審查和核准，寫和審由不同的 subagent 擔任；每個變更集 merge 之後的回報由雲端環境記進 [spec-migration-record.md](spec-migration-record.md)（章節的轉移狀態、被拒的寫入、缺口）。雲端環境不改 `specdesk-spec` 的內容（D444）。當時還沒有定的四點 2026-12-18 由 D456 決定（§3）。到 2026-12-18 00:12Z，RFC 10–14 章和 token（22 §1.2、29 §4）都已 merge 進 `specdesk-spec`（main `157c22eb`）；紀錄補到變更集 `01a2865d`，最新的狀態以 spec-migration-record.md 為準。
16. 2026-12-18 之後的佇列（phase-1「之後的工作」）：先做 Issue #263–#269，再做「建模擴充」第 0–8 步（D473）。#263–#269 之間寫明的順序：B1 → B2 → B3（#263 → #264 → #265，照 Issue）；B1 → 範例的目標、命中和斷言（#266）→ 規格大綱與 Feature 頁（#268），這三項都會改到覆蓋和 `readiness`（phase-1 的 B1 那一項）；#266 排在 B1–B3 之後（D455 (1)，#266 的 Issue 寫「B1 之後」，以 D455 和 phase-1 為準）；#267 的計數表在佇列最後（phase-1）。#269 的順序沒有寫。各項開工前要讀的 RFC 見 §2.2。2026-12-19 owner 對本機的 Claude Code session 說「我之後也想讓你也負責一些實作了」。本機 session 的理解：這些項目之後也可能由本機 session 做，流程一樣照 §4.2。
    - **第一段：已經開好 Issue 的七件事**
      - #263 交接標出 base 上就有的項目（D459）：從變更集取用規格材料時，`readiness` 的每一項標明目標分支是不是本來就有，看得出哪些是這次改出來的。（2026-12-19 完成，#277）
      - #264 Workbench 的 Decision 種類表單：解決留言串時可以選純文字、接受為驗證依據、豁免。後端已經支援，現在只能用 token 打 HTTP API。（2026-12-19 完成，#279）
      - #265 讀取工具統一收 `at`：MCP 讀取工具指定變更集的參數寫法不一致（`changeSetId`、`at`、不收），統一成 `at`，舊的 `changeSetId` 暫時當別名。（2026-12-19 完成，#281；別名 2026-12-29 拿掉）
      - #266 範例的目標、命中和斷言（D455 (1)）：覆蓋報告對每個要驗證的點（公式的門檻、決策表的分支、狀態路徑），分開報有沒有例子列走到、有沒有寫預期值、對不對、結果。只加報告，不擋。（2026-12-19 完成，#282）
      - #268 規格大綱與 Feature 頁改版（D457、D460）：大綱最前面是使用者目標，正文是章 → Feature → Rule，最後是詞彙表；Feature 頁可以切換情境，相關的 Rule 和名詞亮起來；關鍵情境取代主情境。（2026-12-19 完成，#283）
      - #269 取用規格材料（D458、D461）：`get_implementation_context` 改名為 `get_spec_materials`，可以只拿需要的幾類材料。（2026-12-19 完成，#284）
      - #267 「已轉移」標示和寫入被拒的統計（D456 (1)、(3)，D462）：轉移進 `specdesk-spec` 的 RFC 章節標「已轉移」並檢查沒有再被改；服務統計寫入和 merge 被拒的原因，給平台管理者看。（2026-12-19 A 完成，#285；B 完成，#286）
    - **#269 之後、建模擴充之前：拿掉核心的 Partition**（D475 (7)，2026-12-19 排進來）：拿掉 Workspace 設定的 `partitions`、初始化建立的 `default` 和相關的測試、MCP 工具描述；取用材料的 Partition 範圍程式沒有做，只改註解。前台、後台改成第 2 階段 UI 模組的「應用」。已初始化的 Workspace 照 D475 (8)：`schemaVersion` 維持 1、不寫升級程式，由一次性的腳本或 homelab 的 Agent 開變更集拿掉 `specdesk-spec` 的 `partitions`。D481 之後部署順序不受限：先部署新版，再在每個長期分支做一次設定修改，`partitions` 就會拿掉。實作的起點見 phase-1「之後的工作」。還沒有 Issue。owner 在 2026-12-19 的對話中選定把這一項排在 #269 之後、建模擴充之前；本機 session 的理解：它在 owner 授權一路做完的佇列裡。（2026-12-19 完成，#287）
    - **第二段：建模擴充**（D463–D473，第一段做完才開始）
      0. 問題的分級統一（D472）：寫入時只擋存不進去的錯誤；型別、單位這類錯誤改成到 merge 才擋；merge 擋這次新造成的已知矛盾；覆蓋缺口預設只報告，可以設定成擋交付。會改到現有的寫入檢查和測試。
      1. 新型別（D465–D467）：時間長度、時間點、一行文字、enum 的集合。
      2. 定義的組合（D468）：名詞可以宣告由某個公式、Predicate 或決策表的輸出算出來，決策表的輸出可以給下游引用。
      3. 清單的引用和量詞（D467）：清單的項目有識別欄位、可以互相引用，條件可以寫「全部都」「至少一個」。
      4. 操作（D463）：例如「付款」，列出可能的結果（成功、餘額不足……），每個結果改哪些名詞、觸發哪些事件、建立什麼；操作上掛前置條件、權限、效果和不變量。
      5. 例子表寫操作的結果和操作後的值（D464）：例如「付款後餘額是 0」。
      6. 接上 Lifecycle（D463 (4)）：操作的結果觸發事件；事件當下不能發生時，操作宣告用哪個失敗結果。
      7. 找出互相衝突的結論（D464 (2)）：例如同一個操作、同一個結果，對同一個名詞給了兩個不同的效果。
      - 2026-12-22 owner 同意在第 8 步之前加兩件事（D496）：先盤點 `specdesk-spec` 現有的 Rule 哪些邏輯還檢查不了，再照結果設計和補格式。原則是 spec 裡跟邏輯有關的都要能檢查。盤點完成，owner 同一天決定補格式的各組全部都做（D497–D501），順序和狀態見 phase-1「建模擴充」，停點見 §1.2.22。
      8. 改寫 skill 和既有的規格：撰寫指引改成新寫法，在 `specdesk-spec` 開變更集改寫受影響的章節。
    - 2026-12-19 owner 對本機的 Claude Code session 說「好 請你根據上述計劃一路做完提到的所有項目，我授權你這一路開發、審核、CI通過、合併」。「上述計劃」指上面這兩段。本機 session 照 §4.2 的流程一項一項做，每一項經獨立 review、CI 通過之後自己 merge；RFC 沒寫或不清楚的地方仍然停下來問 owner。

### 2.2 各項開工前要讀的 RFC

每一項都先讀 phase-1.md 那一列的「驗收」和它標的 D 編號（`docs/rfc/decisions.md`），以及 [W-03 設計第三版](../rfc/research/w03-design-v3.md) 對應的章節（實作細節的起點）。#264、#265 在 phase-1 還沒有項目，讀 Issue。#263–#269 的 Issue 本文寫得比後來的決定早：#263 要記的 D 是 D459，#267 要問 owner 的是 D462，#268 列的設計題是 D460，#269 的四件事是 D461，都已經定了，以 decisions.md 為準。另外：

| 項目 | RFC 章節 |
| --- | --- |
| W-03h1 交接的核心（P1-16） | `domains/18-handoff.md` 全章（特別是 §2「版本一致性」、§2.1 的展開和 pin、結構化內文的交接內容）；`domains/11-semantic-spec.md` §6（覆蓋和證據）、§7.4（四種診斷）；`cross-cutting/21-relations.md` §2、§5；`docs/rfc/01-lifecycle.md` §3（G2 的檢查項目）；`cross-cutting/29-platform-accounts.md` §8（讀取交接的專案狀態，驗收第 4 點）；D265、D279、D281、D357、D362，以及 P1-16 依據欄（phase-1.md）的全部 D 編號（D78、D84、D93、D110、D126、D156、D236、D247、D261 等）。注意：W-03g1 把「範圍是空的未完成」和邊界覆蓋的資訊放在 `computeCoverage().findings`，不在 validate，readiness 要把它們併進來（11 §6 的推得） |
| W-03b2 證明層 | 11 §6（證明能處理的片段、證據層級）；`cross-cutting/26-packaging-migration.md` §8.1；D345、D360；`packages/bedrock/docs/` 的 expression 文件。bedrock 不能有 SpecDesk 概念（D344） |
| W-03b3 PBT 和 expression 轉正 | 11 §6（PBT、自動推出的性質、撰寫的性質）；D328、D347、D361、D364；bedrock 的 mutation 門檻（本文件 §6） |
| W-03g2 specdesk 的 PBT 和規格 mutation | 11 §6、§7.4；D328、D337、D347、D360、D361、D368 |
| W-03h2 Decision 的種類和豁免 | 11 §7.4（豁免）；`cross-cutting/27-review.md` §3、§4；D265、D276、D278、D329、D353 |
| W-03h3 交接的 Lifecycle 內容（P1-25） | `domains/18-handoff.md` §2.1；`domains/11-semantic-spec.md` §7（特別是 §7.4、§7.5）；D84、D156、D231、D241、D263、D264、D265、D323、D339、D357、D362（P1-25 的依據欄，phase-1.md） |
| W-03i1、W-03i2 Workbench（P1-26） | `domains/11-semantic-spec.md` §6（視覺化，含覆蓋和證據層級的顯示）；D116、D142、D264、D265、D306、D312（P1-26 的依據欄），以及 W-03i1、W-03i2 驗收欄標的 D 編號；Vue 的寫法照 repo 既有的元件 |
| W-03j skill（P1-29 的結構化內文部分） | `cross-cutting/24-mcp-skills.md`；skill 用英文（AGENTS.md 的語言規則） |
| W-05 guard 抽象 | 11 §7.4（跨模型 guard 檢查、假設說明）、§8（決策表和 guard）；`domains/18-handoff.md` 的假設說明；D263、D345、D355、D396；phase-1.md 的 W-05 一節。`packages/bedrock/src/lifecycle/model-analysis.ts` 的可用事件表和「只用指定事件走不走得到 final」是做法的起點 |
| W-06 提早寫一小塊規格 | 26 §3（起點資料、既有專案導入的流程）；`01-lifecycle.md` §5；D70、D137、D162、D397；phase-1.md 的 W-06 一節 |
| W-07 正規化覆蓋率 | 11 §6（測試依據覆蓋、正規化覆蓋率）、§7.4（四種診斷）；D264、D265、D267、D398；phase-1.md 的 W-07 一節；W-06 留下的紀錄 |
| S-01 | D263、D243、D313、D345、D396；phase-1.md 的 S-01 列 |
| #263 `readiness` 的 `preExisting` | `domains/18-handoff.md` §2「base 上就有的項目」；D459；比對方式和 `validate_change_set` 的 `preExisting`（§1.2.20）相同 |
| #264 Decision 種類的表單 | `domains/11-semantic-spec.md` §7.4（豁免、記錄時的拒絕）；`cross-cutting/27-review.md` §3、§4；D265、D276、D278、D329、D353、D357；Issue 裡 owner 的原文 |
| #265 讀取工具統一收 `at` | `cross-cutting/24-mcp-skills.md` §1；D165、D223；Issue 裡 owner 的原文；[spec-migration-record.md](spec-migration-record.md) §4.4 |
| #266 範例的目標、命中和斷言 | 11 §6「範例的目標、命中和斷言」；D264、D451、D455 (1)，D472 把缺口歸成 E 級；phase-1 那一項列的實作起點 |
| #267 「已轉移」標示和寫入被拒計數表 | `cross-cutting/26-packaging-migration.md` §3；D283、D456 (1)、(3)、D462 |
| #268 規格大綱與 Feature 頁 | 11 §2「Feature 的關鍵情境」、§6「規格大綱」「章」「Feature 頁」；D457、D460，以及被它們取代的 D436、D439；D472 把 `keyScenarios` 的目標種類不對從寫入拒絕改成 warning |
| #269 取用規格材料 | `domains/18-handoff.md` §1、§2「材料種類」；24 §1；D458、D461 |
| 建模擴充 | [research/modeling-extension.md](../rfc/research/modeling-extension.md) §11、§13；`cross-cutting/21-relations.md` §4「問題的分級」；D463–D473；每一步在 phase-1 那一項標的章節 |

## 3. 等 owner 決定的事

- **規格閱讀分層的細節**（D439，不急）：§1.2.16；七點都是寫 RFC 時自己定的，最主要的是第一次打開是閱讀模式、`mainScenario` 不算進 digest 也不讓 Impact 擴散、後備主情境照 Scenario 的 ID 挑第一個走到 final 的。第 7 點的決策表部分已由 D440 修訂（作者指定）。2026-12-18 D457 把 `mainScenario` 換成 Feature 上的關鍵情境清單、取消第 5 點的後備，Feature 頁改用情境切換器；還沒有實作，排在 [phase-1.md](phase-1.md) 的「之後的工作」。
- **第一位平台管理員連結的細節**（D434，不急）：§1.2.14；八點都是實作時自己定的，最主要的是連結只在記憶體（重新啟動就換新的）、停用最後一位管理員之後不再產生（照 D195 用 CLI 補救）、伺服器印的那一次不經過 log 遮罩。
- ~~優劣相當、留給 owner 的兩件~~（2026-12-16 整理判讀時留下的：定義的 digest 算不算 `key` 和標題；狀態謂詞 `enabled`、`deadEnd` 看不看 guard）。 **2026-12-16 owner 照建議定案：D428（維持含 `key` 和標題，那時的現狀；先前這裡把現狀寫成「不算」是寫錯）、D429（看 guard，實作在 P1-31 之後，見 §2.1 第 11 點）。**
- **RFC 裡的〔待討論〕**（`node docs/rfc/tools/check.mjs` 會列出）：`cross-cutting/26-packaging-migration.md` §7（Expression、Predicate、Operation Contract 的研究）；`domains/16-api-contract.md` §1「產生的部分不存檔」裡引用名詞的寫法（這一條本身是〔共識：D333〕，只有引用名詞的寫法在第 4 階段決定）；`domains/12-wireframes.md` §2 的 `update_sketch` 要不要改用 ID 操作（2026-12-17 隨 D445 加入）。「Operation Contract 放在哪一層」2026-12-18 由 D463 定成語意的「操作」，實作排在建模擴充（D473）。guard 抽象、提早寫一小塊規格、正規化覆蓋率的設計題在 2026-12-14 定案（D400–D402、D405）。
- ~~W-05 的上限數值~~：owner 在 2026-12-15 選定 4096，量過之後照改（D414）；同一天改成可以調整、預設值量過之後定（D415）。
- ~~W-05 上限的判讀~~（D415 推得的部分，不急）：(1) 預設值 1,048,576 組、工作量 50,000,000，最久約 5 到 30 秒；(2) 用平台的環境變數調整，要重啟才生效，沒有做成每個 Workspace 各自設定；(3) 檢查還是在讀取鎖裡跑，長時間的檢查和 HTTP、MCP 用戶端的逾時怎麼配合沒有看過。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~Lifecycle 檢查和公式證明上限的判讀~~（D421 推得的部分，不急）：§1.2.5 列的七點；最主要的是預設值 4,000,000（寫入時鎖裡最久大約 1 秒）和 4,096（證不出的主張最久大約 0.4 秒），以及檢查不搬出寫入路徑。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~W-05 的判讀~~：§1.2.2 列的判讀 RFC 11 §7.4 標〔推得：D405〕，還沒有經 owner 確認；其中狀態謂詞 `enabled`、`deadEnd` 不看 guard，所以 guard 讓一個非終點狀態的出口全部不產生時，「不會卡住」的 invariant 抓不到（「之後一定會」的抓得到）。 **2026-12-16：其餘照做出來的樣子確認（D426）；`enabled`、`deadEnd` 改成看 guard（D429）。**
- ~~W-06 開工時要先確認的事~~：W-06 在 2026-12-14 完成（[w06-record.md](w06-record.md)）。
- ~~**試寫規格之前要 owner 決定的事**（2026-12-17 起一次問一件）~~：2026-12-17 都決定了：(1) 先試寫再決定（D442）；(2) 照建議設定（§1.2.17）；(3) 試寫不算統計（D443）；(4) 一律走平台（D444）。當時列的是：(1) RFC 在 specdesk 自己的規格重寫之後的地位；(2) homelab 上的角色、Agent token 和 Claude 用的暫時帳號；(3) 要不要先做 D283 的統計（寫入被拒的計數表還沒有實作，migration 停在 v21）；(4) `specdesk-spec` 的修改是不是一律經過平台（§1.2.16 的三個 commit 沒有經過）。
- **試寫 token 這一塊之後要 owner 做的事**（2026-12-17，trywrite-record.md §2、§6）：(1) 在實例上審查、核准、merge 試寫的變更集，之後撤銷試寫用的 Agent token；~~(2) D199「超過」是總效期還是剩餘效期；(3) D179 限定職責的 token，擁有者失去其中一個職責、另一個限定職責仍給同一個權限時，權限算不算數~~（2026-12-17 owner 照建議定案：總效期、算數，D450；規格和「Agent token 選定了核准權限」那一列的 `infeasible`（D451 (7)）owner 回覆「補進去同一個既存變更集」，同一天寫進 (1) 的變更集）；~~(4) RFC 的地位（D442）~~（2026-12-17 owner 決定逐步轉移，D452）。(1) 的審查和核准改由 homelab 用 `temp_claude` 做（D452 (2)）。試寫的變更集 2026-12-17 12:10Z merge（`specdesk-spec` `ba8f2b8`，spec-migration-record.md §3.1）；撤銷試寫用的 Agent token 這一項，homelab 的資料沒有提。
- ~~**規格轉移還沒定的事**（2026-12-17，D452 (5)，[spec-migration-record.md](spec-migration-record.md) §5）~~：2026-12-18 owner 都決定了（D456）。(1) 轉移的變更集 merge 之後，RFC 那一節標「已轉移」並凍結，內容以規格為準，之後的決策仍記成 D 編號，規格的內容走變更集修改；~~(2) merge 由誰做~~（owner：「核准後一起 merge」）；(3) `temp_claude` 由 AI 操作的核准是轉移期間的例外，22 §1.2、§2 不改，轉移結束後停用 `temp_claude`；(4) 轉移期間的寫入被拒計入 D270 的統計，從紀錄回填（spec-migration-record.md §4.1）。RFC 的「已轉移」標示和凍結的檢查、D283 的計數表排進 [phase-1.md](phase-1.md) 的「之後的工作」。當時列的是：(1) 章節怎麼標示成已轉移、兩邊不一致時以哪一邊為準、之後的決定記在哪裡；(2) merge 由誰做；(3) AI 操作的帳號核准怎麼對上 22 §1.2、§2；(4) 算不算 D270 的統計期間、D283 的計數表要不要先做。
- ~~**長期的 specdesk 實例架在哪裡**（D401）~~：2026-12-16 owner 決定架在自己的 homelab（D441，§1.2.17）。下面是當時記的雲端環境的限制，仍然成立：接手開發的雲端環境的 proxy 擋 push 到 `refs/specdesk/*` 和刪分支，w06-record.md §2 有細節；平台在這裡不能直接綁 GitHub 上的 repo（403 被分類成沒有寫入權限，沒有走到改推分支的退路；退路也會碰到 proxy 擋刪分支）。這個環境只適合像 W-06 那樣綁本機副本再用 git push。
- **2026-12-13 對話裡提過的兩個提案**：owner 在 2026-12-14 決定都先不排進計畫。Operation Contract（包括「事件宣告會改哪些名詞」和後置條件重用 `followUp`）定了方向、留在待研究（D406，backlog §11）；2026-12-17 試寫出現了實例，「事件宣告會改哪些名詞」排進第 2 階段的設計（D451 (1)），其餘照舊待研究；同一天 D455 (3) 把後置條件也納入 P2-15 的設計；兩條 Rule 對同一件事結論不同的比對記進待研究清單，等真的案例（D408）。 **2026-12-18：D463 把 Operation Contract 做成「操作」節點（事件改哪些名詞、後置條件都在操作的結果上），P2-15、P2-16 改排進 phase-1「之後的工作」的「建模擴充」（D473）；D464 把結構上認得出來的同一件事（同一個操作、同一個結果對同一個名詞的兩個 `effect`）的比對排進計畫，其餘照 D408 待研究。**
- ~~W-03b3 的判讀~~：owner 在 2026-12-14 整批確認，記成 D409；預設的上限仍是暫定值。
- ~~W-03g2 的判讀~~：PR #155 的說明列了 28 點，§1.2 摘了和 RFC 字面有出入的幾點；RFC 裡都標〔推得〕，還沒有經 owner 確認。其中「未完成也算抓到 mutant」比 11 §6 原文寬，「`defined` 證明之後要不要補抽樣位數上限」和「證明落不上去的切換點要不要從門檻數扣掉」是要 owner 選的。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~W-03h2 的判讀~~：PR #158 的說明列了 15 點，第 1 點已經定案（D410），其餘 14 點 RFC 裡標〔推得〕（11 §7.4、18 §2、27 §4），還沒有經 owner 確認；§1.2 摘了比較要緊的幾點。其中記錄豁免時的拒絕規則是新的寫入拒絕規則；「錨點的位置存內容的 digest，還是讓錨點有元素 ID」和「同位置的好幾筆矛盾一份豁免全部涵蓋」是要 owner 選的。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~W-03h3 的判讀~~：PR #161 的說明列了 8 點，RFC 18 §2、§2.1 標〔推得〕，還沒有經 owner 確認；§1.2 摘了比較要緊的幾點。其中「定義的 digest 算不算 `key` 和標題」是要 owner 選的。 **2026-12-16：其餘照做出來的樣子確認（D426）；定義的 digest 維持含 `key` 和標題（D428）。**
- ~~依賴鏈上範圍外的決策表有已知矛盾時，擋不擋這份交接~~：owner 在 2026-12-14 選定「擋」（D411）；同一天實作（`readiness.ts`、`context.ts`，`tests/handoff-context.test.ts`）。
- ~~D411 實作時的判讀~~（18 §2.1 標〔推得：D411〕，還沒有經 owner 確認）：只算表上的已知矛盾，表的未完成、檢查沒有完成和那條 Rule 的其他診斷不列；那條 Rule 上的留言串只算記錄這張表的豁免的（`waive`，`finding` 在表上；沒有 `finding` 的現在涵蓋表上的矛盾才算），其他留言串和 Decision 不算。 **2026-12-16 owner 照建議整批確認（D426）。**
- **D429 實作時的判讀**（2026-12-16，11 §7.4 標〔推得：D429〕；照 owner 說的沒什麼好決定的就照建議，這一點是自己定的）：用 `member` 選的狀態謂詞照那個 member 自己的模型判斷，不看 guard（§1.2.13）。
- **D427 實作時的判讀**（2026-12-16，11 §7.2 標〔推得：D421、D427〕；照 owner 說的沒什麼好決定的就照建議，這兩點是自己定的）：§1.2.13 列的兩點，最主要的是整合層的快照數和轉換數也跟著設定走（D427 只寫了工作量）。
- **關閉的變更集的檔案清單**（2026-12-17，homelab 回報的第 1 項；照 owner 說的沒什麼好決定的就照建議，這三點是自己定的）：23 §3、27 §7（D449）沒有寫關閉的變更集的「檔案和作者」列什麼。(1) 已 merge 的用 base 到 merge commit 算（squash 的樹就是 head 的樹，合併變更集的 Workspace 也換成 head），已放棄的用 base 到 head 算；(2) 讀不到時（commit 已經被清掉、diff 失敗），HTTP 和 MCP `get_change_set` 帶新欄位 `changedPathsAvailable: false`，畫面寫「讀不到檔案清單」，不寫成 0 個，並記一筆 warn；開啟中的變更集讀不到時也一樣；(3) 關閉的變更集真的沒有改到檔案時寫「沒有改到任何檔案」，不寫「還沒有」。新欄位是附加的，`changedPaths` 照舊一定是陣列。
- **D425 實作時的判讀**（2026-12-16；照 owner 說的沒什麼好決定的就照建議，這七點是自己定的）：§1.2.13 列的七點，最主要的是 MCP 讀名詞也帶 `referencedBy`（RFC 同一句也寫了），和 Scenario 的邊界用 Rule 的邊界覆蓋、不是只算這個 Scenario 的列。
- **D459 實作時的判讀**（2026-12-19，#277，18 §2 標〔推得：D459〕；這一點是自己定的）：base 的覆蓋用和來源相同的留言串、記錄的 Decision 和 Workspace 設定算，只換成 base 的內容。理由是 D459 的「同一組檢查」：一條 Rule 的「接受為驗證依據」在 base 上有效，變更集改了這條 Rule 讓它失效，來源上的覆蓋缺口就不標 `preExisting`；不帶 Decision 算 base 會誤標成 base 上就有。不同意時改 18 §2 和 `src/platform/handoff/context.ts`（`buildHandoffContext` 算 base 覆蓋的那一段）。
- **D423 實作時的判讀**（2026-12-16，18 §2.1 標〔推得：D423〕；owner 說過沒什麼好決定的就照建議，這三點是自己定的，記在這裡供之後看）：§1.2.13 列的三點，最主要的是只算公式和展開的 Predicate 上歸屬公式的超出值域，性質不算。
- ~~依賴鏈上範圍外的公式有已知矛盾時，擋不擋這份交接~~：D411 只講決策表。公式的結果超出值域（`formula.result_out_of_range`）也是已知矛盾，範圍外的 Rule 持有、沿依賴帶進來時現在不擋，診斷用 `uri` 讀得到。照 D411 的理由應該一樣擋，但這是新的阻擋規則，等 owner 決定。 **2026-12-16 owner 照建議定為「擋」（D423），實作見 §2.1 第 11 點。2026-12-16 完成（§1.2.13）。**
- ~~W-03i1 的判讀~~：§1.2 列了 8 點，PR #164 的說明也有，還沒有經 owner 確認。都是畫面和讀取的形狀，沒有新的型別規則、診斷種類或寫入拒絕規則。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~W-03i2 的判讀~~：§1.2 列了 8 點，PR #166 的說明也有，還沒有經 owner 確認。一樣都是畫面和讀取的形狀，沒有新的型別規則、診斷種類或寫入拒絕規則。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~W-03j 的判讀~~：§1.2 列了 5 點，PR #168 的說明也有，還沒有經 owner 確認。都是撰寫指引的寫法，D266 也說 skill 在 dogfood 期間修訂。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~覆蓋要不要有 MCP 工具~~：W-03g2 留下「覆蓋的 MCP 和 HTTP 出口」。HTTP 的出口在 W-03i1 做了（追溯矩陣的讀取）；MCP 這邊，24 §1 的工具清單沒有覆蓋或追溯矩陣的工具，Agent 現在只能從交接的 `coverage` 看到。要加就是改 24 §1，等 owner 決定。 **2026-12-16 owner 照建議定為「加」，另外把 MCP 讀取缺的決策表檢查結果、邊界和建議列照 RFC 補上（D425），實作見 §2.1 第 11 點。2026-12-16 完成（§1.2.13）。**
- ~~Lifecycle 兩種命名的比對範圍~~（PR #159）：D337 的等價測試現在不比兩處和探索順序有關的結果：同一種 lint 診斷超過 50 筆時列出的是哪 50 筆（只比總數），以及預算邊界上「檢查沒有完成」的訊息（只比位置和嚴重度，D351）。這是測試端的判讀，產品一律用 ID 命名、行為沒有改；還沒有經 owner 確認。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~W-07 的判讀~~：owner 在 2026-12-15 決定，第 1、2 點改成作者標示數值（D413，W-08 實作），第 3 點維持現狀（D412）。PR #171 說明裡其餘 3 點仍是〔推得〕。 2026-12-16 整理判讀時沒有讀到這 3 點的原文，不在 D426 的確認範圍裡。
- ~~W-08 的判讀~~：§1.2.3 列的判讀 RFC 標〔推得：D413；W-08〕，PR #175 的說明也有，還沒有經 owner 確認。都是比對和列出的細節，沒有新的寫入拒絕規則（片段的檢查照 21 §2）。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~`specdesk-spec` 的 Rule 要不要改標~~：6 條 Rule 的 statement 裡引用的章節和 D 編號現在列在沒有標示的數字裡（只是資訊）。標成純文字片段清單就會空，但會改這些 Rule 的 digest；等 owner 決定，不急。 **2026-12-16 owner 照建議定為在下一個 `specdesk-spec` 變更集順手改標成純文字片段（D426）。** **同一天改成把引用搬到 Rule 的 `notes`（D438）。**
- **刪不掉的分支**：這個環境的 proxy 擋刪分支，先前列的分支 owner 在 2026-12-15 都刪了（remote 只剩 main）；之後 merge 完的要 owner 刪（owner 的 MacBook 上的 Claude Code 工作階段可以代刪，先問 owner）。2026-12-17 remote 上已經 merge、可以刪的：`docs/spec-reading-layers`、`feat/d433-first-admin-link`、`feat/d440-decision-table-example`、`feat/feature-main-scenario-state-title`、`feat/spec-comment-pins`、`feat/spec-diagram-fit`、`feat/spec-readable-layout`、`feat/spec-reading-mode-feature`、`feat/spec-reading-nouns`、`feat/spec-reading-rule-scenario`、`feat/spec-reading-scenario`、`fix/project-tabs-layout`、`fix/reading-predicate-title`、`fix/spec-reading-followups`、`fix/spec-reading-polish`、`fix/table-header-space`。`verify/pr-2xx-screenshots` 是 PR 留言裡的截圖，刪了圖就壞，留著。
- ~~**S-01 的結論**~~：2026-12-15 owner 照報告的建議決定（「照建議訂」），記成 D416–D420。決定時自己定的判讀列在 §1.2.4，還沒有經 owner 逐項看過。
- ~~P1-33 的判讀~~：§1.2.6 列的八點，RFC 11 §7.4、§8 和 18 §2.1 標〔推得〕，PR #181 的說明也有，還沒有經 owner 確認。最要緊的兩點：只落在走不到的組合上的矛盾仍然算已知矛盾（只有缺口改看可達組合）；交接和覆蓋把「缺口只在走不到的組合上」的表算成沒有缺口。merge 之後可以刪的分支：`feat/p1-33-cross-model-guard-check`。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~P1-29 的判讀~~：§1.2.8 列的八點（句型和 Design by Contract 對應到哪一種錨點、九個失敗和例外問題、不該用 Lifecycle 的反例、工具的分組），24 §2 只列了題目，內容是這次寫的，PR #183 的說明也有，還沒有經 owner 確認；D266 寫明 dogfood 期間修訂。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~P1-28 的判讀~~：§1.2.9 列的三點（服務層的矩陣只跑有資源的四個分類、「呼叫不了」用服務層證明、Workspace 設定的定案用變更集錨點測），PR #184 的說明也有，還沒有經 owner 確認。`{scope:"workspace"}` 錨點 owner 已經決定先不做（§1.3），哪個階段做還沒有排。merge 之後可以刪的分支：`feat/p1-28-permission-categories`。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~P1-27 的判讀~~：§1.2.10 列的五點（變更集頁列哪些串、開新串預設阻擋、定案按鈕什麼時候出現、Agent 的標示、影響確認的串不在這個面板），第二個 PR 的四點（Impact 面板只在開啟中的變更集顯示、影響確認串的呈現、「Impact」不翻譯、哪些 Lifecycle 列出來），第三個 PR 的四點（收件匣是專案裡的分頁、預設只看未讀、不自動標成已讀、不屬於變更集的串只列出來），第四個 PR 的五點（送出失敗後重讀候選、過期的對象拿掉並寫出來、自己也列在候選、順序、預設收合），第五個 PR 的九點（面板放在開啟中的變更集頁、查詢參數的處理、讀一個的路由不檢查 ID 格式、連結只顯示文字、引用的節點只列種類和 ID、一次展開一個、JSON 的顯示上限、Asset 列表什麼時候讀、篩選的用字），第六個 PR 的十點（範圍清單什麼時候讀、改到的節點怎麼對應到範圍、刪掉的節點怎麼算、哪些修改不列、間接受影響的 Feature 不列、上限、從頭重新檢查、清單和版本對不上時不能按、訊息的顯示方式、用字）。`readiness` 在變更集頁怎麼呈現 owner 在 2026-12-16 選定「按檢查才讀」。不阻擋。 **2026-12-16 owner 照建議整批確認（D426）。**
- ~~P1-02 的判讀~~：§1.2.11 列的七點（測試打哪一層、一個案例一個測試、每個案例只有一種處理、D336 之後 K 和 Y 系列的歸類、步驟順序的兩個案例、W2 和 N1 不搬、落點欄寫測試檔）。都只影響對照表和測試，沒有改產品行為；不同意時改對照表那一列和同代號的測試。 **2026-12-16 owner 照建議整批確認（D426）。**
- **2026-12-23 還沒問或還沒回答的**：
  - 狀態模型要不要有「對每一個主體都做」的寫法（已定案先不加，D554 (7)）。例子：調低 token 最長效期時，撤銷所有超過的 token；現在一次呼叫只碰到一個主體，相關的主張會報不成立。Claude 建議先不加，第 8 步改寫規格時看有多少再決定，代價是這種規格要寫成清單。
  - ~~「新造成的」改用重放判斷之後（組 0a-3），抽樣找到的反例要不要擋 merge~~：owner 2026-12-23 決定擋，可以豁免（D505）。
  - phase-1 的 1c-3 和 0a-2b 的「還沒決定」列了問題和建議，實作到時再定，影響對外格式的先問 owner。
  - 第 8 步開工前，要先和 owner 確認 homelab 端怎麼分工（D444）。
- **第 1 階段恢復的時機**：W-03、W-06、W-07、W-05、W-08 和 S-01 都完成了（2026-12-15），由 owner 決定。
- ~~錨點連到另一條 Rule 的 Predicate 時，證據層級怎麼算~~：owner 在 2026-12-14 決定維持現在的算法，同一次求值只記在錨點那一格（D403）。
- ~~豁免要綁到哪些節點~~：owner 在 2026-12-14 選定綁檢查依賴的全部節點（D410）。
- ~~沒有 base 時 `get_impact(refs=[Scenario])`~~：owner 在 2026-12-14 決定改成對稱，列出這個 Scenario 的每一列（D404）；2026-12-14 實作（`expression-impact.ts`，`tests/examples.test.ts`）。
- 先前 session 的 owner 授權（見 §4.1）：2026-12-12 owner 在對話中說新環境一樣由它評估 commit、PR、merge 的時機；RFC 的決定和範圍變更仍然要 owner。owner 在 2026-12-14 確認新環境維持全部走 PR，RFC 和計畫的狀態更新也不直接 push 到 main。commit 的作者照 owner 2026-12-13 說的掛 owner 的名字，協作的 AI 列在 `Co-Authored-By`。
- **建模擴充自己推的兩點**（2026-12-18，不急）：owner 沒有逐題回答，Claude 寫 D472 時照既有的決定推的。(1) 宣告的主張超過證明上限時，照 D360 只標證據層級、不產生診斷；只有需要證明才算完成的檢查證不出來，才算檢查沒有完成。11 §7.4 標〔推得：D360、D472〕。(2) Lifecycle 編譯時用完上限，算存放的大小上限（A 級，寫入拒絕）；探索時用完照舊是檢查沒有完成（D 級），11 §7 標〔推得：D472〕。不同意時改 D472 和 11 §7、§7.4。

對話裡談過、但沒有寫進 `decisions.md` 的內容一律不算定案。目前沒有已談妥卻沒記錄的決定：除了 B2 a、B3 a'（原文在 Issue #264、#265，沒有記成 D 編號的理由見 §1.1），owner 選定的每一題都已經記成 D 編號（2026-12-23 確認，最新到 D503）。

## 4. 工作習慣和做法

### 4.1 owner 的偏好（來自先前 session）

以下是 AGENTS.md 和 RFC 沒寫、先前 session 照著做的偏好和規則。大部分是 owner 在對話中說的（附日期的那幾條）；「只問真正的決定」和回報格式是先前 session 的通用工作規則，owner 一直照這個方式和它合作。授權類的項目是給先前那個 session 的，新環境要不要沿用，請先向 owner 確認：

- **最佳做法優先**（2026-12-07）：專案還在早期，沒有真實資料的部署。提選項時依最終設計的品質排序（正確性、單一權威、清楚、可驗證），改寫成本只當資訊，不當決定因素。已確認的決定擋住最佳設計時，明確提出修訂，不要繞過。
- **只問真正的決定**：分成 True Decision（有實質替代方案、影響契約、持久資料、架構、重要 UX）、推得（能從既有決定推出）和實作細節。後兩類自己決定，推得寫進 RFC 時標〔推得〕和依據的 D。只問 True Decision。
  - 問的時候：每題附具體例子（例如訂單付款的情境），推薦的選項放第一個並說明取捨；彼此獨立的問題可以一起問。
  - 踩過的坑：用「類比」推出的規則常被 review 推翻。新的型別規則、新的診斷種類或嚴重度、新的寫入拒絕規則，都要問 owner，不要當成推得（D375、D376、D378 都是這樣來的）。
- **不要把自己的提案寫成〔共識〕**。〔共識〕只對應 `decisions.md` 裡 owner 確認過的 D 編號。
- **單線作業**（2026-12-04）：一次一個工作項目，做完 review、修正、CI、merge、更新計畫狀態，才開始下一項。不要平行開多個實作 PR，也不要疊 stacked PR。
- **自己 merge**（2026-12-07）：先前的 session 獲授權在「獨立 review 加上 CI 全綠」之後自己 merge PR；RFC 的決定和範圍變更仍然要 owner。 2026-12-18 owner 對本機的 session 說「靠你 review 我就信任你不 review 了」。本機 session 的理解：講的是 #274，獨立 review 的問題修完、CI 通過就 merge，不等 owner 看；沒有當成其他 PR 的授權。
- **RFC 和計畫的狀態更新**：先前的 session 獲授權把 owner 已確認的 RFC 內容、以及計畫狀態欄的更新直接 commit 並 push 到 main（不開 PR）。功能和程式碼一律走 PR；實作過程中產生的決定（新的 D 編號）跟著那個 PR，放在獨立的 docs commit（見 §4.2）。 **2026-12-14 owner 確認新環境維持全部走 PR**：狀態更新跟著該項工作的 PR 一起進，單獨的文件更新開純文件 PR，CI 過了自己 merge；不直接 push 到 main（CI 會跑 RFC 的檢查工具，直接 push 會跳過它）。
- **bedrock 的邊界**（D344）：bedrock 要保持可以獨立發布，任何需要 SpecDesk 詞彙的東西（節點 ID、錨點、覆蓋、證據層級、readiness、Impact、MCP、D265 的診斷種類）都留在 specdesk。
- **不要主動提簡報**：owner 會明說什麼時候要更新簡報。
- 回覆和文件用台灣繁體中文；回報 repo 的修改時第一行寫「狀態：完成／部分完成／受阻／未驗證」。

### 4.2 每個工作項目的流程

先前 session 的做法如下，效果穩定：

1. **開工前**：讀 phase-1.md 那一列的驗收、標的 D 編號和 RFC 章節；確認前一項已 merge、計畫狀態已更新。
2. **實作**：在自己的分支（`feat/w03xx-…`）實作，開 PR 到 main。PR 說明引用工作項目編號和 D 編號。要求：
   - 驗收條件從 RFC 和計畫推，不從實作反推。
   - 每個宣稱保護某個行為的測試，都要證明在沒有實作或修正時會失敗（刻意改壞實作，確認測試失敗）。
   - RFC 沒寫、不清楚或互相矛盾時停下來，列出問題（附 RFC 位置、具體例子、建議做法）。
3. **獨立 review**：另開一個 reviewer，只給它 PR、計畫那一列和權威的 RFC 章節、D 編號，不給作者的說明和結論（給了容易只是附和）。要求每個 finding 附 `file:line`、具體的失敗情境和可以重現的證據（probe 測試），並列出 RFC 缺口。
4. **分類 finding**：bug 和推得的修正直接交給實作端；True Decision 問 owner，owner 決定後記成新的 D 編號（接在 `decisions.md` 最後一號後面）並寫進 RFC，和程式放在同一個 PR 的獨立 docs commit。
5. **第二輪 review**：修正動到核心邏輯（身分、依賴圖、Impact、預算、寫入檢查）時，再派一個 reviewer 只看修正的 diff。W-03 的項目通常要兩到四輪。
6. **merge 前自己確認**：CI 全綠（`gh pr view <n> --json statusCheckRollup`）；`node docs/rfc/tools/check.mjs` exit 0；新的 D 編號接續、沒有重號；diff 範圍沒有超出工作項目。
7. **merge**：`gh pr merge <n> --merge --delete-branch`（merge commit，不 squash）。
8. **收尾**：在 main 上更新 phase-1.md 那一列的狀態欄（「完成：#PR（摘要；D 編號）」），commit、push。

### 4.3 踩過的坑

- **check.mjs 不要接 pipe**：`node docs/rfc/tools/check.mjs | tail -1 && git commit` 會吃掉失敗的 exit code（2026-12-03 因此把壞掉的 RFC 推上 main）。讓 exit code 直接決定要不要 commit。
- **stacked PR**：merge base PR 時用了 `--delete-branch`，GitHub 會直接關掉疊在上面的 PR，而且關掉的 PR 不能改 base。要先 `gh pr edit <上層> --base main`。現在改成單線作業，原則上不疊 PR。
- **D 編號撞號**：同時有兩個 PR 加 D 編號時會撞。單線作業下不會發生；加之前先看 main 上 `decisions.md` 的最後一號。
- **PostgreSQL 測試清單**：新的測試檔如果用到 PostgreSQL，要加進 `scripts/test-plan.mjs` 的 `POSTGRES_TEST_FILES`；`tests/database-test-coverage.test.ts` 會檢查。
- **i18n 的術語白名單**：新的英文術語出現在 zh-TW 文案裡時，i18n guard 會擋，要加進 `tests/support/i18n-allowlist.mjs` 的 `GLOSSARY_NOUNS`（例如 W-03d 加了 Predicate）。
- **reviewer 的 probe**：review 常寫 probe 測試證明 finding。實作端修正時，把 probe 的情境改成正式的回歸測試，並確認修正前會失敗。
- **bedrock 的公開 export**：打包後的使用端檢查（`packages/bedrock/tests/expression/consumer`）會比對公開 export 的完整清單，多一個、少一個都失敗，而且只在 CI 的 packages job 和 `verify-tarball.mjs` 跑，`pnpm --filter bedrock run test` 不會跑到。改到 bedrock 的公開 API 時，先在本機 build、pack 再跑 `node packages/scripts/verify-tarball.mjs <tarball>`（W-03g2 因此紅了兩次 CI）。
- **mutation 測試**：bedrock 的 mutation 門檻是不算 timeout ≥ 90%（`mutation-packages.yml` 手動觸發，見 §6）。改到 bedrock 某個模組的核心時，跑那個 target 確認沒有掉到門檻以下。

## 5. 開發環境

### 5.1 從全新 clone 到 `pnpm check`

1. **Node**：24.11 以上的 24 系列（`package.json` 的 `engines` 是 `^24.11.0`，CI 用 24.20.0）。bedrock 另外在 Node 22 跑一次 CI。
2. **pnpm**：10.34.4（`packageManager` 欄位；可以用 `corepack enable` 取得）。
3. `pnpm install`。workspace 的每個專案各有自己的 `pnpm-lock.yaml`（`sharedWorkspaceLockfile: false`）。安裝腳本的白名單由 `pnpm run check:builds` 檢查。
4. **Playwright**：瀏覽器測試需要 Chromium：`pnpm exec playwright install --with-deps chromium`（Linux 需要系統相依套件，`--with-deps` 會裝；沒有 root 權限時要另外處理）。
5. **`.reference/`**：只有 GitHub clone 也能建立，因為 uiux 的 `1e82b6db` 在 main 的歷史裡。在 repo 根目錄執行 `mkdir -p .reference/uiux-1e82b6db && git archive 1e82b6db | tar -x -C .reference/uiux-1e82b6db`。淺層 clone（`--depth`）拿不到這個 commit，要先 `git fetch --unshallow`。只有要參考舊程式時才需要，`pnpm check` 不需要。
6. **`SPECDESK_SECRET_KEY`**：測試不需要設定，`tests/support/global-setup.ts` 每次產生一把。手動啟動伺服器（`pnpm dev`、CLI）才需要，產生方式見 README（`openssl rand -base64 32`）。不要把金鑰寫進 repo。
7. `pnpm check`：依序跑 lint、`check:builds`、build、typecheck、vitest 全套、`smoke:package`、`smoke:server`。改到 `packages/` 時另外跑 `pnpm packages:check`。
8. **PostgreSQL 測試**：`pnpm check` 只跑 SQLite。PostgreSQL 的變體用 `pnpm test:postgres`，需要一個 PostgreSQL 資料庫（CI 用 `postgres:17`），用 `SPECDESK_TEST_DATABASE_URL` 指過去（CI 用 service container，見 `ci.yml` 的 postgres job）；`SPECDESK_TEST_DATABASE_KINDS=postgres` 只跑 PostgreSQL 的變體。
9. **Docker image**：`node scripts/smoke-image.mjs image <映像名稱>` 需要 Docker 和先建好的映像，`pnpm check` 不含；CI 的 image job 會建置並跑。
10. 測試和 smoke 一律用暫時的 `SPECDESK_HOME`，不要碰真實資料（AGENTS.md）。`tests/support/specdesk-home-guard.ts` 會擋。

### 5.2 局部的快速檢查

- `pnpm test:changed --changed=origin/main`：只跑和變更相關的測試。預設只看還沒 commit 的變更（commit 之後就選不到測試，所以要帶 `--changed`）；不跑需要 `.output` 的伺服器測試和瀏覽器測試。
- `pnpm test:shard 1/5`：重現 CI 的某一片，一定要帶 `<i>/<n>`。
- 單一檔案：`pnpm exec vitest run tests/<檔名>`（需要 `.output` 的伺服器測試要先 `pnpm build`）。
- RFC：`node docs/rfc/tools/check.mjs`。

### 5.3 耗時

- CI（main 的一次完整執行，2026-12-11）：牆鐘約 5 分鐘。各 job：build 約 40 秒、lint & typecheck 約 1.5 分鐘、test 五片各約 3 分鐘、postgres 兩片各約 3.5 分鐘、smoke 約 1.5 分鐘、image 約 2.5 分鐘、bedrock 各約 1.5 分鐘。
- 本機跑完整的 `pnpm check` 是單機循序執行，最近沒有量測；W-02 之前在 CI 上單一 job 約 12 分鐘，本機視機器而定，預期 15 分鐘以上。
- bedrock 的 mutation 測試：一個 target 要跑很久，只在需要時跑。量過的只有 expression：W-03b2 時 5,413 個 mutant、4 核的機器 66 分鐘；W-03b3 之後 8,229 個 mutant，同一台機器整個 target 估計兩個小時以上。跑不完時用同一份設定加 `--mutate` 分段跑（例如 `pnpm --filter bedrock exec stryker run stryker.expression.config.json --mutate "<檔案，逗號分隔>"`，W-03b3 分三段：57、35、30 分鐘），把各段的 JSON 報告的 `files` 合併後用 `packages/scripts/mutation-score.mjs` 算分數；分段時單段的結束碼不算數（單段可能低於門檻），看合併後的分數。跑的時候不要同時跑其他吃 CPU 的工作，timeout 會算進分母。
- 測試檔不要在載入時就編譯定義或跑分析（模組或 `describe` 層的 `const x = define(...)`）：Stryker 會把載入時執行到的程式的 mutant 全部當成 static，每個都要跑全部測試。W-03b3 遇過一次（4,544 個 static mutant、估計五個多小時），改成每個測試自己編譯後才跑得完。

### 5.4 已知不穩定的測試

issue #108 的逾時和計時斷言已經處理（原因和規則寫在 `tests/support/timeouts.ts`）：

- 原因是機器速度的落差，不是測試卡住：同一個 commit 的同一個 CI job，在不同的 runner 上量到 106 秒到 268 秒，單一測試最多慢到平常的 4 倍；平常跑 1.3 到 2 秒、留在 5 秒預設 timeout 的測試遇到慢的 runner 就逾時。本機同時跑 Playwright 的測試組時也一樣。
- 平常要跑 1 秒以上的測試都有明確的 timeout（整組重的放在 `describe`，單一個重的放在那個測試上）；`tests/instance-guard-lease.test.ts` 的釋放時間斷言把心跳拉長到 400 毫秒，留出資料庫慢的餘裕；`tests/event-paths.test.ts` 的重放預算多看步數，不只看時間；`tests/workbench-project-settings-browser.test.ts` 的點擊目標測試改成等動畫結束。
- 新的測試在 CI 上超過 1 秒時照同樣的規則給 timeout。之後又出現逾時，先看那個 job 的總耗時是不是比平常長很多，再決定是測試的問題還是 runner 的問題。

另外處理過的：

- `tests/platform-projects-acceptance.test.ts` 的 S6（push 停在遠端的 pre-receive、之後被拒絕）在 CI 的 postgres job 失敗過一次（2026-12-13，遠端的 head 動了）。原因是 `tests/support/remote-hooks.ts` 放行時直接寫檔，hook 可能在檔案剛建立、內容還沒寫進去時讀到空的，把 `reject` 當成放行；改成先寫到旁邊再改名。這個時間差單獨重現得出來，但要寫入的那一方剛好慢下來才會遇到（把輪詢改成不睡，1,500 次裡 8 次；讓寫入的行程在建立檔案之後卡住 60 毫秒，每次都遇到），CI 上那一次是不是它造成的是推論。
- `tests/lifecycle-elements-properties.test.ts` 的隨機模型比對（`key` 命名和 ID 命名的結果相同，D337）在 CI 失敗過一次（2026-12-14，PR #158 的 `test (3/5)`）。原因是測試多比了兩處和名稱排序有關的結果：同一種 lint 診斷超過 50 筆時列出哪 50 筆，以及預算邊界上哪一份預算先用完的訊息。#159 改成不比這兩處，並把兩個反例存成固定的例子（`tests/fixtures/lifecycle-counterexamples/`）；判讀見 §3。

還沒處理的：

- CI 的 image job：Compose smoke 在 runner 上綁 443 port 偶爾失敗（`address already in use`），`gate` 跟著失敗；重跑失敗的 job 會過（2026-12-12 出現過一次；2026-12-14 在 PR #166 的一個 commit 又出現一次，下一個 commit 的 CI 正常；還沒記進 #108）。原因只知道到「runner 上 443 已經被佔用」（`failed to bind host port 0.0.0.0:443/tcp`），是誰佔的還沒有查；Compose smoke 用的是 `deploy/compose.yaml` 預設的 443。

CI 上遇到這種失敗時，確認和 PR 無關再重跑那個 job，並在回報裡註明。

### 5.5 受執行環境影響的測試

2026-12-13 在雲端環境（Ubuntu 24.04，git 2.43.0，以 root 執行）跑 main 的 `pnpm check` 時量到，和程式無關：

- **沒有 OpenSSH client**：`tests/g0-git.test.ts` 有 3 個、`tests/platform-projects-g0.test.ts` 有 1 個測試直接呼叫 `ssh`、`ssh-keygen`，沒裝就失敗（`ENOENT`）；裝 `openssh-client` 之後通過。
- **以 root 執行**：靠 `chmod` 擋住寫入的測試會失敗，因為 root 不受檔案權限限制：`tests/assets.test.ts` 1 個（D215 的權限失敗）、`tests/platform-projects-review-archive.test.ts` 2 個（D297 的清理失敗）。改用一般使用者執行同樣的檔案就通過。
- **git 2.43.0**：`tests/platform-projects-g0.test.ts` 的「repository is gone after the clone (D202)」和「only if the settings are still the ones the fetch started with (F4)」失敗。這兩個測試把本機的遠端 repo 改名後 fetch，預期分類是 `not_found`；git 2.43.0 的 `git-upload-pack --strict` 遇到不存在的路徑時印的是 `detected dubious ownership`，所以分類成 `local`。CI 的 runner 是 git 2.56.1，這兩個測試會過。本機路徑的遠端只有測試會用（`allowLocalRemotes`）。
- **本機的 PostgreSQL 用 trust、沒有密碼**（2026-12-16，P1-31 時的雲端環境）：`tests/platform-database.test.ts` 的「keeps a wrong password out of an authentication error」（錯的密碼也連得上）和 `tests/platform-accounts-http.test.ts` 在 postgres 的「shows the effective platform settings … without any secret value」（沒有密碼的 URL 原樣顯示，測試把整個 URL 當成秘密）失敗。CI 的 PostgreSQL 有密碼，這兩個會過；本機要跑就給資料庫設密碼。
- **下載不到 Chromium 的環境**：`tests/*-browser.test.ts`（11 個檔案）跑不了，只能靠 CI。其餘的測試可以用 `pnpm exec vitest run --exclude 'tests/*-browser.test.ts'` 跑。

## 6. CI 和 merge

- **workflow**：`.github/workflows/ci.yml`，PR 的每次 push 和 main 的 push 都會跑。`scope` job 依變更的路徑決定要跑哪些 job（只改 `docs/**` 和根目錄 `*.md` 時略過重的 job；其他路徑全跑），最後的 `gate` job 彙整所有 job 的結果（略過算通過、失敗算失敗），是唯一要看的狀態。
- **branch protection**：main 目前沒有設定 branch protection 或 ruleset（2026-12-12 用 GitHub API 查過）。merge 的閘門靠流程：`gate`（以及它彙整的 scope、lint & typecheck、build、test 1–5、postgres 1–2、smoke、image、packages、packages-tooling）全綠。
- **merge 方式**：merge commit（`gh pr merge <n> --merge --delete-branch`），不 squash、不 rebase。repo 設定沒有自動刪除分支，所以要帶 `--delete-branch`。
- **mutation workflow**：`.github/workflows/mutation-packages.yml`，只能手動觸發（`workflow_dispatch`，target 是 all、lifecycle、decision、expression）。改到 `packages/bedrock` 某個模組的核心邏輯時跑那個 target；門檻是不算 timeout ≥ 90%。本機用 `pnpm packages:mutation:<target>`。
- **commit message**：台灣繁體中文，前面加英文的 conventional prefix（AGENTS.md）。
