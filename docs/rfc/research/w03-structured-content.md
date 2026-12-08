# W-03 結構化內文的設計提案

[← 索引](../README.md)

- 狀態：**〔草案〕，全部是提案**。owner 2026-12-07 已逐題決定，結果見 [D320–D335](../decisions.md)；2026-12-08 依 D343，決策表、公式和 Predicate 的儲存格式改成 SpecDesk 的格式，分析時再編譯成 bedrock 的輸入，本文 §2（例如 §2.4）「specdesk 存 bedrock 的 wire」的說法以 D343 為準；§6 列給 bedrock 的項目以 D344 的職責邊界為準，其中 expression 的「`nouns` 改成選填」不需要（D343 的編譯器組出完整的定義），決策表的格式不帶理由文字（D344），以 D343、D344 為準；同日 D345 把區間分析、線性算術的判定程序、有長度上限的展開、規格的 mutation 測試和例子列的來源標示併進 W-03 的範圍，本文沒有涵蓋，細節由 W-03 的設計定案；同日 D347 把公式的 property-based testing（從 expression 的定義產生輸入、自動推出性質、縮小反例、作者撰寫的關係型性質、反例轉成建議的例子列）併進 W-03，本文同樣沒有涵蓋；本文仍是研究紀錄。其中 Q20 的「詞彙表」沒有採用（名詞改成一個名詞一個檔案的獨立節點，D321），Q2 的原子改名不需要（引用存內部 ID，D324），D315 前置和 W-03 的拆分照 [plan/phase-1](../../plan/phase-1.md)。第二版，2026-12-07；第一版是 `b2efb4cc`。這份文件不是 RFC 正文，不改任何既有決定；11、16、18、19、21、24、26 章的正文照舊。owner 確認的部分記進 [decisions.md](../decisions.md)，再寫進各章並標成〔共識〕，之後才實作（[plan/phase-1](../../plan/phase-1.md)「W-03：結構化內文」）。
- 依據：D306、D307、D310–D318（方向、套件分工、spike 的結論和兩個延到 W-03 的細節），以及既有的 D57、D110、D147、D235、D241、D247、D250、D261–D265、D267、D270、D276–D282；spike 的報告和模型在 [docs/research/2026-12-07-order-payment-spike/](../../research/2026-12-07-order-payment-spike/README.md)。
- 本文用「名稱」統稱詞彙、公式、Predicate 和決策表的名字。JSON 欄位名稱是提案。檔案是內部格式（D54），對外的寫法以 MCP 工具的輸入為準。

## 第二版的原則和主要改動

owner 在 2026-12-07 看過第一版的 19 題後回饋：第一版有些建議在遷就既有實作；現在還在早期開發，要先做到最佳做法。第二版照下面的原則重新評估：

- **排序依據是終態的品質**：正確性、單一事實來源（D307「能共用就共用」、D313「名詞是資料形狀的唯一來源」）、清楚、可驗證、Agent 和人的撰寫成本、長期維護。
- **既有實作的重寫成本只是資訊**，不當決定的理由；owner 說過沒有任何既有部署有真實資料。重寫成本集中列在附錄 A。
- **既有決定擋住最佳做法時，明確提出修訂**，不繞過；清單在 §10。
- bedrock 是 private 套件，可以改 API（D310）；行為的改變寫清楚，附驗證計畫（§6）。

| 主題 | 第一版 | 第二版 | 為什麼改 |
| --- | --- | --- | --- |
| 名詞放在哪裡 | 定義類 Rule（`definition: true`）的 `expression.nouns`（照 D312） | 新的語意資源「詞彙表」（Glossary），名詞和文字的領域定義都是它的條目 | 名詞是型別定義，不是規範；拿掉 D280 的覆蓋排除；範例資料和 OpenAPI 直接引用名詞（§2.2，Q20） |
| 名稱空間 | 每個 Feature 一個，跨 Feature 用 `uses` 匯入 | 整個 Workspace 一個，到處寫裸名稱 | 一個名稱在產品裡只代表一件事；不用匯入；搬動 Rule 不影響引用（§2.1，Q1） |
| 決策表的模型 | 保留 SpecDesk 的格式，檢查時才轉成 decision 的 wire | `bedrock/decision` 是唯一的決策模型：新增決策表（規則 ID、hit policy、不可能的組合和理由），specdesk 存它的 wire | 決策的語意、求值、分析、行為比較只有一份（§2.4，Q3） |
| 區間的檢查 | 逐軸切段加上既有的笛卡兒積檢查器，超過上限才用 solver | bedrock 的決策表分析用方塊代數精確算出缺口、重疊、矛盾，結果是區域，完整列出 | 精確、完整，不受組合數上限限制，結果比逐一列出組合好讀（§2.4，Q4） |
| money 交給 decision | 組合層換成最小單位的整數 | bedrock 的純量型別統一放在 core，decision 原生支援 decimal、money | 只有一套型別系統，不在中間換算（§6，Q15） |
| 例子列的身分 | 作者給的 `key`，匯出時加 `@spec:example:<key>` | 列是內嵌節點，工具配發 UUIDv7，匯出成每一列自己的 `@spec:id:` | 身分穩定（D57），Review、交接的 pin、Impact 都能以列為單位（§2.5，Q8） |
| 邊界 | 作者手寫 `boundary`，門檻移動時提示 | 工具從公式和決策表的結構找出全部邊界，算出每一列落在哪裡，回報邊界的覆蓋 | 不用手寫，門檻改了也自動看到沒有例子的新邊界（§3.5，Q9） |
| Impact | 只算直接引用，依賴閉包當附加資訊 | 值的語意改變沿依賴遞移；只改說明文字照 D147 只算直接引用 | 依賴公式的值確實跟著變（§4.2，Q14） |
| 範例資料的 schema | 留到第 4 階段 | W-03 就讓範例資料以名詞當型別，例子列可以引用範例資料 | 名詞是唯一的資料形狀來源，沒有理由等 API 模組（§2.7，Q13） |
| 格式版本 | 每個結構化物件帶 `format` | bedrock 的格式各有版本號，Workspace 只存 `schemaVersion`，兩者的對應寫在 specdesk 的 schema 政策 | 單一來源，作者不用每次寫版本（§2.8，Q11） |
| 交接、Workbench、skill | 寫進還沒做的 P1-16、P1-25、P1-26、P1-29 的驗收 | 一起設計，並把這幾項拉進 W-03 實作 | 證據層級只有在交接和畫面上才有用，分開設計容易重做（§4.3–§4.5，Q12） |
| 「例子表都成立」的範圍 | `demonstrates` 錨點所在 Rule 的例子表，篩掉不在錨定處的列 | 整個 Workspace 裡落在錨定處的列，加上 `demonstrates` 那條 Rule、沒有 Lifecycle 位置的列 | invariant 是全稱的主張，作者不能只挑會通過的例子（§2.6，Q6） |
| Clause 能不能定義公式 | 不能（Contract 不是名稱空間） | 可以，Rule 和 Clause 一樣 | 全域名稱空間之後沒有這個限制的理由（Q19） |
| 豁免牽涉多個節點的矛盾 | Decision 另外記矛盾的指紋（含值） | Decision 綁定牽涉的每個節點的 digest，加上矛盾的識別 | 綁定的就是兩份權威本身，值不需要另外記（§3.6，Q10） |

沒有改的：名稱是契約、用原子改名（Q2）；例子違反 invariant 算已知矛盾（Q7）；`bedrock/expression` 轉正時加進 mutation 的 target（Q16）；抽樣放進 validate（Q17）；提供試算工具（Q18）。

## 0. 摘要

- **名稱**：詞彙（名詞）、公式、Predicate、決策表共用一個 Workspace 範圍的名稱空間，名稱是英文識別名稱，也是契約，只能用原子改名修改。
- **詞彙表**：新的語意資源，條目是內嵌節點，有型別的是名詞，沒有型別的是文字的領域定義（取代 D267、D280 的定義類 Rule）。
- **公式和 Predicate**：Rule 和 Clause 上的 `expression`，形狀就是 `bedrock/expression` 的定義，引用寫裸名稱。
- **決策表**：Rule 和 Clause 上的 `decisionTable`，存 `bedrock/decision` 新增的決策表 wire；條件可以引用名稱或 Lifecycle 的 member；三種 hit policy 是 bedrock 的原生語意；檢查用方塊代數，精確而且完整。
- **例子表**：Scenario 的 `examples`，列是內嵌節點；輸入和預期都用名稱當欄；每一列可以帶 Lifecycle 的事件序列和預期的狀態；匯出時每一列一個 Scenario。
- **invariant 錨點**可以連到 Predicate；依據的範圍是落在錨定處的全部例子。
- **一致性檢查**照 D265、D276、D312、D314 歸類；證據帶種類和層級；邊界覆蓋由工具算出來。
- **交接、Workbench、skill** 一起設計，建議和 W-03 一起實作。
- **D315** 是第一個 PR；新的決策表程式也要維持 mutation ≥ 90%。
- 這份設計要修訂 D147、D235、D250、D267、D270、D278、D280、D305、D312、D317、D318 的部分內容，見 §10。

## 1. 範圍和非目標

**範圍**：

1. 名詞（D306、D312、D313）：放在詞彙表（Q20）。
2. 公式和 Predicate（D306、D307、D312）。
3. 例子表（D312、D318）。
4. 決策表的數值區間和名稱引用（D312），以及三種 hit policy 的檢查（D318 延到這裡）。決策表改由 `bedrock/decision` 承載（Q3）。
5. invariant 錨點連到 Predicate，以及「例子表都成立」的範圍（D312、D318）。
6. 一致性檢查、證據層級、邊界覆蓋、抽樣（D306、D312、D314）。
7. 範例資料以名詞當型別（D313、D317，Q13）。
8. 格式版本（D312）。
9. 交接、語意規格的 Workbench、skill 裡結構化內文的部分（Q12）。
10. D315 的前置。

**非目標**：

- D313 延後的實體、關係和 aggregate 邊界（`ref`、`forall`，[backlog](../backlog.md) §11）。
- backlog §11 這一輪不處理的四項：時間和次數、可量測的非功能需求、測試執行結果接回規格、Operation Contract。
- 由名詞產生 OpenAPI 的 component schema：規則在這裡設計（§2.7），實作跟著第 4 階段的 API 模組，因為 OpenAPI 資源還不存在。
- data-aware 的 model checking（D263）。
- Lifecycle 的格式和分析（D305、D307）。
- 跨 Rule 的決策組合（一張決策表呼叫另一張，Q21）。

## 2. 資料格式

### 2.1 名稱和名稱空間

- **一個 Workspace 一個名稱空間**：詞彙表的條目、公式、Predicate、決策表的名稱都在裡面，不能重複。名稱是英文識別名稱（小寫開頭的 camelCase，和 Lifecycle 的名稱相同，11 §7.2）。
  - 理由：同一個產品的規格裡，一個名稱只代表一件事，讀公式的人不用先查它從哪裡匯入（ubiquitous language 的做法）；Agent 不用寫匯入；Rule 在 Feature 之間搬動、條目在詞彙表之間搬動，引用都不受影響。
  - 代價：大的 Workspace 要有命名的紀律，不同子領域的同名概念要取不同的名字（例如 `orderTotal`、`invoiceTotal`）。會推翻這個做法的證據：dogfood 時常常出現正當的同名異義，這時改成以詞彙表為單位的名稱空間（Q1 的 (c)）。
- **重複的檢查**照 D255 的模式：寫入時拒絕這次新加進來、而且和變更集裡現有的有效名稱相同的名稱；兩個變更集同時加了同一個名稱時，merge 前的 validate 回報 error、擋 merge。已軟刪除的定義不佔名稱；復原時名稱和現有的衝突就拒絕復原。
- **引用**：運算式寫 `{ "noun": "coupon" }`、`{ "formula": "total" }`、`{ "predicate": "amountMatchesTotal" }`（`bedrock/expression` 的形狀）；決策表的條件和輸出寫 `{ "type": "external", "ref": "total" }`；例子表的欄、invariant 錨點的 `predicate` 直接寫名稱。
  - 名稱不存在牽涉其他資源（定義可能在同一個變更集的下一批才寫），照 D110 不擋寫入，validate 回報 error、擋 merge；定義已軟刪除只警告。名稱存在但種類不對（例如把公式當名詞引用）是結構性引用的種類不對，error（21 §4）。
- **名稱是契約**（Q2）：名稱被運算式、決策表、例子表、Gherkin 的佔位、由名詞產生的 JSON Schema 使用，所以列進 20 §3「名稱就是契約」，只能用原子改名修改，同一個交易改寫所有引用（§5）。
- **查詢**：全域名稱空間需要查名稱的工具（§5 的 `list_names`）：名稱、種類、型別、定義所在的節點、被誰引用。

### 2.2 詞彙表（Glossary）

新的語意資源，放在 `semantic/glossaries/<id>.json`，有內部 ID（D57），可以軟刪除（D58），分類是 `semantic`（比照 D243 對 Lifecycle 的處理）。

```json
{
  "title": "訂單和付款",
  "summary": "結帳和付款用到的詞彙。",
  "terms": [
    {
      "id": "<工具配發的 UUIDv7>",
      "name": "items",
      "definition": "訂單明細：單價和數量的清單，最多 100 筆。",
      "type": { "type": "list", "item": { "unitPrice": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" }, "quantity": { "type": "integer", "min": "1" } }, "maxItems": 100 }
    },
    {
      "id": "<工具配發的 UUIDv7>",
      "name": "orderConfirmed",
      "definition": "訂單確認：顧客按下結帳、通過所有檢查之後的狀態。"
    }
  ]
}
```

- **條目是內嵌節點**，和 Rule 在 Feature 裡相同：ID 由工具配發、軟刪除帶刪除標記留在檔案裡、可以在詞彙表之間搬動而 ID 不變。Impact、Review 的錨點和交接的 pin 都以條目為單位（D247 的原則）。
- `name` 必填；`definition` 必填，是給人看的定義，可以用中文；`type` 選填，有寫就是名詞（照 `bedrock/expression` 的型別：boolean、integer、decimal、money、enum、record 的 list，帶範圍、精度、幣別），沒寫就是文字的領域定義（D267 原本要的東西）。
- **取代定義類 Rule**：D267 的領域定義、D312 的名詞都寫成詞彙表的條目；Rule 不再需要 `definition: true`（D280）。詞彙表不是規範，本來就不參與測試依據覆蓋和 UI 需求覆蓋，所以不需要排除的標示。
  - 理由：名詞是型別定義，Rule 是要有驗證依據的規範；把定義塞進 Rule 才需要 D280 的排除。範例資料（核心資源，不屬於任何 Feature）和之後的 OpenAPI 要引用名詞，經過 Feature 和 Rule 去找並不自然。
  - 代價：多一種資源類型，修訂 D270「dogfood 期間維持資源模型」的這一部分（§10）。
- statement 裡的 `{{ref:<條目 ID>}}` 可以引用詞彙表的條目，讀取時顯示名稱和定義的第一行（擴充 21 §2 的文字引用，目標種類加上條目）。
- 一個 Workspace 可以有多個詞彙表，用來分組、減少同一個檔案的 Git 衝突；名稱照樣在整個 Workspace 唯一。
- 名詞是資料形狀的唯一來源（D313）：讀取工具輸出由名詞產生的 JSON Schema（§2.7）。

### 2.3 公式和 Predicate

Rule 和 Clause 上的選填欄位 `expression`，形狀是 `bedrock/expression` 的定義去掉 `nouns`：

```json
{
  "id": "<工具配發>",
  "statement": "折扣後金額達 1000 元免運，否則運費 80 元。",
  "expression": {
    "formulas": {
      "shipping": {
        "type": { "type": "money", "currency": "TWD", "scale": 0 },
        "expression": { "op": "if", "condition": { "op": "gte", "args": [{ "formula": "discounted" }, { "literal": { "type": "money", "currency": "TWD", "value": "1000" } }] }, "then": { "literal": { "type": "money", "currency": "TWD", "value": "0" } }, "else": { "literal": { "type": "money", "currency": "TWD", "value": "80" } } },
        "description": "運費"
      }
    }
  }
}
```

- Rule 和 Clause 都可以有 `formulas`、`predicates`（Q19，修訂 D312「放在一般 Rule」的字面）。結構化內容是權威，statement 是摘要（D261）。
- **一條 Rule 或 Clause 可以同時有的內容**：`expression`、`decisionTable`、`anchors`、`guards`，任意組合。Rule 不再有 `definition` 欄位（Q20）。
- **組合**：名稱在整個 Workspace 唯一，所以組合就是把用到的詞彙、公式、Predicate 合成一份 `bedrock/expression` 的定義，不用改名或對應；型別、幣別、scale、循環的錯誤由 `defineExpression` 找出來。
- **寫入時的檢查**：片段的形狀（`bedrock/expression` 要補只檢查形狀的入口，§6）；同一個節點裡的名稱重複；閉包都在同一個資源裡時的型別錯誤。閉包用到別的資源時，型別錯誤是 validate 的 error、擋 merge（D318 的原則）。
- 粒度：Impact 以節點為單位，一條 Rule 放一條業務規則的公式，寫進撰寫方法（skill）。

### 2.4 決策表：`bedrock/decision` 的決策表

**做法**（Q3）：`bedrock/decision` 是唯一的決策模型。它新增「決策表」的 wire 格式和語意，specdesk 的 Rule、Clause 把它存在 `decisionTable` 欄位；11 §8 的 SpecDesk 格式和 P1-20 的檢查器由它取代。

```json
"decisionTable": {
  "name": "paymentDecision",
  "inputs": {
    "amountMatches": { "type": "external", "ref": "amountMatchesTotal" },
    "method": { "type": "external", "ref": "paymentMethod" },
    "total": { "type": "external", "ref": "total" }
  },
  "outputs": {
    "allowed": { "type": "boolean" },
    "reason": { "type": "external", "ref": "paymentRejectReason" }
  },
  "hitPolicy": "first",
  "rules": [
    { "id": "mismatch", "when": { "amountMatches": false }, "then": { "allowed": false, "reason": "amountMismatch" } },
    { "id": "codLimit", "when": { "method": "cashOnDelivery", "total": { "gt": "20000" } }, "then": { "allowed": false, "reason": "cashOnDeliveryLimit" } },
    { "id": "accept", "then": { "allowed": true, "reason": "none" } }
  ],
  "infeasible": []
}
```

- **欄位**：
  - `name`：決策表在名稱空間裡的名稱（Q22）。例子表用它引用決策的結果（§2.5）。
  - `inputs`、`outputs`：每一欄的型別。可以直接寫型別（`boolean`、`integer`、`decimal`、`money`、`enum`），或寫 `{ "type": "external", "ref": <JSON> }`，由呼叫端在檢查時提供型別。specdesk 的 `ref` 是名稱（詞彙、公式、Predicate；Predicate 的型別是 boolean），或 Lifecycle 的 member：`{ "lifecycleId": "<ID>", "member": "<member 路徑>" }`（單一 FSM 省略 `member`），型別是那個 member 目前的全部狀態（enum）。
  - `hitPolicy`：`unique`、`first`、`deny-overrides`；deny-overrides 另外寫 `deny: { output, values }`（D235 的三種，語意不變）。
  - `rules[]`：`id`（作者給的穩定識別，在表內不重複）、`when`（每一欄一個比對；省略的欄代表任何值）、`then`（每個輸出一個值）。
  - `infeasible[]`：`id`、`when`、`why`（宣告不可能的組合和理由）。
- **儲存格的值**：型別由欄決定，所以不用 decision 既有的 `{type, value}` 標記：boolean 寫 JSON 的 boolean，enum 寫字串，數值寫十進位字串。比對寫單一值、值的陣列（聯集），數值欄另外可以寫區間 `{ "gt" | "gte": <下界>, "lt" | "lte": <上界> }` 或區間的陣列。
- **數值在格點上判斷**：integer 的格點是 1，decimal、money 是 10 的負 scale 次方。scale 0 的 money，`{ "lt": "1000" }` 和 `{ "gte": "1000" }` 之間沒有缺口，`{ "lte": "999" }` 和 `{ "gte": "1000" }` 之間也沒有；scale 2 時後一種有缺口（999.01 到 999.99）。欄的值域是型別宣告的 `min`、`max`，沒寫的一邊延伸到無限大。
- **guard 留在 specdesk**：guard 把輸出連到 Lifecycle 的條件事件，是組合層的概念（D307），所以寫在 Rule 上的 `guards: [{ event, output, values }]`，和 `anchors` 同一層；值的寫法和儲存格相同。D274 的規則照舊。
- **語意**（bedrock 的規格，內容是 11 §8〔推得：D235〕的意思）：令 F 是全部輸入的值域扣掉不可能的組合，R_i 是規則 i 的比對範圍。
  - 缺口：F 裡沒有任何規則比對到的點。
  - unique：兩條規則都比對到的點是重疊；輸出不同是矛盾（已知矛盾，D265），相同只列成資訊（D276）。
  - first：規則 i 決定的範圍是 R_i ∩ F 扣掉前面所有規則的範圍。R_i ∩ F 是空的就是到不了；R_i ∩ F 不空、決定的範圍卻是空的，就是不會生效。
  - deny-overrides：點上有 deny 規則比對到時，由那些 deny 規則決定，否則由全部比對到的規則決定；決定的那組規則輸出不同是矛盾。非 deny 規則的範圍全部被 deny 規則蓋住時是不會生效。
  - guard：決定的輸出在 `values` 裡的範圍是「會發生」，不在的範圍是「不會發生」，兩個範圍都要不空；缺口和矛盾的點兩邊都不算。
- **檢查的做法**（Q4）：每條規則和每個不可能的組合，在輸入空間裡都是和座標軸對齊的方塊（每一欄一個值集合或區間）。bedrock 用方塊代數（交集、差集、合併相鄰的方塊）精確算出上面每一項的範圍：
  - 結果是區域，例如「total 20001 以上、method = cashOnDelivery、amountMatches 任何值」，完整列出，不只一個例子，也不需要列舉組合。
  - 在格點上精確，前提是「欄各自獨立取值」：引用公式或 Predicate 的欄之間的關聯（例如總額和金額是否相符），檢查器不推論，可能多報缺口，不會漏報（比照 D282）。作者用 `infeasible[]` 寫出不可能的組合和理由。
  - 有預算（方塊數和運算量）；超過時回報「檢查沒有完成」（D312），已經得到的結果照樣列出、標明不完整。
  - solver 不用在決策表上；它繼續負責 decision 既有的圖（branch、call）的可達性和 assertion，也在測試裡當獨立的交叉驗證（§6）。
- **草稿**：有缺口、有矛盾的表照樣合法地存著，只產生診斷（D241）。bedrock 提供草稿用的分析和比對（`analyzeDecisionTable`、`matchDecisionTable`），回傳的是比對結果和狀態（決定、缺口、矛盾），不是可以執行的決策；既有的 `defineDecision` 照舊只給完整的定義執行用的 handle。
- **行為比較**：`compareDecisionTables` 算出兩個版本之間輸出改變、新增或失去覆蓋的區域，附在 Impact 和影響確認串上（比照 D243 對 Lifecycle 的行為差異：只是附加資訊，不縮小範圍）。
- **一張表一個 Rule**（Q21）：Rule 的 `decisionTable` 是一張表，不是 decision 的圖；跨 Rule 的組合之後有需要再開。
- **Lifecycle**：條件引用 Lifecycle 的 member 時，值域由 specdesk 從 Lifecycle 提供；P1-33 的跨模型檢查把不可達的組合當成額外排除的區域交給同一個分析（D263、D282）。

### 2.5 例子表：Scenario 的 `examples`

例子表是 Scenario 的結構化形式（D318）。Scenario 照樣有 `title`、`steps`、`demonstrates`，可以有 `eventPath`。

```json
"examples": {
  "inputs": ["items", "coupon", "paymentAmount", "paymentMethod"],
  "expects": ["shipping", "total", "paymentDecision"],
  "rows": [
    {
      "id": "<工具配發的 UUIDv7>",
      "label": "t1",
      "note": "免運門檻下：折扣後 999",
      "values": { "items": [{ "unitPrice": "999", "quantity": "1" }], "coupon": "0", "paymentAmount": "1079", "paymentMethod": "card" },
      "expect": { "shipping": "80", "total": "1079", "paymentDecision": { "allowed": true, "reason": "none" } },
      "lifecycle": { "events": ["submit", "paymentAccepted"], "state": "paid" }
    }
  ]
}
```

- **欄就是名稱**：`inputs` 列出名詞，`expects` 列出公式、Predicate 或決策表的名稱。不另外宣告欄名，名稱是唯一的來源。
- **列是內嵌節點**（Q8）：`id` 由工具配發（D57），更新 Scenario 時照 ID 保留，和 Feature 裡的 Rule 相同；`label` 是給人看的短標籤（在 Scenario 內不重複），`note` 一行說明。
- **`values`**：每個輸入都要有，寫法照 `bedrock/expression` 的輸入（數值是十進位字串，money 的幣別由型別決定）。值也可以引用範例資料：`{ "fixture": "<範例資料 ID>" }`，那份範例資料的型別要是這個名詞（§2.7）。
- **`expect`**：可以只寫一部分。公式寫值，Predicate 寫 boolean，決策表寫輸出的 record（可以只寫部分輸出）。
- **`lifecycle`**（選填）：`{ lifecycleId?, events?, state? }`。`lifecycleId`、`events` 沒寫時取 Scenario 的 `eventPath`；`events` 可以是空陣列，代表停在初始狀態；`state` 是重放之後預期的狀態（合成寫 `<member 路徑>=<state>`）。
  - 決策和條件事件一致：序列裡的條件事件，如果有 condition Rule 的 `guards` 決定，這一列的決策結果要產生那個事件，否則是 `example.mismatch`。
  - 例子的值是一個時間點的資料，在整條序列上視為不變。
- **和 Gherkin 步驟的關係**：步驟文字可以用 `<名稱>` 當佔位（決策的輸出寫 `<paymentDecision.allowed>`），匯出時換成這一列的值。佔位只能用輸入，或每一列都有寫的預期；步驟順序照舊（11 §2）。
- **匯出 Gherkin**（D312）：每一列展開成一個 Scenario，不用表格和 Outline。title 是 `<Scenario 的 title>（<label>：<note>）`；tag 是 `@spec:id:<列的 ID>`（每個匯出的 Scenario 有自己的 ID）、`@spec:examples:<Scenario ID>`（同一張例子表）、`@spec:demonstrates:<目標>`。這要修訂 D250 和 11 §2 的「只有兩種 tag」（§10）。
- **寫入時拒絕**（11 §2〔推得：D250、D318〕）：`inputs` 或 `expects` 重複、列缺少輸入、`values` 或 `expect` 有沒列在 `inputs`、`expects` 的名稱、`rows` 是空的、`label` 重複、佔位寫錯、超過上限（§3.7）。
- **validate 的 error**（D318、D110）：輸入超出名詞的範圍（D314、D318）、值的型別或 scale 不對、名稱不存在或種類不對（例如把名詞列在 `expects`）、引用的範例資料不存在或型別不對、Lifecycle 或 member 不存在。

### 2.6 invariant 錨點連到 Predicate

- **寫法**：invariant 錨點加選填的 `predicate`，值是 Predicate 的名稱：

  ```json
  { "lifecycleId": "<Lifecycle ID>", "state": "awaitingPayment", "kind": "invariant", "predicate": "couponWithinSubtotal" }
  ```

  只有 `kind: "invariant"` 能寫（寫入時拒絕其他種類）；名稱不存在或不是 Predicate 是 validate 的 error。一筆錨點最多連一個 Predicate（D312）。
- **算驗證依據的條件**：D312 把 D279 的第二個條件換成「Predicate 在例子表上都成立，而且沒有已知矛盾」；另外兩個條件照舊（錨定處出現在衍生路徑上、沒有未豁免的必要 assertion FAIL）。
- **「例子表都成立」的範圍**（Q6）：
  1. 整個 Workspace 裡，沒有軟刪除的例子列中，在這份 Lifecycle 上有位置、而且落在錨定處的列：`state` 錨點看重放經過的狀態（包括初始和最後的狀態），沒有事件序列時看預期的狀態；`event` 錨點看序列裡有沒有那個事件。
  2. 加上 `demonstrates` 這條錨點所在 Rule（或 Clause）的 Scenario 裡、在這份 Lifecycle 上沒有位置的列（`demonstrates` 是作者的宣告）。
  3. 列要綁了 Predicate 依賴的全部名詞才算得出值；算不出值照 D312 是未完成。
  4. 範圍至少要有一列；每一列的 Predicate 都是 true；這些列、Predicate 依賴的公式、錨點所在的 Rule 都沒有未豁免的已知矛盾。
  - 理由：invariant 是全稱的主張，任何落在那個狀態的例子都在檢驗它；只看 `demonstrates` 時作者可以只挑會通過的例子。範圍由衍生索引算得出來，別人新增的例子違反 invariant 時也會被看到。
- **列落在錨定處、Predicate 卻不成立**：已知矛盾（`example.invariant_violated`，Q7）。例子和 invariant 兩份權威衝突，和 D276 的「`eventPath` 走不通」同一類；D312 的「合規 Predicate 不成立是未完成」指的是 spike 的 t8 那種沒有連到任何錨點或決策的 Predicate。要修訂 D312 的這一句（§10）。
- 顯示照 D265 寫實際的層級：「Predicate 在 N 列例子上成立（例子一致）」，有抽樣時另外寫「抽樣通過」。和 Lifecycle assertion 的直接連結仍照 D261 延到 dogfood 之後。

### 2.7 範例資料的型別（D313、D317）

- 範例資料（D91）加上選填的 `noun`：這份資料的型別是哪個名詞（通常是 list 或 record 的名詞）。值不符合型別是 validate 的 error、擋 merge。名詞在另一個資源，照 11 §2 和 D318 的原則不在寫入時檢查，所以要修訂 19 §4（D317）的「寫入時驗證」。
- 例子列的值可以引用範例資料（§2.5），同一份資料不用在例子表和範例資料寫兩次。
- 名詞產生 JSON Schema 的規則（`bedrock/expression` 提供，§6）：list 變成 array of object；數值變成十進位字串加 pattern；幣別、scale、範圍放在 `x-bedrock-*`；enum 變成 `enum`。第 4 階段的 OpenAPI component schema 用同一個產生器（D317：由名詞產生、不手改）。

### 2.8 格式版本（D312）

- `bedrock/expression` 和 `bedrock/decision` 的 wire 格式各有版本號，由套件匯出、寫在各自的 wire format 文件裡。
- Workspace 只存一個 `schemaVersion`。specdesk 的 schema 政策寫明每個 `schemaVersion` 使用哪一版的 bedrock 格式；格式改變就是 `schemaVersion` 改變（D312，比照 D250 對 Lifecycle Config 的處理），照 D62 用單向的升級程式在一個變更集裡改寫全部內容。
- 物件本身不帶版本：寫入一律是目前的格式，舊的形狀在格式檢查時就會被拒絕。這樣版本只有一個來源，作者也不用每次寫版本號。

### 2.9 完整例子：訂單付款

用批次寫入（24 §1）的輸入表示，同一批用 `tmp:` 代號互相引用。模型取自 spike（[examples.json](../../research/2026-12-07-order-payment-spike/model/examples.json) 等），加上 owner 對 t8 的決定（結帳時就擋下）。為了讓決策表的 `total` 有下界，這裡替 `total` 宣告了 `min: "0"`（spike 沒有）。

```json
{
  "operations": [
    {
      "op": "create", "kind": "glossary", "alias": "tmp:glossary",
      "data": {
        "title": "訂單和付款",
        "summary": "結帳和付款用到的詞彙。",
        "terms": [
          { "name": "items", "definition": "訂單明細：單價和數量的清單，最多 100 筆。", "type": { "type": "list", "item": { "unitPrice": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" }, "quantity": { "type": "integer", "min": "1" } }, "maxItems": 100 } },
          { "name": "coupon", "definition": "折價券金額。", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } },
          { "name": "paymentAmount", "definition": "顧客付款的金額。", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } },
          { "name": "paymentMethod", "definition": "付款方式：信用卡或貨到付款。", "type": { "type": "enum", "values": ["card", "cashOnDelivery"] } },
          { "name": "paymentRejectReason", "definition": "付款被拒絕的原因；none 表示沒有被拒絕。", "type": { "type": "enum", "values": ["amountMismatch", "cashOnDeliveryLimit", "none"] } }
        ]
      }
    },
    {
      "op": "create", "kind": "lifecycle", "alias": "tmp:payment",
      "data": {
        "subject": { "title": "訂單付款", "summary": "訂單從結帳到付款完成。" },
        "model": {
          "kind": "fsm", "id": "orderPayment", "initial": "draft",
          "states": {
            "draft": { "on": { "submit": "awaitingPayment" } },
            "awaitingPayment": { "on": { "paymentAccepted": "paid", "paymentRejected": "awaitingPayment" } },
            "paid": { "type": "final" }
          }
        },
        "events": {
          "submit": { "title": "顧客結帳", "initiator": "user" },
          "paymentAccepted": { "title": "付款被接受", "initiator": "service", "condition": true },
          "paymentRejected": { "title": "付款被拒絕", "initiator": "service", "condition": true }
        },
        "states": {
          "draft": { "narrative": "訂單還在購物車" },
          "awaitingPayment": { "narrative": "訂單等待付款" },
          "paid": { "narrative": "訂單已付款" }
        }
      }
    },
    {
      "op": "create", "kind": "feature", "alias": "tmp:order",
      "data": {
        "title": "結帳和付款",
        "summary": "總額只定義一次，付款檢查引用同一個總額。",
        "rules": [
          {
            "alias": "tmp:subtotal",
            "statement": "小計是明細單價乘數量的加總。",
            "expression": { "formulas": {
              "subtotal": { "type": { "type": "money", "currency": "TWD", "scale": 0 }, "expression": { "op": "sum", "list": "items", "of": { "op": "mul", "args": [{ "field": "unitPrice" }, { "field": "quantity" }] } } }
            } }
          },
          {
            "alias": "tmp:discounted",
            "statement": "折扣後金額是小計減折價券，最少是 0。",
            "expression": { "formulas": {
              "discounted": { "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" }, "expression": { "op": "max", "args": [{ "literal": { "type": "money", "currency": "TWD", "value": "0" } }, { "op": "sub", "args": [{ "formula": "subtotal" }, { "noun": "coupon" }] }] } }
            } }
          },
          {
            "alias": "tmp:shipping",
            "statement": "折扣後金額達 1000 元免運，否則運費 80 元。",
            "expression": { "formulas": {
              "shipping": { "type": { "type": "money", "currency": "TWD", "scale": 0 }, "expression": { "op": "if", "condition": { "op": "gte", "args": [{ "formula": "discounted" }, { "literal": { "type": "money", "currency": "TWD", "value": "1000" } }] }, "then": { "literal": { "type": "money", "currency": "TWD", "value": "0" } }, "else": { "literal": { "type": "money", "currency": "TWD", "value": "80" } } } }
            } }
          },
          {
            "alias": "tmp:total",
            "statement": "總額是折扣後金額加運費。",
            "expression": { "formulas": {
              "total": { "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" }, "expression": { "op": "add", "args": [{ "formula": "discounted" }, { "formula": "shipping" }] } }
            } }
          },
          {
            "alias": "tmp:amountMatches",
            "statement": "付款金額要等於總額。",
            "expression": { "predicates": {
              "amountMatchesTotal": { "predicate": { "op": "eq", "args": [{ "noun": "paymentAmount" }, { "formula": "total" }] } }
            } }
          },
          {
            "alias": "tmp:couponLimit",
            "statement": "結帳時折價券不能超過小計；超過時不能進到付款。",
            "expression": { "predicates": {
              "couponWithinSubtotal": { "predicate": { "op": "lte", "args": [{ "noun": "coupon" }, { "formula": "subtotal" }] } }
            } },
            "anchors": [
              { "lifecycleId": "tmp:payment", "event": "submit", "kind": "data" },
              { "lifecycleId": "tmp:payment", "state": "awaitingPayment", "kind": "invariant", "predicate": "couponWithinSubtotal" }
            ]
          },
          {
            "alias": "tmp:paymentDecision",
            "statement": "付款金額不符時拒絕；貨到付款且總額超過 20000 元時拒絕；其他接受。",
            "anchors": [
              { "lifecycleId": "tmp:payment", "event": "paymentAccepted", "kind": "condition" },
              { "lifecycleId": "tmp:payment", "event": "paymentRejected", "kind": "condition" }
            ],
            "decisionTable": {
              "name": "paymentDecision",
              "inputs": {
                "amountMatches": { "type": "external", "ref": "amountMatchesTotal" },
                "method": { "type": "external", "ref": "paymentMethod" },
                "total": { "type": "external", "ref": "total" }
              },
              "outputs": {
                "allowed": { "type": "boolean" },
                "reason": { "type": "external", "ref": "paymentRejectReason" }
              },
              "hitPolicy": "first",
              "rules": [
                { "id": "mismatch", "when": { "amountMatches": false }, "then": { "allowed": false, "reason": "amountMismatch" } },
                { "id": "codLimit", "when": { "method": "cashOnDelivery", "total": { "gt": "20000" } }, "then": { "allowed": false, "reason": "cashOnDeliveryLimit" } },
                { "id": "accept", "then": { "allowed": true, "reason": "none" } }
              ]
            },
            "guards": [
              { "event": "paymentAccepted", "output": "allowed", "values": [true] },
              { "event": "paymentRejected", "output": "allowed", "values": [false] }
            ]
          }
        ]
      }
    },
    {
      "op": "create", "kind": "scenario", "alias": "tmp:paymentExamples",
      "data": {
        "title": "運費門檻和付款結果",
        "steps": [
          { "keyword": "given", "text": "購物車明細是 <items>，折價券 <coupon> 元" },
          { "keyword": "when", "text": "顧客用 <paymentMethod> 付款 <paymentAmount> 元" },
          { "keyword": "then", "text": "運費是 <shipping> 元，總額是 <total> 元" },
          { "keyword": "then", "text": "付款結果是 <paymentDecision.allowed>" }
        ],
        "demonstrates": ["tmp:shipping", "tmp:total", "tmp:paymentDecision", "tmp:couponLimit"],
        "eventPath": { "lifecycleId": "tmp:payment", "events": ["submit", "paymentAccepted"] },
        "examples": {
          "inputs": ["items", "coupon", "paymentAmount", "paymentMethod"],
          "expects": ["shipping", "total", "paymentDecision"],
          "rows": [
            { "label": "t1", "note": "免運門檻下：折扣後 999",
              "values": { "items": [{ "unitPrice": "999", "quantity": "1" }], "coupon": "0", "paymentAmount": "1079", "paymentMethod": "card" },
              "expect": { "shipping": "80", "total": "1079", "paymentDecision": { "allowed": true, "reason": "none" } },
              "lifecycle": { "state": "paid" } },
            { "label": "t2", "note": "免運門檻：折扣後剛好 1000",
              "values": { "items": [{ "unitPrice": "500", "quantity": "2" }], "coupon": "0", "paymentAmount": "1000", "paymentMethod": "card" },
              "expect": { "shipping": "0", "total": "1000", "paymentDecision": { "allowed": true, "reason": "none" } },
              "lifecycle": { "state": "paid" } },
            { "label": "t3", "note": "免運門檻上：折扣後 1001",
              "values": { "items": [{ "unitPrice": "1001", "quantity": "1" }], "coupon": "0", "paymentAmount": "1001", "paymentMethod": "card" },
              "expect": { "shipping": "0", "total": "1001", "paymentDecision": { "allowed": true, "reason": "none" } },
              "lifecycle": { "state": "paid" } },
            { "label": "t9", "note": "付款金額不符",
              "values": { "items": [{ "unitPrice": "500", "quantity": "2" }], "coupon": "0", "paymentAmount": "900", "paymentMethod": "card" },
              "expect": { "shipping": "0", "total": "1000", "paymentDecision": { "allowed": false, "reason": "amountMismatch" } },
              "lifecycle": { "events": ["submit", "paymentRejected"], "state": "awaitingPayment" } },
            { "label": "t10", "note": "貨到付款上限：總額剛好 20000",
              "values": { "items": [{ "unitPrice": "20000", "quantity": "1" }], "coupon": "0", "paymentAmount": "20000", "paymentMethod": "cashOnDelivery" },
              "expect": { "shipping": "0", "total": "20000", "paymentDecision": { "allowed": true, "reason": "none" } },
              "lifecycle": { "state": "paid" } },
            { "label": "t11", "note": "貨到付款上限：總額 20001",
              "values": { "items": [{ "unitPrice": "20001", "quantity": "1" }], "coupon": "0", "paymentAmount": "20001", "paymentMethod": "cashOnDelivery" },
              "expect": { "shipping": "0", "total": "20001", "paymentDecision": { "allowed": false, "reason": "cashOnDeliveryLimit" } },
              "lifecycle": { "events": ["submit", "paymentRejected"], "state": "awaitingPayment" } },
            { "label": "h1", "note": "折扣後剛好 1000 也收運費（故意的矛盾）",
              "values": { "items": [{ "unitPrice": "500", "quantity": "2" }], "coupon": "0", "paymentAmount": "1080", "paymentMethod": "card" },
              "expect": { "shipping": "80", "total": "1080", "paymentDecision": { "allowed": true, "reason": "none" } },
              "lifecycle": { "state": "paid" } }
          ]
        }
      }
    },
    {
      "op": "create", "kind": "scenario", "alias": "tmp:couponExamples",
      "data": {
        "title": "折價券超過小計時不能結帳",
        "steps": [
          { "keyword": "given", "text": "購物車明細是 <items>，折價券 <coupon> 元" },
          { "keyword": "when", "text": "顧客結帳" },
          { "keyword": "then", "text": "結帳被擋下，訂單留在購物車" }
        ],
        "demonstrates": ["tmp:couponLimit"],
        "examples": {
          "inputs": ["items", "coupon"],
          "expects": ["couponWithinSubtotal"],
          "rows": [
            { "label": "t8", "note": "折價券 300 元、小計 100 元",
              "values": { "items": [{ "unitPrice": "100", "quantity": "1" }], "coupon": "300" },
              "expect": { "couponWithinSubtotal": false },
              "lifecycle": { "lifecycleId": "tmp:payment", "events": [], "state": "draft" } }
          ]
        }
      }
    }
  ]
}
```

其餘 spike 的列（t4–t7、t12、h2）照同樣的寫法。這份輸入預期得到的結果：

| 檢查 | 結果 |
| --- | --- |
| 結構 | 詞彙、公式、Predicate、決策表的名稱都在整個 Workspace 唯一，引用都解析得到；組合之後 `defineExpression` 通過 |
| 決策表 | 方塊代數的結果：沒有缺口（`accept` 接住其他情況）；`mismatch`、`codLimit`、`accept` 都有決定的範圍，沒有到不了或不會生效的規則；`paymentAccepted` 在 `accept` 的範圍發生，`paymentRejected` 在 `mismatch`、`codLimit` 的範圍發生。算通過檢查器（11 §6 的「決策表」依據），層級是「證明」 |
| t1–t3、t9–t11 | 一致 |
| h1 | `example.mismatch`（已知矛盾）：`shipping` 預期 80、算出 0；`total` 預期 1080、算出 1000；因此 `amountMatchesTotal` 是 false，決策是 `mismatch`，`allowed`、`reason` 和預期不同；決策產生 `paymentRejected`，列的序列卻是 `paymentAccepted`。`state` 照列的序列重放是 `paid`，和預期相同 |
| 邊界覆蓋 | 免運門檻（`discounted ≥ 1000`）的切換點是 999 和 1000：t1 在 999、t2 在 1000，涵蓋；貨到付款上限（`total > 20000`）的切換點是 20000 和 20001：t10、t11 涵蓋。名詞的下界（例如 `coupon` 的 0）也是邊界，沒有例子的列成資訊 |
| 免運門檻改成 1500 | t2、t3、t9 的 `shipping`、`total` 變成已知矛盾，t2、t3 的付款結果和序列也跟著不一致；h1 變成一致（spike 觀察到的情況）；邊界覆蓋顯示新的切換點 1499、1500 沒有例子 |
| invariant 錨點（`couponWithinSubtotal`） | 範圍是落在 `awaitingPayment` 的列：`tmp:paymentExamples` 的七列都經過，Predicate 都成立；t8 的序列是空的，停在 `draft`，不在範圍內。h1 有未豁免的已知矛盾，所以不算依據，修好 h1 或豁免之後層級是「例子一致（7 列）」 |
| t8 是不是真的「擋下」 | 照 owner 的寫法是 data 錨點，模型沒有條件，工具驗不到「擋下」。要讓工具檢查得到，可以把結帳拆成兩個條件事件，由 condition Rule 的決策表引用 `couponWithinSubtotal`（D232）。這是撰寫上的選擇，不影響格式 |

## 3. 檢查和診斷

寫入時拒絕的診斷碼用 `semantic.*`（既有慣例）；validate 和檢查器用功能前綴：`name.*`（名稱和名稱空間）、`expression.*`（組合）、`formula.*`（求值）、`decision_table.*`（決策表；不用 `decision.*`，因為 Decision 在 specdesk 指 Review 的決定紀錄）、`example.*`（例子表）、`glossary.*`（詞彙表）。

### 3.1 寫入時拒絕（11 §2、D250：資源本身看得出來）

| 診斷碼 | 內容 |
| --- | --- |
| `semantic.name_invalid` | 名稱不是英文識別名稱 |
| `semantic.name_duplicate` | 這次新加進來的名稱和變更集裡現有的有效名稱相同（D255 的模式），或同一個資源裡重複 |
| `semantic.expression_invalid` | `expression` 的形狀錯誤；閉包都在同一個資源裡時的型別、幣別、scale、循環錯誤 |
| `semantic.glossary_*` | 詞彙表和條目的格式（缺 `definition`、`type` 的形狀不對） |
| `semantic.decision_table_*` | 決策表的形狀：規則 ID 重複、比對的欄不存在、區間寫錯（同一邊寫了 `gt` 和 `gte`、兩邊都沒寫、下界大於上界、空陣列）、直接寫型別的欄用了不在型別裡的值、deny-overrides 沒有 `deny`、`guards` 的輸出不存在 |
| `semantic.examples_*` | 例子表的形狀（§2.5 的清單） |
| `semantic.anchor_predicate_kind` | 非 invariant 的錨點寫了 `predicate` |

### 3.2 validate 的 error 和 warning（D110、D318：牽涉其他資源）

| 診斷碼 | 等級 | 內容 |
| --- | --- | --- |
| `name.missing` | error | 引用的名稱不存在 |
| `name.kind` | error | 名稱存在但種類不對 |
| `name.duplicate` | error | 兩個有效的定義同名（例如兩個變更集各自加了同一個名稱） |
| `name.deleted` | warning | 定義已軟刪除 |
| `expression.composition_invalid` | error | 跨資源組合之後的型別、幣別、scale 錯誤或循環 |
| `decision_table.domain_missing`、`decision_table.value_not_in_domain`、`decision_table.cell_type` | error | `external` 的名稱或 Lifecycle member 不存在；儲存格的值不在 enum 裡、端點不在格點上、數值欄寫了字串或非數值欄寫了區間 |
| `example.input_out_of_range` | error | 輸入超出名詞的範圍（D314、D318） |
| `example.input_invalid` | error | 輸入的型別或 scale 不對 |
| `example.fixture_missing`、`example.fixture_type` | error | 引用的範例資料不存在，或型別不是這個名詞 |
| `fixture.noun_mismatch` | error | 範例資料的值不符合它宣告的名詞（D317） |
| `anchor.predicate_missing`、`anchor.predicate_kind` | error | 錨點的 `predicate` 不存在，或不是 Predicate |

已軟刪除的來源持有的引用照 D257 降成 warning；merge 前的驗證只看 error（22 §3）。

### 3.3 readiness 的四種和資訊（D265、D276、D312、D314）

| 診斷碼 | 種類 | 內容 |
| --- | --- | --- |
| `example.mismatch` | 已知矛盾 | 預期和算出來的值不同；`layer` 標出公式、Predicate、決策表或 Lifecycle（包括決策產生的條件事件和列的序列不一致）（D312） |
| `formula.result_out_of_range` | 已知矛盾 | 輸入都在範圍內，公式的結果超出宣告的範圍；出現在例子的列或抽樣的反例（D314） |
| `example.invariant_violated` | 已知矛盾 | 列落在 invariant 錨定處，Predicate 不成立（Q7） |
| `event_path.blocked`（列的序列） | 已知矛盾 | 列的事件序列在模型上走不通（D276） |
| `decision_table.contradiction` | 已知矛盾 | unique 和 deny-overrides 下的矛盾（D265、D276） |
| `example.not_evaluable` | 未完成 | 公式或 Predicate 求不出值（缺輸入、除以 0），或需要事件序列卻沒有（D312） |
| `example.decision_gap` | 未完成 | 這一列的條件組合沒有規則處理（跨層缺口，D312） |
| `decision_table.gap`、`unreachable_rule`、`ineffective_rule` | 未完成 | D276 |
| `decision_table.check_incomplete`、`expression.limit`、`example.evaluation_incomplete`、`formula.sampling_incomplete` | 檢查沒有完成 | 預算用完（D312） |
| `decision_table.overlap`（輸出相同） | 資訊 | D276 |
| `example.boundary_uncovered` | 資訊 | 某個邊界的切換點兩邊沒有例子（§3.5，Q9） |

- 「solver 不支援的證明是檢查沒有完成」（D312）：W-03 沒有檢查要求證明公式的性質（invariant 用例子，D314 用例子和抽樣），所以不替每個公式產生診斷；公式的層級最高到「抽樣通過」，標示寫明「證明：不支援」。

### 3.4 證據層級（D306、D312）

- 每一項證據帶 `kind`（D264 的種類）、`level`（`structure`、`examples`、`sampled`、`proved`）、`claim`、`assumptions`（D265）。例：

  ```json
  [
    { "kind": "decision_table", "level": "proved", "claim": "每個可能的條件組合都有規則決定，first 下每條規則都有決定的範圍，兩個 guard 都會發生也都可能不發生（方塊代數，在格點上精確）", "assumptions": ["條件各自獨立取值，不推論公式之間的關聯；可能多報缺口，不會漏報"] },
    { "kind": "scenario", "level": "examples", "claim": "例子表 7 列的公式、決策和狀態都和規格一致；免運門檻和貨到付款上限的切換點都有例子" },
    { "kind": "invariant_anchor", "level": "examples", "claim": "Predicate couponWithinSubtotal 在經過 awaitingPayment 的 7 列例子上成立" }
  ]
  ```

- 「抽樣通過」只是顯示，不是驗證依據的種類（D312）。
- **檢查標示**（11 §6）新增一種來源：例子表的每一列在公式、決策表、Lifecycle 上求值都一致時，標在 `demonstrates` 的 Rule、Clause 的 Scenario 格，寫「例子表 N 列在公式、決策表和 Lifecycle 上求值一致」（D265）。

### 3.5 邊界覆蓋（Q9）

- 工具從結構找出邊界。一條 Rule 或 Clause 的邊界是：它自己的公式和 Predicate 裡的每個比較（`gt`、`gte`、`lt`、`lte`、`eq`）、它的決策表數值欄的每個區間端點，以及它直接引用的名詞和公式宣告的 `min`、`max`。
- 每個邊界有一對切換點：比較結果改變前後的兩個相鄰格點（例如 `discounted ≥ 1000` 在 scale 0 是 999 和 1000）。
- 工具算出每一列在每個邊界上的位置（比較的左右兩邊在這一列的值），不需要作者標示。一個邊界的兩個切換點都有例子，才算涵蓋。
- 每條 Rule 的證據主張寫出涵蓋幾個邊界；沒有涵蓋的邊界列成資訊（`example.boundary_uncovered`）。門檻改了之後，新的邊界自動出現在沒有涵蓋的清單裡。
- 需要 `bedrock/expression` 回傳比較節點兩邊的值（§6）。

### 3.6 豁免（D265、D278，Q10）

- 已知矛盾照 D278 用留言串和 Decision 豁免。
- 新的矛盾大多牽涉多個節點（例子在 Scenario 的列，公式在另一條 Rule，名詞在詞彙表）。建議 Decision 可以綁定多個節點：`binds: [{ node, digest }]`，加上矛盾的識別（診斷碼和位置，例如列 ID 和欄）；任何一個 digest 改變、或那個矛盾不再出現，豁免就失效。
- Decision 會歸檔進 Git，這是永久格式，要修訂 D278 的「綁定節點的 digest」和 27 §4 的歸檔格式（§10）。

### 3.7 預算（建議的數值，實作時量測後調整）

| 項目 | 建議 |
| --- | --- |
| 一次組合的定義 | `bedrock/expression` 的預設：節點 10,000、深度 64、字面值 1,000 位數 |
| 例子表 | 每個 Scenario 最多 200 列；每一列的求值 work 上限 100,000 |
| validate 的求值總量 | 一次 validate 共用 20,000,000 work（比照 decision 有限驗證的共用預算），用完的部分回報檢查沒有完成 |
| 抽樣 | 每個有宣告範圍的公式 200 筆，共用上面的總量 |
| 決策表的方塊代數 | 工作集最多 100,000 個方塊，運算量上限和 decision 有限驗證相同；超過時回報檢查沒有完成 |
| 決策表的大小 | 輸入、輸出各 64 欄，規則和不可能的組合各 1,000 筆（沿用 P1-20 的數值；組合數不再是上限，因為不列舉組合） |

## 4. 衍生索引、Impact、交接、追溯矩陣、Workbench

### 4.1 衍生索引（21 §2）

| 來源 → 目標 | 存放位置 |
| --- | --- |
| Rule、Clause 的運算式、決策表的 `external`、錨點的 `predicate`、例子表的 `inputs`、`expects` → 定義那個名稱的條目或 Rule、Clause | 來源節點；以名稱解析（名稱索引） |
| 決策表的 `external` → Lifecycle 的 member | Rule、Clause；照既有的兩層解析 |
| 例子列的 `lifecycle` → Lifecycle | Scenario 的列 |
| 例子列的值 → 範例資料 | Scenario 的列 |
| 範例資料的 `noun` → 名詞 | 範例資料 |
| statement 的 `{{ref:<條目 ID>}}` → 詞彙表的條目 | Rule、Clause |

- 名稱索引：每個名稱解析到一個定義（條目、或 Rule、Clause 裡的公式、Predicate、決策表）；重複的名稱是 `name.duplicate`。
- 依賴圖：組合之後由 `getExpressionDependencies` 算出公式和 Predicate 之間的依賴，加上決策表輸入的依賴。

### 4.2 Impact（D147、D247，Q14）

- **值的語意改變沿依賴遞移**：詞彙的型別、公式或 Predicate 的運算式和型別、決策表的規則改變時，依賴它的公式、Predicate、決策表、例子列，以及持有它們的節點，都算受影響。例：改了 `subtotal`，`discounted`、`shipping`、`total`、`amountMatchesTotal`、`couponWithinSubtotal`、`paymentDecision` 所在的 Rule，以及預期這些值的例子列，都受影響。
  - 理由：依賴的公式的值確實跟著變；依賴圖是精確的，不是猜測。只算直接引用時，`total` 的值變了，負責 `total` 的人卻收不到影響確認。
  - 這是 D147 的擴充，要記成新的決定（§10）。
- **只改說明文字**（條目的 `definition`、公式的 `description`、statement）照 D147 只讓直接引用的一方受影響；只改 `notes`、順序、`derivedFrom` 照舊不算（D254、D271）。
- 決策表的修改另外附上 `compareDecisionTables` 的行為差異（比照 D243：附加資訊，不縮小範圍）。
- 原子改名在同一個交易改寫引用方，所以引用方都是「這個變更集也改到它」（D149）。

### 4.3 交接（18 章；建議和 W-03 一起實作，Q12）

- **展開**：範圍內的 Rule、Clause、Scenario 經由 §4.1 的引用找到的名稱，加上依賴閉包（只列定義本身，不展開它們所在的 Feature 或詞彙表的其他內容）。公式少了依賴就沒有意義，所以這裡遞移；`{{ref}}` 照 18 §2.1 只列參照。
- **新欄位**（草擬）：

  ```text
  vocabulary[]: { ref, name, definition, type?, jsonSchema? }     # 用到的詞彙表條目；digest 列進 pinned
  expressions[]: { ref, formulas, predicates, dependencies }        # 用到的公式和 Predicate 和它們所在的 Rule、Clause
  ```

  決策表照舊跟著 Rule 在 `items[]`，附上方塊代數的結果；例子表跟著 Scenario，每一列附上求值結果和 `@spec:id:` 用的列 ID；列的 digest 列進 `pinned`（D247 的原則）。
- **證據**：每一項帶 `kind`、`level`、`claim`、`assumptions`（§3.4）；假設說明加上「決策表的條件各自獨立取值」「抽樣通過不是證明」。
- **readiness**：新的已知矛盾列進 `blocking`（有效的豁免除外），未完成和檢查沒有完成列進 `advisory`（D265）。
- 結構化內容是權威（D261）的說明擴大到公式、Predicate、決策表和例子表。

### 4.4 追溯矩陣（11 §6）

- 依據的種類照 D264；層級另外標示（D312）：Scenario 格的例子表標「例子一致（N 列，涵蓋 k／n 個邊界）」；Lifecycle 格連到 Predicate 的 invariant 錨點標「例子一致」或「抽樣通過」；Rule 本身那一列的決策表標「證明（方塊代數）」。
- D306 的「審查時從結構產生文字，和 statement 並排比對」：讀取工具輸出由結構產生的文字（例如「shipping：如果 discounted ≥ 1000 則 0，否則 80」），Workbench 並排顯示。

### 4.5 Workbench（P1-26；建議和 W-03 一起實作，Q12）

- **詞彙表**：條目、型別、由名詞產生的 JSON Schema、被誰引用。
- **公式和 Predicate**：由結構產生的文字和 statement 並排、依賴圖、在例子上的值。
- **決策表**：表格；缺口、重疊、矛盾以區域顯示；hit policy 和每條規則決定的範圍；guard 的結果。
- **例子表**：每一格一致或矛盾、算出來的值、Lifecycle 的位置、邊界覆蓋。
- **追溯矩陣**：§4.4 的種類和層級分開顯示，沒有籠統的「經過檢查」字樣（D265）。

## 5. MCP 和 HTTP

- **批次寫入**（`write_semantic_nodes`，24 §1）：
  - 新的資源種類 `glossary`，條目是內嵌節點：`create { kind: term, owner, data }`、`update`、`delete`、`restore`、`move`（條目換詞彙表，ID 不變），和 Rule、Clause 的寫法相同。
  - Rule、Clause 的 `expression`、`decisionTable`（bedrock 的格式）、`guards`；錨點的 `predicate`；Scenario 的 `examples`（更新時列照 ID 保留，新的列不帶 ID）。
  - `tmp:` 代號照 24 §1 用在同一批新建的資源和節點的內部 ID（例如 `lifecycleId`、`demonstrates`）；名稱本身就是引用，不需要代號。範例資料照舊要先用自己的工具建立，再用 ID 引用。
- **原子改名**（`rename_contract_names`）：新增 `target { kind: "names" }`、`renames [{ from, to }]`，在整個變更集改寫定義、運算式、決策表的 `external`、錨點的 `predicate`、例子表的欄和 `values`、`expect` 的 key、範例資料的 `noun`、步驟的佔位。引用方的規則比照 D286（已刪除的也改寫、衝突中的整批拒絕、不設數量上限）。
- **讀取**：
  - 新增 `list_names`：依前綴或種類列出名稱、種類、型別、定義所在的節點、被引用的次數；全域名稱空間需要它。
  - `get_semantic_node`：詞彙表和條目（含 JSON Schema、被誰引用）；Rule、Clause 附上組合之後的定義、依賴、由結構產生的文字、決策表的方塊代數結果和行為說明；Scenario 附上每一列的求值結果和邊界位置。
  - 新增唯讀的試算工具 `evaluate_expressions`（Q18）：在變更集上對給定的輸入算公式、Predicate 和決策表，不寫入。工具說明寫明「預期值要從需求寫，不要照抄算出來的值」。
  - `validate_change_set`、`get_impact`（含遞移的原因和決策表的行為差異）、`get_changes`（以名稱為單位的語意 diff）。
- **Gherkin 匯出**（D59，HTTP API）：例子表每一列一個 Scenario（§2.5）。
- **HTTP**：Workbench 用的讀取路由提供同樣的輸出；寫入照 D9、D269 只走 MCP。
- **權限**（D130、D243）：詞彙表和其他結構化內文都屬於 `semantic`，不新增分類 ID。範例資料仍是 `fixture` 分類；名詞改了，以它當型別的範例資料照 D147 受影響，開 `fixture` 分類的影響確認串。

## 6. bedrock 的改動和驗證計畫（D307、D310、D311）

**core**（內部，由各 subpath re-export，D311）：

- 共用的純量型別：`boolean`、`integer`、`decimal`（`scale`）、`money`（`currency`、`scale`）、`enum`，以及範圍。expression 和 decision 都用這一套（Q15）。
- 十進位的格點工具：步長、相鄰格點、比較（給區間和邊界用）。

**`bedrock/expression`**：

1. `nouns` 改成選填（specdesk 的 Rule 片段沒有名詞）；只檢查形狀的入口（`inspectExpression`，或匯出 JSON Schema 的 `expressionSchema`，比照 decision）。
2. 格式版本號（§2.8），wire format 文件。
3. 由名詞產生 JSON Schema（spike 的 `entity.mjs` 搬進套件）。
4. 決定性的抽樣（依型別和範圍產生輸入，固定 seed）。
5. 回傳比較節點兩邊的值，並列出定義裡的全部比較（給邊界覆蓋）。
6. 轉正的條件：wire format 由 owner 接受、上限定案、coverage 每個模組 ≥ 90%（目前 97.45／94.95／96.07／97.84）、精確十進位的算術和捨入對獨立的 oracle（BigInt 的有理數）做性質測試、加進 mutation 的 target，門檻 90（Q16）、拿掉「實驗性」字樣。

**`bedrock/decision`**：

1. D315 的測試（§7），先做。
2. 輸入和輸出的值域支援 core 的 `decimal`、`money`：在格點上推理（scale s 的值換成整數單位處理，所以 solver 不會找到格點之間的值），不同幣別的比較在定義時就是型別錯誤。
3. `external` 值域：`inspect`、`define`、分析時由呼叫端提供型別（`domains` 選項）。
4. 決策表的 wire（§2.4）：可以單獨使用，也可以是圖裡的一種節點（`{ kind: "table", table }`，給之後的組合）。
5. 草稿分析 `analyzeDecisionTable`：方塊代數，回傳缺口、重疊、矛盾、到不了、不會生效的規則，以及每組輸出決定的範圍；接受額外排除的區域（給 P1-33 的可達性）；有預算，超過時標明不完整。
6. 草稿比對 `matchDecisionTable`：一組輸入比對到哪些規則、狀態是決定、缺口還是矛盾，以及決定的輸出。
7. `compareDecisionTables`：輸出改變、覆蓋改變的區域。
8. 既有的 First Match 圖、`number` 和 `integer` 的精確數值語意、solver、`compareDecisions`、`flattenDecision`、`optimizeDecision` 的行為不變（D305、D310）。

**驗證計畫**：

- **既有行為不變**：既有的 282 個 decision 測試不改內容照樣通過；用改之前和改之後的建置，對既有 fixture（`order-discount`、`fixtures/specdesk`）和測試產生的定義比較求值、分析、比較的結果，逐項相同。
- **方塊代數的正確性**：小的有限值域（含縮小範圍的數值欄）上，和逐一列舉組合的暴力 oracle 比較全部結果；隨機產生的表做性質測試（例如缺口和各規則決定的範圍互斥而且合起來等於可能的值域）；另外把同一張表轉成 First Match 的圖，用既有的 solver 交叉驗證缺口和矛盾是否存在。
- **decimal、money**：和 BigInt 的整數單位 oracle 比較；不同幣別和 scale 的型別錯誤各有測試。
- **門檻**：每個模組 coverage ≥ 90%；decision 的 mutation（含新的程式）不算 timeout ≥ 90%（D315 的門檻延續到新程式）；打包後的使用端檢查涵蓋新的 API。

**`bedrock/lifecycle`**：不需要改（D305、D307）。

**specdesk 的組合層**（D307）：名稱索引、詞彙表、組合、例子表的求值流程（expression → `matchDecisionTable` → lifecycle 重放）、guard、證據層級、邊界覆蓋、抽樣的呼叫、豁免、交接、Workbench。

## 7. D315 前置的計畫

- **現況**（`docs/packages/README.md`「Mutation testing（D311 和十進位搬移之後）」）：Stryker 計分的 5,410 個 mutant 裡 killed 4,845、timeout 52、survived 475、no coverage 38；算 timeout 是 90.52%，不算是 89.56%；concurrency 4 的完整執行要 74 分鐘。
- **目標**：killed ≥ 4,869（不算 timeout 的 90%），至少多殺 24 個；建議目標 4,900（90.57%），多殺 55 個，吸收 timeout 和 survived 之間因負載換邊的差異。
- **步驟**：用設定檔的 concurrency 完整跑一次並保存報告 → 依檔案和 mutator 分類，先處理 38 個 no coverage，再挑存活集中的檔案，等價的 mutant 記下理由 → 只加測試，用 Stryker 只 mutate 改到的檔案快速確認 → 再完整跑一次，兩種分數記進交接文件；`dist/decision` 和改之前逐字相同。
- **估計**：一個 PR，測試約 300–600 行，兩次完整執行約 2.5 小時，加上分類和寫測試，大約一個工作天。
- **之後**：W-03c 加進 decision 的新程式也在 mutation 的範圍裡，同一個門檻；所以 D315 是 W-03 的第一步，不只是「接上 solver 之前」的條件。

## 8. 實作拆分和工作量

照 owner 的單線規則，一次一個 PR。驗收條件從 RFC 和決定推導，括號裡是依據；標「Q」的要等 owner 確認那一題。規模是包含測試的粗估，參考現有程式的大小（例如 `src/platform/semantic/` 約 8,800 行，涵蓋 P1-01 到 P1-23 的語意部分，不含測試），沒有實際量測，誤差可能到一倍。

| PR | 內容 | 驗收 | 相依 | 規模 |
| --- | --- | --- | --- | --- |
| W-03a | `bedrock/decision` 的 mutation 測試 | 不算 timeout、算 timeout 都 ≥ 90%（D315）；只加測試，`dist/decision` 不變 | 無 | S–M（300–600 行、兩次 Stryker） |
| W-03b | bedrock core 的共用型別；decision 支援 decimal、money 和 `external` 值域；expression 的 `nouns` 選填、形狀檢查、格式版本、JSON Schema、抽樣、比較節點的值；expression 轉正 | 既有 decision 的行為不變（D310，§6 的比較）；不同幣別在定義時拒絕；格點上不會出現名詞不可能有的值；expression 的 mutation ≥ 90%（Q16）；wire format 文件 | W-03a | L（約 2,500–4,000 行） |
| W-03c | decision 的決策表：wire、三種 hit policy、方塊代數的分析、草稿比對、表格的行為比較 | 三種 hit policy 的語意照 11 §8（D235）；結果和暴力 oracle、solver 的交叉驗證一致；預算用完時標明不完整（D312）；decision 的 mutation 含新程式 ≥ 90%（D315） | W-03b | XL（約 4,000–6,000 行） |
| W-03d | specdesk：詞彙表資源、全域名稱空間和名稱索引、Rule 和 Clause 的 `expression`、拿掉 `definition`、validate、遞移的 Impact、原子改名、`list_names`、MCP 寫入和讀取 | 名稱在整個 Workspace 唯一，新加的重複在寫入時拒絕、並行的重複擋 merge（Q1、D255 的模式）；名稱不存在擋 merge、已軟刪除只警告（D110、D257）；組合的型別錯誤擋 merge（21 §4）；值的語意改變沿依賴遞移，只改說明只算直接引用（Q14）；改名一個交易改寫全部引用（Q2、比照 D286）；詞彙表不參與覆蓋（Q20） | W-03b | XL（約 4,000–5,500 行） |
| W-03e | specdesk 的決策表改用 bedrock：Rule 和 Clause 的 `decisionTable`、`guards`、Lifecycle 的值域、P1-23 改名的對應、覆蓋的「通過檢查器」、P1-20 的 fixture 和測試改寫、Impact 的行為差異 | 條件引用名稱和 Lifecycle（D312、D235）；guard 的檢查（D235）；結束條件 3 的兩張表（git-failure、project-state-ops）結果和改寫前一致；改名照舊改寫條件（D286） | W-03c、W-03d | L（約 2,500–3,500 行） |
| W-03f | 例子表：列是內嵌節點、一致性檢查、Gherkin 展開和 tag、範例資料以名詞當型別、列引用範例資料 | 形狀錯誤寫入時拒絕（11 §2）；輸入超出範圍擋 merge（D318）；預期不同是已知矛盾、不擋 merge（D312、D265）；求不出值是未完成（D312）；結果超出範圍是已知矛盾（D314）；序列走不通是已知矛盾（D276）；每一列一個 Scenario、能被 `@cucumber/gherkin` 解析、tag 照 Q8；範例資料不符合名詞擋 merge（Q13） | W-03e | L（約 3,000–4,000 行） |
| W-03g | invariant 錨點的 `predicate`、依據的新條件和範圍、邊界覆蓋、抽樣、證據層級進覆蓋計算、多節點的豁免 | 只有 invariant 能寫 `predicate`（D312）；範圍照 Q6；違反照 Q7；「抽樣通過」只是顯示（D312）；證據帶種類、層級、主張、假設（D265、D312）；豁免照 Q10 | W-03f | L（約 2,500–3,500 行） |
| W-03h | 交接：P1-16 的核心、P1-25 的 Lifecycle 內容，加上 §4.3 的結構化內文（Q12） | P1-16、P1-25 原本的驗收，加上 §4.3 | W-03g | XL（約 4,000–6,000 行） |
| W-03i | Workbench：P1-26 的語意規格畫面，加上 §4.5（Q12） | P1-26 原本的驗收，加上 §4.5；瀏覽器測試 | W-03h | XL（約 4,000–6,000 行） |
| W-03j | skill：P1-29 裡語意規格撰寫方法和審查準則中結構化內文的部分（Q12） | skill 提到的工具名稱都存在（測試檢查）；寫明預期值從需求寫、粒度、名稱的命名紀律 | W-03i | M（約 800–1,500 行） |

- **總量**：10 個 PR，含測試約 30,000–45,000 行。照過去一個 L 的 PR 要經過兩到七輪 review 的節奏，單線大約 5–8 週。最大的不確定處是方塊代數在實際的表上的表現（碎片化）和 Workbench 的範圍。
- 不拉進 P1-16、P1-25、P1-26、P1-29（Q12 選 (b)）時，W-03h–W-03j 移回第 1 階段，W-03 是 7 個 PR、約 18,000–27,000 行、3–5 週。
- W-03 完成的條件：上面的 PR 都 merge，`pnpm check` 和 `pnpm packages:check` 通過，第 1 階段結束條件 3 的 fixture 照舊通過。

## 9. 需要 owner 決定的問題

每一題的第一個選項是建議；「原 → 新」標出和第一版的差異。

### 主要

1. **Q1 名稱空間**（原題：跨 Feature 引用的寫法）
   - (a) 整個 Workspace 一個名稱空間，到處寫裸名稱；新加的重複在寫入時拒絕，並行的重複擋 merge（§2.1）。
   - (b) 每個 Feature 一個名稱空間，跨 Feature 用 `uses` 匯入（第一版的建議，照 D312 的字面）。
   - (c) 每個詞彙表一個名稱空間，引用寫成 `<詞彙表>.<名稱>` 或匯入。
   - 原 (b) → 新 (a)。第一版為了照 D312 的字面選了 Feature；以終態看，一個名稱只代表一件事、不用匯入、搬動不影響引用，比較清楚、撰寫成本最低。代價是命名的紀律；dogfood 常出現正當的同名異義時改 (c)。要修訂 D312 的「名稱在同一個 Feature 內不重複，跨 Feature 用 `{{ref}}` 的方式引用」。
2. **Q2 名稱是不是契約**（20 §3、D57）
   - (a) 是：只能原子改名，一起改寫所有引用。
   - (b) 不是：改名等於刪除加新增，靠 D110 擋 merge。
   - 不變，仍是 (a)。
3. **Q3 決策模型**（11 §8、§9 第 16 條、26 §6.2）
   - (a) `bedrock/decision` 是唯一的決策模型：新增決策表的 wire（規則 ID、三種 hit policy、不可能的組合和理由、`external` 值域），specdesk 存它的 wire，P1-20 的格式和檢查器由它取代（§2.4）。
   - (b) 保留 SpecDesk 的格式，檢查時才轉成 decision 的 wire（第一版的建議）。
   - (c) 兩種並存。
   - 原 (b) → 新 (a)。第一版的理由裡有「P1-20 不用重寫」，這是遷就既有實作。以終態看，決策的語意、求值、分析、行為比較、畫面都只有一份（D307），規則 ID 和 hit policy 由 bedrock 承載，不需要放棄。要修訂 D235（hit policy 定義在 bedrock，三種的意思不變）、D250 的 11 §8 格式、D305（decision 除了 First Match 也承載決策表）。
4. **Q4 決策表的檢查方法**（D312 第 2 點）
   - (a) bedrock 用方塊代數精確算出缺口、重疊、矛盾，結果是區域、完整列出；solver 只用在 decision 的圖和測試裡的交叉驗證（§2.4）。
   - (b) 逐軸切段加笛卡兒積檢查器，超過 10,000 個組合才用 solver（第一版的建議）。
   - (c) 全部交給 solver（D312 的字面）。
   - 原 (b) → 新 (a)。(b) 的「報告形狀和 P1-20 相同」是遷就既有實作，而且受組合數上限限制；方塊代數不列舉組合、結果精確完整、區域比組合好讀。會推翻的證據：實際的表在方塊代數下碎片化到超過預算，這時再加 solver 當後援。要修訂 D312 的「多個輸入互相組合時用 solver」。
5. **Q5 hit policy 的語意放在哪裡、要哪幾種**（D318）
   - (a) unique、first、deny-overrides 是 bedrock 決策表的原生語意，規格照 11 §8 的推得內容寫（§2.4）。
   - (b) 改用 DMN 的 hit policy（Unique、Any、Priority、First、Collect 等），deny-overrides 換成 Priority。
   - (c) 轉成 First Match 加 `exists` assertion 交給 solver（第一版的建議）。
   - 原 (c) → 新 (a)。第一版的對應是為了在「保留 SpecDesk 格式」之下用 solver；決策表進到 bedrock 之後，hit policy 直接是原生語意。考慮過 DMN：deny-overrides 要求非 deny 規則的輸出一致（不一致是矛盾），Priority 會直接選優先的輸出、不報矛盾，兩者不同；目前也沒有其他 hit policy 的需求，所以維持 D235 的三種。dogfood 需要 Collect 或 Priority 時再加。
6. **Q6 「例子表都成立」的範圍**（D318）
   - (a) 整個 Workspace 裡落在錨定處的列，加上 `demonstrates` 那條 Rule、沒有 Lifecycle 位置的列；至少一列（§2.6）。
   - (b) `demonstrates` 錨點所在 Rule 的例子表，篩掉不在錨定處的列（第一版的建議）。
   - (c) 只看 `demonstrates`，不篩位置。
   - (d) `demonstrates` 定義 Predicate 的 Rule 的例子表。
   - 原 (b) → 新 (a)。invariant 是全稱的主張，任何落在那個狀態的例子都在檢驗它；(b) 讓作者可以只挑會通過的例子。範圍由索引算得出來。
7. **Q7 列落在 invariant 錨定處、Predicate 卻不成立**
   - (a) 已知矛盾（`example.invariant_violated`）。
   - (b) 照 D312 的字面算未完成。
   - 不變，仍是 (a)。要修訂 D312 第 5 點，寫明「合規 Predicate 不成立是未完成」只適用沒有連到錨點或決策的 Predicate。
8. **Q8 例子列的身分和匯出的 tag**（11 §2、D250）
   - (a) 列是內嵌節點，工具配發 UUIDv7；匯出時每一列的 `@spec:id:` 是列的 ID，另外加 `@spec:examples:<Scenario ID>`。
   - (b) 作者給的 `key`，匯出時加 `@spec:example:<key>`（第一版的建議）。
   - (c) 不加 tag，各列共用 Scenario 的 `@spec:id:`。
   - 原 (b) → 新 (a)。第一版的理由是「改動最小」。以終態看，列的身分要穩定（D57），每個匯出的 Scenario 要有自己的 ID，Review 的錨點、交接的 pin、Impact 也能以列為單位。要修訂 D250 和 11 §2 的「只有 `@spec:id:`、`@spec:demonstrates:` 兩種 tag」。
9. **Q9 邊界**
   - (a) 工具從結構找出全部邊界，算出每一列的位置，回報邊界覆蓋；沒有例子的邊界列成資訊，證據的主張寫出涵蓋幾個（§3.5）。
   - (a') 同 (a)，但沒有涵蓋的邊界算未完成。
   - (b) 作者手寫 `boundary`，列不再落在標出的位置時算未完成（第一版的建議）。
   - (c) 不做。
   - 原 (b) → 新 (a)。工具算得出位置，就不需要作者標；門檻改了之後真正有用的訊號是「新的邊界沒有例子」，(b) 只能說「舊的標示失效」。分類選資訊還是未完成，取決於 owner 要不要讓邊界覆蓋成為作者必須補完的項目。
10. **Q10 牽涉多個節點的已知矛盾怎麼豁免**（D278；Decision 會歸檔進 Git）
    - (a) Decision 綁定牽涉的每個節點的 digest，加上矛盾的識別（診斷碼和位置）；任何一個 digest 改變或矛盾消失就失效（§3.6）。
    - (b) Decision 記在 Scenario，另外記矛盾的指紋（含預期值和算出的值）（第一版的建議）。
    - (c) 只綁一個節點的 digest。
    - 原 (b) → 新 (a)。綁定的就是互相衝突的權威本身，值的變化一定伴隨 digest 的變化，不需要另外記值。要修訂 D278 和 27 §4 的歸檔格式。
11. **Q11 格式版本放在哪裡**（D312）
    - (a) bedrock 的格式各有版本號；Workspace 只存 `schemaVersion`，對應寫在 specdesk 的 schema 政策；改版照 D62（§2.8）。
    - (b) 每個結構化物件帶 `format`（第一版的建議）。
    - (c) Workspace manifest 另外記每種格式的版本。
    - 原 (b) → 新 (a)。版本只有一個來源，作者不用每次寫；寫入一律是目前的格式，舊形狀在格式檢查時就被拒絕，物件上的版本號沒有多提供保護。
12. **Q12 交接、Workbench、skill 和 W-03 的關係**
    - (a) 一起設計，並把 P1-16、P1-25、P1-26 和 P1-29 裡結構化內文的部分拉進 W-03 實作（W-03h–W-03j）。
    - (b) 一起設計，實作照第 1 階段的順序，W-03 完成後再做（第一版的建議，當時沒有一起設計）。
    - (c) W-03 另外做最小的交接和畫面。
    - 原 (b) → 新 (a)。證據層級、例子表、決策表的區域，只有在交接和畫面上才有價值；交接的核心和結構化內文分開設計，容易做兩次。代價是 W-03 變成約兩倍大，第 1 階段的這幾項提前做。
13. **Q13 範例資料以名詞當型別**（D317、19 §4）
    - (a) W-03 就做：範例資料加 `noun`，不符合是 validate 的 error；例子列可以引用範例資料；OpenAPI 的產生規則現在設計，實作跟著第 4 階段（§2.7）。
    - (b) 留到第 4 階段（第一版的建議）。
    - 原 (b) → 新 (a)。名詞是唯一的資料形狀來源（D313），範例資料沒有型別是缺口；第一版延後的理由是跟著 P1-08 的延後，那是既有的排程，不是設計上的依賴。要修訂 19 §4（D317）的「寫入時驗證」，改成 validate 的錯誤。

### 次要

14. **Q14 Impact 要不要沿依賴遞移**
    - (a) 值的語意改變遞移；只改說明文字照 D147 只算直接引用（§4.2）。
    - (b) 一律只算直接引用，依賴閉包當附加資訊（第一版的建議）。
    - (c) 一律遞移，包括說明文字。
    - 原 (b) → 新 (a)。依賴公式的值確實會變，依賴圖是精確的；只改說明文字不改變值，不需要遞移。要把它記成 D147 的擴充。
15. **Q15 decision 的數值型別**
    - (a) bedrock 的純量型別統一放在 core，decision 原生支援 decimal、money，在格點上推理（§6）。
    - (b) 組合層換成最小單位的整數，decision 不改（第一版的建議）。
    - 原 (b) → 新 (a)。只有一套型別系統，幣別和 scale 在 bedrock 的一個地方檢查，不在中間換算。行為改變：新增型別，既有的 `number`、`integer` 語意不變；驗證計畫在 §6。
16. **Q16 `bedrock/expression` 轉正時加進 mutation 的 target（門檻 90）**
    - (a) 加。
    - (b) 不加，只維持 coverage。
    - 不變，仍是 (a)。
17. **Q17 抽樣放進 validate**
    - (a) 放，seed 由內容決定，反例算已知矛盾（D314），通過只顯示「抽樣通過」。
    - (b) 只在讀取工具按需執行。
    - 不變，仍是 (a)。
18. **Q18 提供試算工具**
    - (a) 提供，工具說明和 skill 寫明預期值要從需求寫。
    - (b) 不提供。
    - 不變，仍是 (a)。
19. **Q19 Clause 能不能定義公式和 Predicate**
    - (a) 可以，和 Rule 一樣。
    - (b) 不能，只能引用（第一版的建議）。
    - 原 (b) → 新 (a)。第一版的理由是 Contract 不是名稱空間；全域名稱空間之後這個理由不存在，Rule 和 Clause 一致比較清楚。要修訂 D312 的「放在一般 Rule」。

### 第二版新增

20. **Q20 名詞放在哪裡**（D267、D280、D312、D270）
    - (a) 新的語意資源「詞彙表」，條目是內嵌節點；有型別的是名詞，沒有型別的是文字的領域定義；Rule 不再有 `definition` 欄位（§2.2）。
    - (b) 詞彙表只放有型別的名詞，文字的領域定義仍是 `definition: true` 的 Rule。
    - (c) 照 D312 放在定義類 Rule（第一版的設計）。
    - 建議 (a)。名詞是型別定義，不是要有驗證依據的規範；D280 的覆蓋排除是把定義塞進 Rule 才需要的。範例資料和之後的 OpenAPI 直接引用名詞；條目各自有 ID，Impact 和 Review 以條目為單位。(b) 讓定義分在兩個地方。要修訂 D267（專用的定義資源現在就做）、D280、D312 第 3 點，以及 D270「dogfood 期間維持資源模型」的這一部分。
21. **Q21 Rule 的決策內容是一張表，還是完整的 decision 圖**
    - (a) 一張表；跨 Rule 的組合（一張表呼叫另一張）之後有需要再開。
    - (b) 允許完整的圖（branch、call、binding），包括呼叫別的 Rule 的決策。
    - 建議 (a)。同一件事只有一種寫法，作者和審查的人都比較清楚；跨 Rule 的呼叫會帶進新的跨資源引用和 Impact 鏈。bedrock 的決策表同時可以當圖的節點，所以之後要開也不用改格式。會推翻的證據：dogfood 出現必須拆成多層的決策。
22. **Q22 決策表要不要有名稱**
    - (a) 要：決策表的 `name` 在名稱空間裡，例子表用它引用決策的輸出（`paymentDecision.allowed`），交接和畫面也用名稱。
    - (b) 不要：例子表用 Rule ID 加輸出名稱引用。
    - 建議 (a)。例子表、步驟的佔位、交接裡都用名稱，可讀性比 ID 好，也和公式、Predicate 一致；名稱照 Q2 用原子改名。

## 10. 需要修訂的既有決定

這份設計確認後要修訂或補充的決定；每一條都要 owner 確認後記進 decisions.md，再改 RFC 正文。

| 決定 | 現在的內容 | 修訂 | 為什麼 | 對應的問題 |
| --- | --- | --- | --- | --- |
| D312 第 3 點 | 名詞放在定義類 Rule；公式和 Predicate 放在一般 Rule；名稱在同一個 Feature 內不重複，跨 Feature 用 `{{ref}}` 的方式引用 | 名詞放在詞彙表；公式和 Predicate 放在 Rule 和 Clause；名稱在整個 Workspace 唯一，引用寫裸名稱 | §2.1、§2.2 | Q1、Q19、Q20 |
| D267、D280 | dogfood 期間領域定義寫成定義類 Rule，標 `definition: true`；專用的定義資源 dogfood 之後決定 | 現在就用詞彙表；拿掉 Rule 的 `definition` | 定義不是規範，不需要覆蓋排除 | Q20 |
| D270 | 暫時維持資源模型，dogfood 之後重新評估 | 這一項例外：新增詞彙表；其他照舊 | 同上 | Q20 |
| D235、D250（11 §8 的格式）、D305 | 決策表是 SpecDesk 自己的格式；decision 表達 First Match | 決策表由 `bedrock/decision` 承載，hit policy 的三種意思不變；decision 除了 First Match 也承載決策表 | 單一的決策模型（D307） | Q3、Q5 |
| D312 第 2 點、D318 | 多個輸入互相組合時用 solver；三種 hit policy 和 solver 的對應待設計 | 用方塊代數精確檢查；hit policy 是原生語意 | 精確、完整，不受組合數限制 | Q4、Q5 |
| D312 第 5 點 | 跨層缺口（合規 Predicate 不成立、決策沒有規則處理）是未完成 | 補充：列落在 invariant 錨定處、Predicate 不成立是已知矛盾 | 兩份權威衝突 | Q7 |
| D312（格式版本） | 格式本身要有版本號，改變等於 Workspace 的 schema 改變 | 補充：版本號在 bedrock 的格式和 Workspace 的 `schemaVersion`，物件本身不帶 | 單一來源 | Q11 |
| D250、11 §2（Gherkin 的 tag） | 手寫 Scenario 只有 `@spec:id:`、`@spec:demonstrates:` 兩種 tag | 例子表的每一列用自己的 `@spec:id:`，另外加 `@spec:examples:` | 每個匯出的 Scenario 有自己的身分 | Q8 |
| D317、19 §4 | 範例資料的 schema 引用名詞，寫入時驗證 | 名詞在另一個資源，改成 validate 的錯誤；W-03 就做 | 照 11 §2 和 D318 的原則 | Q13 |
| D147 | 引用被改資源的一方受影響（直接引用） | 補充：值的語意改變沿公式和決策的依賴遞移 | 依賴的值確實改變 | Q14 |
| D278、27 §4 | Decision 綁定節點當時的 digest | Decision 可以綁定多個節點的 digest，加上矛盾的識別 | 跨節點的矛盾 | Q10 |
| 20 §3（新增，D57 的延伸） | 名稱就是契約的清單 | 加上詞彙、公式、Predicate、決策表的名稱 | 名稱被多處使用 | Q2 |
| 21 §2（新增） | 文字引用的目標是 Rule、Clause | 加上詞彙表的條目 | statement 連到定義 | — |
| 計畫（phase-1.md） | W-03 之後才繼續第 1 階段剩下的項目 | P1-16、P1-25、P1-26、P1-29 的相關部分拉進 W-03 | 一起設計和交付 | Q12 |

## 11. 風險和不確定處

- **方塊代數的碎片化**：差集會把方塊切碎，規則多、數值欄多的表可能超過預算。方塊數在實際的表上沒有量過；W-03c 要附 benchmark（試作的兩張表和合成的大表）。會推翻的證據：常見的表超過預算，這時加上 solver 當後援，回報 witness。
- **條件獨立的假設會多報缺口**：引用公式的欄之間有關聯時，會報出不可能的組合，作者要寫 `infeasible[]`。量多時會變成雜訊。
- **全域名稱空間的命名衝突**：大的 Workspace 可能常撞名；dogfood 若常見正當的同名異義，改成以詞彙表為名稱空間（Q1 的 (c)）。
- **遞移的 Impact 可能很大**：改一個常用的名詞會讓很多節點受影響。這是正確的範圍，但影響確認串會變多；粒度（一條 Rule 一條公式、一個條目一個名詞）能減輕。
- **例子可能照抄公式**：Agent 用試算工具算出預期值再貼進例子時，例子失去獨立檢查的作用；只能靠撰寫方法和 review。
- **撰寫成本**：spike 的 `order.expression.json` 是 35 行，同樣的內容用文字是 4 句話；全域名稱和名稱就是欄減少了一些重複，但人寫和審查的時間沒有量測。
- **W-03 的大小**：選 Q12 (a) 時是 10 個 PR，單線 5–8 週，期間第 1 階段的其他項目都暫停。
- **新的永久格式**：詞彙表、決策表的 wire、例子列的 tag、Decision 的多重綁定，寫進 Workspace 或 Git 之後就是永久格式；第一次公開發佈之前可以照 D112 調整。
- **會推翻主要建議的證據**：
  - Q3：bedrock 的決策表無法在預算內處理專案狀態 × 操作這類大表，或 Lifecycle 值域的注入讓 bedrock 和 specdesk 的界線變得模糊。
  - Q6：落在錨定處的列很少，範圍常常是空的，invariant 錨點幾乎都不算依據。
  - Q20：dogfood 發現大部分領域定義其實是規範（需要驗證依據），這時文字定義應該回到 Rule。

## 附錄 A：既有實作的重寫成本（資訊，不是決定的理由）

owner 說過沒有任何既有部署有真實資料，下面只影響工作量：

| 既有實作 | 受影響的設計 | 要改的地方 |
| --- | --- | --- |
| P1-20 決策表（`decision-table.ts` 338 行、`decision-table-check.ts` 398 行）和測試、fixture | Q3、Q4 | 換成 bedrock 的決策表；結束條件 3 的兩張 fixture 轉成新格式 |
| P1-23 Lifecycle 改名（`lifecycle-rename.ts`） | Q3 | 改寫決策表的 Lifecycle 值域和儲存格的值 |
| P1-15 覆蓋（`coverage.ts`）和 `definition: true` | Q20、Q3 | 拿掉定義類 Rule 的排除；「通過檢查器」改用 bedrock 的分析結果 |
| P1-01 schema（`schema.ts`） | Q20、Q19 | 拿掉 `definition`，加上 `expression`、`guards` |
| P1-06 Gherkin 匯出 | Q8 | 例子列的 tag |
| P1-08 範例資料 | Q13 | 加上 `noun` 和驗證 |
| P1-13 Impact（`workspace-impact.ts`） | Q14 | 遞移的規則 |
| P1-11 Decision 的歸檔格式 | Q10 | 多重綁定 |

## 附錄 B：和既有決定、現有文字的其他出入

1. **backlog 的「測試實際執行的結果接回規格」和 D90**：D90、19 §6 和 backlog §12 決定不做執行結果匯入；backlog 的那一列寫明了重疊，之後要做時先修訂 D90。
2. **「實作還沒授權」的文字已經過時**：11 §2（〔推得：D306、D312〕）、26 §8.1、26 §9.3。owner 在 2026-12-07 授權 W-03（計畫已更新），這三處要改，可能需要一個記錄授權的決定編號。
3. **spike 對 decision 型別的建議**：spike 建議讓 decision 的輸入值域宣告幣別和 scale；第二版採用更完整的做法（core 的共用型別，Q15）。這一項不在 D312 採用的提案 1–5 裡。
