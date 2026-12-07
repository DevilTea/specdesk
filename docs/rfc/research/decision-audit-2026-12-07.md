# 決定審查：遷就既有實作的決定（2026-12-07）

[← 索引](../README.md)

- 狀態：〔草案〕。全部是提案，owner 確認、記進 [decisions.md](../decisions.md) 之後才算數。owner 2026-12-07 已逐題決定，結果見 D320–D335；本文仍是研究紀錄。這份文件不修改 RFC 正文和 decisions.md。
- 起因：owner 在 2026-12-07 指出設計建議「傾向妥協既有實作，而不是優先思考最佳做法」，要求回頭檢查過去的決定。
- 前提：specdesk 沒有任何部署有真實資料（owner，2026-12-03）；specdesk 自己的規格還沒開始在 specdesk 上撰寫（第 1 階段暫停中，D162、[plan/phase-1](../../plan/phase-1.md)）。所以現在改 Workspace 格式不需要轉換任何資料，成本只有程式、測試和文件。
- 範圍：decisions.md 的 D1–D319 全部讀過，加上 RFC 各章對應的理由，特別是標〔已接受〕〔實作〕〔推得〕，以及寫「沿用」「spec-tool」「uiux」「追認」「照實作」「既有」的段落。讀相關程式時順便看到的程式層妥協另外列一節；沒有全面審查程式碼。
- 不重做：W-03 重評涵蓋的 D235、D250 的 Gherkin tag 限制、D312–D318 在 W-03 範圍內的部分，標「見 W-03 重評」，只列它們之外的連帶問題。
- 判定標準：
  - 算妥協：理由主要是「既有工具或既有實作原本就是這樣」、當時某個 PR 或工作項目的範圍、相容實際上不存在的資料、外部套件當時的限制，或者〔推得〕的規則其實是實作選擇。
  - 不算妥協：刻意的範圍延後（backlog、〔時機已定〕）、有實質理由的取捨（安全、資料完整、使用者體驗）、owner 明確表達的偏好。這些列在最後的「看過、判定保留」。

## 摘要表

依嚴重度排序。高：影響資料格式、對外契約，或之後很難改；中：影響規則或介面，改起來還算局部；低：說法或流程。

| 編號 | 決定 | 問題 | 嚴重度 | 建議 |
| --- | --- | --- | --- | --- |
| A1 | D153（20 §2 的版面）、D165；連帶 D247、D252、D254、D255 | Rule、Clause 沿用 spec-tool 內嵌在 Feature、Contract 的檔案裡，衝突、軟刪除、重複 ID、pin 都要另外補規則 | 高 | 修訂：每個 Rule、Clause 一個檔案 |
| A2 | D250（11 §7.2–§7.6、20 §3）、D243 第 1 點、D262 的撰寫格式；連帶 D256、D274、D286、D287、D299 | Lifecycle 原樣存放 merifold Config，說明另放外殼、名稱當識別，帶出雙份結構和整套改名機制 | 高 | 修訂：specdesk 自己的格式，元素有內部 ID |
| A3 | D267、D270、D280（D312 第 3 點見 W-03 重評） | dogfood 期間的過渡寫法（定義寫成帶旗標的 Rule）成了名詞的永久位置 | 高 | 修訂，和 W-03 的設計一起定 |
| B1 | D243 第 2 點、D258、D259、D272、D273 | 文字引用用字串標記 `{{ref:}}`，帶出跳脫和近似標記的規則 | 中 | 修訂：statement 存成片段陣列 |
| B2 | D234；連帶 D240、D263 的「用公開 API」、26 §6.1 和 §8.2 的〔推得〕 | 能力歸屬的準則是替獨立發布的 merifold 定的，D310 之後前提不在 | 中 | 修訂：依內聚判斷，和 D307 一致 |
| B3 | D84 的「不需要 UI」 | 沿用 uiux `dogfood:check` 的單一介面假設，多個 Partition 時表達不了 | 中 | 需要更多設計（附方向） |
| B4 | D8、D41、D57 的 Widget ID、D158、24 §1「既有工具」 | UI 的 IR、撰寫操作和 Widget ID 的性質跟著 widget-core 和 uiux 的 Adapter Contract | 中 | 需要更多證據，第 2 階段開工前決定 |
| B5 | D277 | 「沒標示算探索性」的理由是相容不存在的既有模型 | 中 | 修訂：必要標示必填 |
| B6 | D260 的 Rule、Clause 合併時機；連帶 D165、D270 | 兩套節點階層來自 spec-tool，欄位不對稱已經在實作出現缺口 | 中 | 需要更多證據，建議提早用小型對照取得 |
| C1 | D113、第 1 階段結束條件 1 | 「spec-tool 的功能都有了」容易被讀成要和 spec-tool 行為一致 | 低 | 保留，改結束條件的說法 |

W-03 範圍內的連帶問題見「見 W-03 重評」一節；互相牽連的群組見「互相牽連的群組」。

## 高嚴重度

### A1 Rule、Clause 內嵌在 Feature、Contract 的檔案裡

1. **決定和章節**：[20](../cross-cutting/20-storage-identity.md) §2 的版面 `features/<id>.json # Rule 內嵌`、`contracts/<id>.json # Clause 內嵌`（D153 確認「方向」）；[11](../domains/11-semantic-spec.md) §2 的表格「Rule 內嵌在 Feature」（D165 沿用 spec-tool #65 Thread 4）。之後為了這個配置補上的決定：D247（Impact、影響確認、Review 錨點和交接的 pin 以節點為單位，pin 另外記節點的 digest）、D252（內嵌節點的軟刪除用刪除標記留在檔案裡）、D254（只改順序不算影響，但 Feature 檔案改了，照分類要核准）、D255（兩個檔案出現同一個內嵌 ID 時的寫入和修復規則），以及 [21](../cross-cutting/21-relations.md) §4、11 §2 推得的「merge 前要確認目標分支上的內嵌 ID 在結果裡仍然存在」。
2. **妥協在哪裡**：
   - spec-tool 把 Rule 寫在 Feature 的 frontmatter 裡，因為它的檔案是給人直接編輯的 Markdown（[spec-tool 調查](spec-tool.md)）。specdesk 的檔案是內部格式（D54），寫入只經過服務，這個理由不存在；RFC 也沒有寫過 specdesk 為什麼要內嵌。
   - 內嵌和 D176「以資源為單位判斷衝突」組合之後，兩個變更集改同一個 Feature 裡不同的 Rule，或各自加一條 Rule，就是衝突，要人指揮 Agent 重寫。Feature 是最常被多人同時改的單位。
   - 其他代價都是後來補的規則：D247 讓檔案的 revision 和節點的粒度不一致，pin 要同時記 revision 和 digest；D252 要在檔案裡保留刪除標記；D255 處理「兩個變更集各自把同一條 Rule 搬到不同的 Feature」，這個問題只有在 ID 不是檔名時才會發生。
   - 實作也跟著變複雜（見「已實作程式裡的妥協」）：Feature 的 update 是整份取代，省略沒刪除的內嵌節點要拒絕（`semantic.embedded_node_omitted`）；同一個 ID 有兩份時，操作要指定 `owner`（`semantic.ambiguous_node`）。
3. **最佳做法**：每個 Rule、Clause 一個檔案 `semantic/rules/<id>.json`，帶 `parent`（所屬 Feature 或 Contract 的內部 ID）和排序鍵 `rank`（只在同一個 parent 內比較的分數排序鍵，同值時依 ID）。
   - 單一事實來源：ID 就是檔名，「同一個 ID 出現在兩個檔案」在格式上不可能。D255 整條、21 §4 的內嵌 ID 存在檢查都不需要，後者併進既有的「資源檔不見」檢查。
   - 衝突粒度正確：改不同的 Rule 不衝突；新增、重排只改那一條 Rule 的檔案。排序如果改放在 parent 的清單裡，並行新增仍然會衝突，所以排序鍵放在子節點上。
   - 規則變少：D252 回到一般的 D58；D247 的節點粒度就是資源粒度，pin 一筆就好；D254 變成「只改 `rank` 不算影響」。
   - 搬移和 Rule、Clause 互轉只改一個檔案的 `parent`；寫入可以用單一 Rule 的 revision 做 CAS，不必送整份 Feature。
   - 代價：檔案數變多（每條 Rule 一個）；讀一個 Feature 要用衍生索引收集它的 Rule（索引已經有）；Git diff 分散在多個檔案（內部格式，D54 允許）。
4. **現在改的成本**：`src/` 約 29 個檔案提到內嵌節點，主要是 `src/platform/semantic/` 的 schema、nodes、collections、batch、reads、index-contributors、gherkin、lifecycle-rename、decision-table-check，`src/platform/derived-index/`、`src/platform/impact/`、`src/platform/reviews/`，以及 `src/server/projects/` 的 merge、branch-merges、impact、reviews、workspace-validation；測試約 30 個檔案。已 merge 的 P1-01、03、04、05、06、13、14、15、18、20、21、23 要改；還沒做的 P1-16（交接的 pin）直接照新配置做。RFC：11 §2、20 §2、21 §4–§5、[18](../domains/18-handoff.md) §2.1、[27](../cross-cutting/27-review.md) §3；決定 D247、D252、D254、D255 修訂或標成被取代；[P1-02 對照表](../../plan/p1-02-spec-tool-regression.md) 的 U2、U3、K4、G3、Y1–Y7 改寫。沒有資料要轉換。
5. **建議：修訂**。建議的新決定文字（編號在確認時配發）：
   > 修訂 D153 的 20 §2 檔案配置：Rule 和 Clause 不再內嵌在 Feature、Contract 的檔案裡，每個節點一個檔案 `semantic/rules/<id>.json`，帶 `parent`（所屬 Feature 或 Contract 的內部 ID）和只在同一個 parent 內比較的排序鍵 `rank`；節點的種類由 parent 的種類決定。搬移和 Rule、Clause 互轉只改 `parent` 和 `rank`，ID 不變。每個節點有自己的 revision，是衝突的單位（D176），刪除照 D58。D247 的節點粒度因此就是資源粒度，`pinned.resources` 每個節點一筆；D252、D255 不再需要；D254 改成「只改 `rank` 不讓引用方受影響」。Feature、Contract 的檔案只放自己的欄位，新增、刪除、搬移、重排 Rule 都不改到它們。
6. **嚴重度：高**（Workspace 格式、衝突行為、四條決定）。

### A2 Lifecycle 原樣存放 merifold Config

1. **決定和章節**：11 §7.2 的「`model` 照 merifold 的格式原樣存放」「文字只放外殼」「外殼和模型一致」「merifold 的格式改變就是 Workspace 的 schema 改變」（D250）；20 §3 把 Lifecycle 的 member、狀態、事件名稱列為「名稱就是契約」的識別（D250）；11 §7.2 的撰寫格式（D243 第 1 點，D262 把專用撰寫格式改列 backlog 當長期研究）；26 §9.1「Workspace 的格式不變」〔推得：D250、D310〕。連帶的決定：D256（member 路徑字串 `outer.inner=state`）、D274（兩份 Lifecycle 有同名事件時 guard 有歧義，寫入拒絕，「guard 的格式維持」）、D286（改名改寫所有引用方，包括已軟刪除的）、D287（改名紀錄存在資料庫）、D299（改名紀錄寫進備份的 trailer，「沒有這行的舊備份照樣讀得到」），以及 D234 要 merifold 加上 `renameConfig`。
2. **妥協在哪裡**：當時 merifold 是另一個 repo 獨立發布的套件，Config 格式由它決定，specdesk 只能原樣存放，外面再包一層說明。結果：
   - 同一個狀態或事件在檔案裡寫兩次（模型的 key 和外殼的 key），需要「外殼和模型一致」的寫入檢查，以及照 merifold 0.2.0 schema 寫死的欄位白名單（`MERIFOLD_CONFIG_KEYS`、`MERIFOLD_STATE_KEYS`）。
   - 名稱是 Config 的 key，所以所有引用只能存名稱字串：錨點、決策表條件、`eventPath`、`fold`。巢狀合成要另外發明路徑語法（D256）；兩份 Lifecycle 同名就有歧義，D274 選擇拒絕寫入，沒有改引用的格式。
   - 改名必須跨檔案改寫所有引用方（D286），還要記改名紀錄，才分得出改名和「刪掉再新增」（D287）；紀錄又要放進備份 trailer（D299），資料庫多一張 `change_set_lifecycle_renames`。D299 還為了「舊備份」保留相容，但沒有任何部署有舊備份。
   - 撰寫成本：試作量到新增一條路徑要手改約 15 處，等價的文字版約 4 行（11 §7.2）。D243 因為「多一層編譯器和兩份格式」先不做撰寫格式，D262 再延成長期研究。
   - bedrock 的 Config 欄位名稱和字串值因此變成 Workspace 格式（[bedrock 盤點](../../packages/bedrock-inventory.md)：「欄位名稱和字串值不能改」），D310 允許改 API，卻改不了這一部分。
   - D310 之後 bedrock 是 specdesk 專用、可以改 API 的 private 套件，「格式由外部套件決定」的前提已經不在。D108 已經把 Variant 從名稱改成內部 ID，是同一個問題的先例。
3. **最佳做法**：specdesk 擁有的 Lifecycle 格式。
   - 每個 member、狀態、事件、assertion 是一個元素：內部 ID、英文識別名稱 `key`（camelCase，範圍內不重複），以及 title、敘述、發動者、條件事件、過渡步驟、中斷、必要標示，全部寫在同一個元素上；轉換、合成、routes 用元素的 ID 引用。每個元素只寫一次。
   - 分析時編譯成 `bedrock/lifecycle` 的 definition（編譯器放在 bedrock，和 B2 一致）；行為和分析結果和原樣存放時相同，照守 D310 的限制。
   - digest 用行為的投影計算（結構和 ID，不含說明文字和 `key`），維持「只改說明不讓交接過期」。
   - 錨點、決策表條件、`eventPath`、`fold` 一律存元素 ID；合成重用同一個 def 時，用 member ID 組成的路徑（結構化的陣列，不是字串語法）。
   - MCP 的輸入和輸出照樣可以寫 `key`，寫入時在同一份 Lifecycle 裡換成 ID，Agent 不必處理 UUID。
   - 改名就是改 `key`：單一資源的寫入，引用方不動，不需要改名紀錄；行為差異以 ID 對齊，本來就分得出改名和刪除加新增。D274 的歧義也不存在。
   - 代價：要寫一個格式到 Config 的編譯器並測試；要給外部看原始模型時，另外輸出 Config；MCP 邊界多一步 `key` 和 ID 的轉換。
4. **現在改的成本**：`src/platform/semantic/` 裡依賴 Lifecycle 格式的 14 個檔案（lifecycle、lifecycle-check、lifecycle-lint、lifecycle-rename、anchors、decision-table-check、event-path、derived-paths、derived-scenarios、gherkin、coverage、index-contributors、collections、batch）和 `src/product/workspace-impact.ts`；改名紀錄的資料庫表、`src/platform/change-sets/store.ts`、`trailers.ts`；約 48 個測試檔提到 Lifecycle，不是全部要改。已 merge 的 P1-17 到 P1-23、P1-25 要改，其中 P1-23 的大部分（`lifecycle-rename.ts` 330 行、改名紀錄、備份 trailer）可以刪掉；還沒做的 P1-24、P1-33 直接照新格式做。RFC：11 §7.2–§7.6、§8 的條件寫法、20 §3、21 §5、18 §2.1、22 §4.1、26 §9.1、backlog §11 第一列；決定 D250 的相關部分、D243 第 1 點、D256、D262 的 backlog 部分、D274、D286、D287、D299 修訂或標成被取代。測試用的試作 fixture 要轉格式，凍結的研究證據不動。沒有資料要轉換。
5. **建議：修訂**。建議的新決定文字：
   > 修訂 D250 的 Lifecycle 格式（11 §7.2）和 D243 第 1 點：Lifecycle 存 specdesk 自己的格式，不原樣存放 `bedrock/lifecycle` 的 Config。member、狀態、事件、assertion 各有內部 ID 和英文識別名稱 `key`，說明、發動者、條件事件、過渡步驟、中斷和必要標示寫在同一個元素上；分析時編譯成 Config，分析結果和原樣存放時相同（D310）。digest 以行為投影計算，不含說明和 `key`。錨點、決策表條件、`eventPath`、`fold` 用元素的內部 ID 引用；MCP 的輸入和輸出可以寫 `key`，寫入時換成 ID。改名只改 `key`，引用方不動，不需要改名紀錄：修訂 D57 和 20 §3 的 Lifecycle 名稱部分，D286、D287、D299 不再需要，D274 的限制拿掉，D256 的路徑字串只留在顯示。Config 不再是 Workspace 格式，`bedrock/lifecycle` 可以照 D310 調整。衍生 Scenario 的識別 tag 和 W-03 對 D250 tag 的重評一起定。
6. **嚴重度：高**（Workspace 格式、跨資源引用的格式、備份 trailer、資料庫表）。

### A3 領域定義寫成帶旗標的 Rule

1. **決定和章節**：D267（dogfood 期間，領域定義寫成定義類的 Rule，集中在一個 Feature，加最小標示讓覆蓋排除；專用的定義資源 dogfood 之後決定）、D280（標示是 Rule 上的 `definition: true`，Clause 沒有；測試依據覆蓋和 UI 需求覆蓋都排除它）、D270（暫時維持資源模型；同一條決定也安排進行中的 P1-05、P1-09、P1-18 照常完成）。D312 第 3 點（名詞放在定義類 Rule 的結構化內文，「不新增資源類型（維持 D270）」，格式有版本號）見 W-03 重評。
2. **妥協在哪裡**：
   - D267、D270 明寫是 dogfood 期間的過渡；D270 的背景是架構審查當天還有進行中的工作項目。
   - [訂單付款 spike](../../research/2026-12-07-order-payment-spike/README.md) §3 的建議和 D312 第 3 點以「維持 D270」為理由，把名詞放進這個過渡結構，而且 D312 要求格式有版本號。過渡寫法因此成了永久格式的基礎。
   - 跡象：定義不是需求，所以要用旗標把它從兩種覆蓋排除（D280、[01](../01-lifecycle.md) §3）；Clause 沒有這個欄位，帶旗標的 Rule 不能轉成 Clause（11 §6〔推得〕，實作也先拒絕）；「名稱在同一個 Feature 內不重複」把名詞的命名空間綁在一個借來的容器上。
3. **最佳做法**：名詞（領域定義）是自己的節點種類，名稱待定（例如 Term）。內容是 key、title、說明和 D306 的型別定義（欄位、型別、單位、範圍、精度、列舉），一個檔案一個；可以選擇歸在某個 Feature 底下只為了分組。Rule 的 statement、決策表的 domain、公式、例子表用內部 ID 引用它（結構性引用，D95）。
   - 定義本來就不是需求，不進兩種覆蓋，不需要排除旗標；名詞的命名空間由名詞自己決定（例如整個 Workspace），不靠 Feature；引用名詞的資源照 D147 受影響，Impact 不必特別處理。
   - 代價：多一種資源、一組讀寫工具，21 §2 的結構性引用表多幾列。
4. **現在改的成本**：目前只有 P1-01 的 `definition` 欄位、P1-15 的覆蓋排除和 `batch.ts` 的一處拒絕，程式很小；W-03 還沒實作，現在改最便宜。W-03 照 D312 實作之後再改，要連名詞、公式、例子表的引用一起搬。RFC：11 §2、§6，01 §3，[19](../domains/19-test-cases.md) §4，[16](../domains/16-api-contract.md) §1。
5. **建議：修訂，和 W-03 的設計一起定**。兩份提案二選一，避免各自定案。建議的新決定文字：
   > 修訂 D267、D280 和 D270 的「暫時維持資源模型」這一點：領域定義（名詞）是獨立的語意節點種類，一個檔案一個，帶 key、title、說明和型別定義（D306），可以選擇歸在某個 Feature 底下分組。Rule 的 statement、決策表的 domain、公式和例子表用內部 ID 引用名詞（結構性引用，D95）。名詞不是需求，不進測試依據覆蓋和 UI 需求覆蓋；拿掉 Rule 的 `definition` 欄位。D312 第 3 點的「名詞放在定義類 Rule 的結構化內文」由 W-03 依這條重新設計。
6. **嚴重度：高**（W-03 實作後會成為帶版本號的 Workspace 格式）。

## 中嚴重度

### B1 文字引用用字串標記 `{{ref:}}`

1. **決定和章節**：D243 第 2 點（Rule、Clause 之間的文字引用用 `{{ref:<內部 ID>}}`，Impact「暫時」照 D147）、D258、D259、D272、D273；21 §2。
2. **妥協在哪裡**：起點是 dogfood 規格裡約 40 處 statement 直接寫另一條 Rule 的 UUID（21 §2 的背景）。為了在既有的字串欄位上做最小的修改，選了內嵌在字串裡的標記，之後就要補：跳脫的奇偶規則（D273 第 1 點）、大小寫、全形、零寬字元的近似標記拒絕（D273 第 2 點）、顯示文字的截短規則（D258）、哪些讀取要換成顯示文字（D272）。`text-refs.ts` 為此有一個涵蓋全形和零寬字元的正規表示式。這是工作項目範圍內的最小改法變成永久格式的例子。
3. **最佳做法**：statement 存成片段陣列 `[{ text } | { ref: <內部 ID> }]`。寫入工具直接接受片段；讀取回傳片段，加上顯示用的字串（引用換成目標 statement 的第一行，D258 的顯示規則不變）。儲存的格式沒有跳脫問題，近似標記不可能出現；為了防止原本的問題（Agent 把 UUID 直接寫進文字），加一條 lint：文字片段裡出現像內部 ID 的字串時提示改成引用。大綱和搜尋比對文字片段和引用目標的顯示文字。代價：MCP 的輸入從一個字串變成陣列；如果還想讓 Agent 寫標記，解析和跳脫只留在 MCP 的輸入邊界，不進儲存格式（建議不接受標記，讓輸入只有一種寫法）。
4. **現在改的成本**：`text-refs.ts`（226 行）大部分換掉；`schema.ts` 的 statement 型別、`batch.ts` 的暫時代號替換、`reads.ts`、`index-contributors.ts`；P1-05 的測試。RFC：21 §2；D258、D259、D272、D273 修訂。W-03 的名詞跨 Feature 引用（D312 第 3 點）要一起改用結構化引用。
5. **建議：修訂**。建議的新決定文字：
   > 修訂 D243 第 2 點、D258、D259、D272、D273：Rule、Clause 的 statement 存成片段陣列 `[{ text } | { ref: <內部 ID> }]`，不用字串裡的標記。寫入工具接受片段陣列；讀取回傳片段陣列和顯示用的字串，顯示規則照 D258。拿掉跳脫和近似標記的規則；文字片段裡出現像內部 ID 的字串時產生提示。
6. **嚴重度：中**（持久格式，但範圍只有 statement）。

### B2 D234 的能力歸屬準則

1. **決定和章節**：D234（只有需要 merifold 內部、依賴 Config 語法或修正既有契約的缺陷時才加進 merifold，其餘由整合層用公開 API 做，有第二個使用者或規模上的證據再搬進去）；26 §6.1「套件放在同一個 repo，不改變 D234 的能力歸屬」〔推得：D234、D304〕、26 §8.2「和 D234 的關係」〔推得：D234、D307〕；D263 的「用 merifold 的公開 API 做」；D240（第 1 階段的結束條件等 merifold 0.2.0）。
2. **妥協在哪裡**：D234 的準則是替一個獨立發布、有自己版本節奏的公開套件定的：加進套件要等發版（D240 甚至讓第 1 階段等 0.2.0），所以盡量留在 specdesk。D310 之後 bedrock 只有 specdesk 用、可以改 API，這兩個理由都不在了，26 章卻用〔推得〕延續 D234。結果是整合層用公開 API 重做一部分探索（`lifecycle-lint.ts` 515 行），預算和圖演算法有兩套（D311 也記成不合併）。D307 對格式已經採「能共用就共用」，D234 是唯一還用「第二個使用者」判斷的地方。
3. **最佳做法**：依內聚判斷，和 D307 一致：和 specdesk 概念無關的通用分析（折疊和細化檢查、比較時隱藏事件、和事件發動者有關的可達性、在可達快照上評估 guard、數量不固定的主體）放進 `bedrock/lifecycle`，共用套件內部的探索和預算；錨點、驗證依據、readiness、覆蓋和四種診斷的歸屬留在 specdesk。好處：一套預算和探索；這些分析受 bedrock 的 coverage 和 mutation 門檻保護；A2 的編譯器有自然的位置。代價：搬進去的程式要達到 bedrock 的測試門檻（每個模組 coverage ≥ 90%）。
4. **現在改的成本**：搬 `lifecycle-lint.ts` 的折疊、非決定性和發動者相關的檢查；P1-33（還沒做）直接做在 bedrock。不動資料格式。RFC：11 §7.4、26 §6.1、§8.2。
5. **建議：修訂**。建議的新決定文字：
   > 修訂 D234 的能力歸屬準則：bedrock 是 specdesk 專用的 private 套件（D310），不再用「第二個使用者」判斷。和 specdesk 概念無關的通用分析放進 `bedrock/lifecycle` 或 `bedrock/decision`，共用套件內部的探索和預算；錨點、驗證依據、readiness、覆蓋和診斷種類的歸屬留在 specdesk（D307）。26 §6.1、§8.2 延續 D234 的說法一起修訂。D240 的等待條件已經滿足，只留作歷史紀錄。
6. **嚴重度：中**（程式的歸屬和重複，不動格式）。

### B3 D84 的「不需要 UI」旗標

1. **決定和章節**：D84（G2 的需求覆蓋：範圍內每條 Rule 都有 View 實現，或標示「不需要 UI」；這是 Rule 上的欄位，由 Agent 設定）；01 §3、11 §2；P1-01 實作成 Rule 的 `uiNotNeeded`。
2. **妥協在哪裡**：01 §3 寫明「uiux 的 `dogfood:check` 已經有這項檢查」。uiux 是只有畫面的工具，「每條 Rule 都有畫面，例外打旗標」在那裡合理。specdesk 有 Partition（D51：前台、後台、後端）和 API 模組：
   - 布林值表達不了「後台要畫面、前台不用」。
   - 以 Partition 為範圍的交接（D156）要看哪個 Partition 的 View 才算實現，RFC 沒有寫。
   - 這是 UI 模組的概念，卻放在核心的 Rule 上，Clause 又沒有，實作因此自己決定「帶 `uiNotNeeded` 的 Rule 不能轉成 Clause」（`batch.ts`：「RFC 沒有規定，先拒絕」）。
3. **最佳做法（方向）**：改成正向的分配，這是需求工程把需求分配到子系統的一般做法。例如 Feature 宣告它分配到哪些 Partition，Rule 可以覆寫；UI 需求覆蓋只要求分配到有 Design System 的 Partition 的 Rule，在那個 Partition 有正式 View `realizes` 它。專案只有 `default` 一個 Partition 時，預設分配到 `default`，行為和現在相同。代價：多一個要寫的欄位；預設值要決定。
4. **現在改的成本**：P1-01 的欄位、`batch.ts` 一處、測試；UI 需求覆蓋在第 2 階段才實作。RFC：01 §3、11 §2、18 §2。
5. **建議：需要更多設計**。要的證據：用 2–3 個多 Partition 的例子（specdesk 自己就有 Workbench、HTTP API、CLI），確認分配放在 Feature、Rule 還是兩者，以及和 API 模組要不要對稱（例如分配到後端 Partition 的 Rule 要有 `governedBy`）。第 2 階段開工前決定。
6. **嚴重度：中**（核心節點上的欄位和 G2 的語意）。

### B4 UI 的 IR、撰寫操作和 Widget ID 跟著 widget-core

1. **決定和章節**：D8（草圖 widget 基於 widget-core）、[14](../domains/14-ui-spec.md) §1（View 是 widget-core 的 IR）、D57 和 20 §3（Widget ID 是「名稱就是契約」的識別，要原子改名）、D158（結構修改用 SourcePatch，理由是「和草圖的 `update_sketch` 一致」）、D41（export interface 以 uiux 的 Adapter Contract 修訂而來）、[24](../cross-cutting/24-mcp-skills.md) §1「既有工具：View、Flow、Review、證據，沿用並依 #491 精簡」。
2. **妥協在哪裡**：
   - [widget 調查](widget.md)已經列出 widget-core 的限制：沒有 canonical serializer；拿不到 event payload 和型別，要 sidecar 補；SourcePatch 的路徑用陣列索引，位置會變；Widget ID 是作者自訂的字串；0.x 每個 minor 都可能 break。
   - 選 SourcePatch 的理由只有和既有工具一致。對 Agent 來說，用陣列索引定位是容易出錯的寫法。
   - Widget ID 被列為「名稱就是契約」，但草圖的 Widget ID 由伺服器配發（[12](../domains/12-wireframes.md) §2），轉正保留 ID（D94），RFC 沒有任何產品端使用 Widget ID 的地方；它是名稱只因為 widget-core 這樣定義。D108 已經把 Variant 改成內部 ID。
   - View 的模型在 D104–D108 重新設計過，MCP 工具卻寫「沿用」。
3. **最佳做法（方向）**：specdesk 自己定義 View IR 的 JSON schema（節點的 `id`、`type`、`config`、`slots`）；Widget ID 是服務配發的內部 ID，要給產品的識別（例如測試掛鉤）另外放；結構修改用以 ID 定位的操作（在某個節點下插入、搬移、刪除、改 config），帶 `expectedRevision`，JSON Patch 只當內部實作；renderer 的介面寫在 manifest schema 裡，widget-core 是其中一種實作。好處：Agent 不必算索引；Widget ID 不需要原子改名；Workspace 格式不綁一個 0.x 的套件。
4. **現在改的成本**：第 2、3 階段還沒開始，現在只有文件成本：D57、20 §3、12、13、14、24 的文字。
5. **建議：需要更多證據**。要的證據：（1）widget-core 能不能比照 bedrock 由 specdesk 調整；（2）拿 3–5 個實際的 View 修改，比較 SourcePatch 和以 ID 定位的操作，看 Agent 出錯的情況；（3）Widget ID 要不要交給產品使用。併進 D116「manifest schema 在第 2 階段開工前決定」一起決定。
6. **嚴重度：中**（還沒實作；實作後會成為 Workspace 格式和 MCP 契約）。

### B5 assertion 沒標示算探索性

1. **決定和章節**：D277（必要標示放在 Lifecycle 外殼，明確標成 `necessary: true` 才算必要，沒標示算探索性，不擋交付）；11 §7.4。
2. **妥協在哪裡**：11 §7.4 的理由是「避免既有模型一升級就擋交付」。沒有任何既有的 Lifecycle 資料：沒有部署，dogfood 也還沒開始。預設值是隱含在格式裡的語意，有資料之後改預設，等於改變每個沒標示的 assertion 的意思，很難改。現在的預設讓「寫了 assertion 但它 FAIL」在交接裡只是資訊，作者沒表態也不會被提醒。
3. **最佳做法**：必要標示必填，沒有預設值：`necessary: true | false`，缺少時寫入拒絕（同一個資源就看得出來，11 §2）。另一個選項是預設必要（fail closed）；兩種預設都有隱含的意思，必填最清楚。
4. **現在改的成本**：外殼的 schema、P1-25 的交接、測試和 fixture。A2 採用時直接放進新的 assertion 元素。
5. **建議：修訂**。建議的新決定文字：
   > 修訂 D277：assertion 的必要標示必填（`necessary: true` 或 `false`），沒有預設值，缺少時寫入拒絕。
6. **嚴重度：中**（格式的預設語意，影響 G2）。

### B6 Rule 和 Clause 兩套階層

1. **決定和章節**：D260 的後半（Rule 和 Clause 要不要合併成一種節點，dogfood 之後、第 6 階段發佈之前依資料決定）；D165（沿用 spec-tool 的六種節點）；D270。
2. **妥協在哪裡**：六種節點和 Feature→Rule、Contract→Clause 兩套階層直接沿用 spec-tool。D260 發現 Contract 的使用時機有三處互相衝突，只統一了用法、延後合併。不對稱已經在實作出現：`definition`、`uiNotNeeded` 只在 Rule，`constrains` 只在 Clause，互轉要帶 `dropConstrains`，帶旗標的 Rule 能不能轉要實作自己決定。延後有理由（要資料），但 W-03、A1、A3 都會改到節點的格式；等 dogfood 的資料出來時，格式又多了一層。
3. **最佳做法**：先不預設答案，但讓格式不必再搬檔：A1 的單一 `semantic/rules/` 集合、種類由 parent 決定，之後合併或不合併都只是欄位層級的修改。證據可以提早取得：用 D268 的方法，拿一兩章 RFC 在兩種模型下各寫一次，數互轉和分類爭議的次數。
4. **現在改的成本**：只有研究成本；配合 A1 不另外花程式成本。
5. **建議：需要更多證據**。要的證據就是上面的小型對照；如果 owner 想照 D260 的時機等 dogfood，至少讓 A1 的配置不預設答案。
6. **嚴重度：中**（模型層級的決定，配合 A1 之後改起來局部）。

## 低嚴重度

### C1 spec-tool 回歸基準的說法

1. **決定和章節**：D113（spec-tool 的測試和 fixture 當語意模型的回歸基準）；[plan/phase-1](../../plan/phase-1.md) 結束條件 1「spec-tool 的功能都有了」。
2. **妥協在哪裡**：程度輕。[P1-02 對照表](../../plan/p1-02-spec-tool-regression.md) 已經用「改寫」處理 RFC 和 spec-tool 不同的地方。風險是「保留」的案例（U2 重排要列出全部、U3 搬到最後、K3 Clause 的覆寫、Y1–Y4 互轉）被當成必須維持的行為，A1、B6 修訂時被拿來當反對的理由。
3. **最佳做法**：結束條件寫成「spec-tool 的每個案例都有對應的處理（保留、改寫或不搬），RFC 和 spec-tool 衝突時以 RFC 為準」。
4. **現在改的成本**：只有文件。
5. **建議：保留 D113，改結束條件的說法**。
6. **嚴重度：低**。

## 見 W-03 重評（連帶問題）

這些落在 W-03 的範圍裡，這裡不重做，只列範圍之外的連帶問題，給 W-03 的設計參考。

- **D235、D262、11 §8 的決策表**：specdesk 自己實作了一套決策表格式和檢查器（`decision-table.ts`、`decision-table-check.ts`），`bedrock/decision` 又有另一套格式和 solver。兩套都是「各自已經實作」留下的分裂，見 W-03 重評。連帶：決策表條件引用 Lifecycle 時存 `{ lifecycleId, member }` 的名稱，A2 採用時改成元素 ID。
- **D250 的 Gherkin tag**：A2 採用之後，衍生 Scenario 的識別 `@spec:path:<事件序列>` 要決定用 `key` 還是 ID。建議用元素 ID 路徑的摘要，改名不會讓產品測試的追溯斷掉；手寫 Scenario 的 `@spec:id:` 已經是不透明的 UUID，做法一致。請 W-03 一起定。
- **D312 第 1 點和 11 §2 的 Gherkin 限制**：內部的 Scenario 模型仍是 spec-tool 的 Gherkin 子集（每一步一行文字，沒有步驟參數）。內部模型照需要設計（例如步驟參數綁到名詞或範例資料），Gherkin 匯出負責展開成合法的子集。
- **D312 第 3 點**：見 A3。另外「跨 Feature 用 `{{ref}}` 的方式引用」名詞，B1 採用時改成結構化引用。
- **D313、D317 和 D79**：OpenAPI 存成一份整體的 JSON 文件、用 JSON Patch 寫入（D79）；D317 又規定 component schema 由名詞產生、不手改。同一個檔案裡同時有手寫和產生的部分，等於兩份權威。建議產生的部分不存，匯出時才組合：存的只有「這個 schema 引用哪個名詞」和 API 自己的設定。

## 互相牽連的群組

改其中一個，要一起看同一組的其他決定。

| 群組 | 成員 | 說明 |
| --- | --- | --- |
| 語意節點的資源粒度 | A1、B6、A3；D153、D165、D176、D247、D252、D254、D255、D270、D281；C1 的對照表 | A1 決定檔案配置；B6、A3 決定節點種類。三者一起定，避免格式改兩次。D281 的「以 digest 判斷過期」本身保留，只是 pin 的形狀跟著 A1 變 |
| Lifecycle 的格式和引用 | A2、B2、B5；D234、D243、D250、D256、D262、D274、D286、D287、D299；W-03 的決策表條件和 `@spec:path:` | A2 改格式，B2 決定編譯器和分析放哪裡，B5 的必要標示放進新的 assertion 元素 |
| 文字和名詞的引用 | B1、A3；D243、D258、D259、D272、D273；W-03 的 D312 第 3 點 | 名詞的引用和 statement 的引用用同一種結構化寫法 |
| 覆蓋的排除和分配 | B3、A3；D84、D280、D156 | 兩種覆蓋都用旗標排除例外；A3 拿掉定義的旗標，B3 把 UI 的旗標改成分配 |
| UI 模型 | B4；D8、D41、D57、D94、D104–D108、D116、D158 | 第 2 階段開工前一起決定，和 manifest schema 同一個時機 |
| bedrock 的演進空間 | B2、A2；D310、D311 | A2 讓 Config 不再是 Workspace 格式之後，D310 的「可以改 API」才完整 |

## 已實作程式裡的妥協

只列讀相關程式時順便看到的，不是全面審查。

- **`src/server/authoring-http.ts`**：狀態對照表還有 uiux 留下的 `locked`（edit lease，423）和 `impact_acknowledgement_required`（409），註解引用 uiux 的 Clause 和 `acknowledgeImpact: true`。D174 已經決定不沿用 impact acknowledgement，`src/` 裡也沒有任何地方產生這兩種狀態，是死程式。建議刪掉。
- **`src/platform/semantic/batch.ts`**：帶 `uiNotNeeded` 的 Rule 不能轉成 Clause，註解寫「RFC 沒有規定，先拒絕」。`definition` 的部分 11 §6 已經〔推得〕，`uiNotNeeded` 的部分 RFC 到現在仍然沒寫。這是 B3、B6 的症狀。
- **`src/platform/semantic/nodes.ts`、`batch.ts`**：Feature 的 update 是整份取代，省略沒刪除的內嵌節點時拒絕；已刪除的內嵌節點排在最後；同一個 ID 有兩份時要指定 `owner`。都是 A1 的代價。
- **`src/platform/semantic/lifecycle.ts`**：`MERIFOLD_CONFIG_KEYS`、`MERIFOLD_STATE_KEYS` 照 merifold 0.2.0 的 schema 寫死，Workspace 的驗證跟著套件的 schema 版本走（A2）。
- **`src/platform/database/migrations.ts` 的 `change_set_lifecycle_renames`、`src/platform/change-sets/trailers.ts` 的 `Specdesk-Lifecycle-Rename`**：只因為名稱是識別才需要（A2）。
- **文件**：[15](../domains/15-i18n.md) §8 第 1 點仍寫儲存引擎有「跨程序鎖」，D134 已經改成服務內的應用層鎖。小問題，順手修正即可。

## 看過、判定保留的決定

這些決定的理由裡有「沿用」「既有」或「追認實作」的字眼，判斷後認為內容本身站得住，不列為問題。

| 決定 | 判定保留的理由 |
| --- | --- |
| D3、D4、D17 | 從 uiux 複製起步、沿用它的儲存引擎。每個資源一個 revision、交易日誌、atomic write 本身就是好的做法；問題出在資源的粒度（A1），和引擎無關 |
| D9、D269 | 「和 uiux 一樣」是 D9 原本的理由，但 D269 已經重新拆開必要條件和範圍選擇，是 owner 的產品範圍決定 |
| D29、D12、D5、D37、D43、D50 | 已經被後來的決定取代 |
| D41 的 tarball 格式 | 理由是產製者熟悉的工具和之後從 registry 安裝，有實質理由；export interface 的來源另外在 B4 |
| D59、D176 | JSON 加上以資源判斷衝突，在資源粒度正確時是對的；粒度問題在 A1 |
| D63、D68 | 草圖是 `stage: exploration` 的 View，就地轉正保住 Widget ID 和留言串，有實質理由 |
| D95 的 `motivates`、`demonstrates`、`constrains` | 沿用 spec-tool，但語意各自明確；Clause 的 `constrains` 完整取代 Contract 的範圍，是為了能縮小範圍，合理 |
| D107 | 切換 Variant 不重新載入 iframe（沿用 uiux），理由是效能 |
| D154 | 同一個 ID 替換 Asset（沿用 uiux），理由是換 logo 時所有引用一起更新 |
| D174 | 已經明確不沿用 uiux 的 impact acknowledgement；只有程式還留著殘餘（上一節） |
| D236、D246 | 追認實作，但內容是沒列出的介面一律關閉（fail closed）和「只動資料庫的操作照常開放」，本身是對的 |
| D240 | 等待條件已經滿足；在 B2 一起標成歷史紀錄即可 |
| D253、11 §2 的「一行」限制 | 支援 Gherkin 匯出的直接結果，限制本身合理；Scenario 模型的部分見 W-03 |
| D304、D305、D310 的「行為和語意不變」 | 保護 decision 的精確數值語意和 lifecycle 的分析結果，是正確性的不變量 |
| D311 | diagnostic code 不加 namespace 的理由是可讀性和不和 specdesk 的 code 混淆，不是相容 |
| D20–D28、D83、D85–D87、D117–D136、D166–D230、D237–D239、D244、D245、D288–D298、D302、D303 | 第 0 階段的平台、Git、核准機制，以及 Review、影響確認和收件匣的細節。理由是正確性、安全、資料完整或 owner 的流程偏好，沒有發現遷就既有實作的情況 |
| D103–D108、D138–D146、D147–D152、D159–D161、D170 | UI、分層和 Impact 的設計都是從需求和 dogfood 的分析重新推導，沒有遷就 uiux 的現況（D104 還用分類資料拿掉 uiux 的欄位） |
| D261、D263（「用公開 API」那一點見 B2）、D264–D266、D268、D276、D278、D279、D282–D285 | 架構審查後的規則，理由是權威分工和證據的誠實標示，不是既有實作 |
| D300、D301 | 中斷事件和 fold 鏈的語意本身合理；A2 採用時照原語意搬進新格式 |

## 不確定的判斷

- **A1**：owner 可能重視「一個 Feature 一個檔案，打開就看到全部 Rule」的完整性；如果是這樣，替代做法是保留內嵌、把同步的衝突判斷改成節點層級，但 D247、D255 的問題仍在。排序鍵放在子節點還是 parent 的清單是實作上的取捨，我推薦子節點，但沒有量測。
- **A2**：要改 `bedrock/lifecycle` 的 Config 本身，還是保留 Config、另外寫編譯器，兩種都可行，我傾向編譯器放在 bedrock、Config 留作內部表示。合成重用 def 時的引用路徑，需要看實際模型才知道會不會太繁瑣。
- **A3**：結論取決於 W-03 的設計；如果 W-03 已經提出新的名詞資源，A3 就只剩「拿掉 D280 的旗標」這一點。
- **B3**：分配是真正的設計選擇，放在 Feature、Rule 或兩者，我沒有足夠的多 Partition 例子判斷。
- **B4**：widget-core 是 owner 自己的套件，如果 owner 有意讓 specdesk 帶動 widget 生態，沿用它就是 owner 的偏好，不算妥協；但以 ID 定位的撰寫操作和 Widget ID 的性質不受這點影響。
- **B5**：預設探索性降低撰寫的摩擦，owner 可能是有意這樣選；我只確定「相容既有模型」這個理由不成立。
- **B2**：搬進 bedrock 會讓這些分析適用 bedrock 的 coverage 和 mutation 門檻，開發成本會增加多少沒有估算。
- 程式的觀察只涵蓋讀到的檔案，可能還有其他 uiux 殘留沒看到。
