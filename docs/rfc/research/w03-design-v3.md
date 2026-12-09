# W-03 結構化內文的設計提案（第三版）

[← 索引](../README.md)

- 狀態：**研究紀錄**。2026-12-09 owner 已回答（下一條），權威是 [decisions.md](../decisions.md) 和各章。原本的狀態：〔草案〕，全部是提案；owner 確認、記進 decisions.md 之後才算數，再寫進各章並標成〔共識〕或〔推得〕，之後才實作（[plan/phase-1](../../plan/phase-1.md)「W-03：結構化內文」，D320）。這份文件不改 RFC 正文和 decisions.md。
  - **2026-12-09 owner 的回答**：Q1–Q5、Q7–Q9 和 C1–C4 都選了建議的選項；Q6 選了 (c) 量綱分析，沒有選建議的 (a)，並補充單位名稱自訂、沒有隱含換算的規則（§7 Q6）。決定記成 D354（Q1）、D355（Q2）、D356（Q3）、D357（Q4）、D358（Q5）、D359（Q6）、D360（Q7）、D361（Q8）、D362（Q9）、D363（C1）、D364（C2）、D365（C3）、D366（C4），§9 的推得寫進各章（W-03r）。正文照建議選項寫，Q6 的部分以 §7 Q6 的「owner 的決定」為準；替代選項保留作紀錄。Q6 帶出的 MCP 單位字串寫法，owner 同一天選了 (a)，記成 D367（§7 Q6）。
  - **2026-12-09 review 之後的 D368**：§3.10 和 §2.10 寫「invariant 錨點連到 Predicate 時層級是 `examples`，不會是 `sampled`」，比 D312 第 4 點（例子一致或抽樣通過）窄。owner 看了 `paid` 的 invariant `paidAmount = total` 的例子後決定：作者可以在錨點上寫 `assume`（寫法和 D361 的 `assume` 相同），只在滿足 `assume` 的樣本上抽樣，沒有反例時是「抽樣通過」；沒有 `assume` 時不抽樣，最多是「例子一致」。細節見 [11](../domains/11-semantic-spec.md) §6，實作在 W-03g2。§3.10 的那一句以 D368 為準。
  - 2026-12-09 依獨立 review 修訂：推不出來的選擇一律改列成給 owner 的問題（§7，共九題）或確認項（§8，四項）；「推得」只留有條文直接支撐的項目（§9）。
- 範圍：RFC 裡標成〔待討論〕、而且留給 W-03 設計的 31 處（§1），以及計畫裡要由 W-03 設計回答的事：expression 和決策表編譯器的位置（D343）、D345 的五項、D347 和 D328 的關係、「例子表都成立」的範圍（D327）、例子表和列的欄位、值的佔位片段、決策表的格式和預算，加上 W-03b～j 的範圍、驗收草稿和拆分（§11）。
- 依據：D312–D335、D336–D353 和它們修訂的舊決定；[W-03 設計第二版](w03-structured-content.md)（2026-12-07，部分被之後的決定取代）；[F-00 設計提案](f00-foundation.md)的原則 P1–P6 和 §3.5 的引用寫法；11、18、19、21、24、26、27 章。和第二版、F-00 §3.5 的差異見附錄 A。
- 現況：讀過 main `5af558d8` 的程式。名詞（`src/platform/semantic/names.ts`、`schema.ts`，F-02）、片段陣列（`fragments.ts`，F-03）、Lifecycle 元素格式和 ID 引用（`lifecycle-*.ts`，F-04a/b）、bedrock/lifecycle 的六項分析（F-05）、Scenario 三段（`schema.ts`，F-06）、P1-20 的決策表（`decision-table.ts`、`decision-table-check.ts`，F-04b 之後條件存元素 ID）、D278 的 Decision 種類只在覆蓋計算裡有型別（`coverage.ts` 的 `waive`、`accept_as_evidence`，還沒有來源）、`bedrock/decision`（R0 的 First Match 圖、solver）、`bedrock/expression`（實驗性：名詞型別、公式、Predicate、精確十進位求值、依賴圖，`proveExpression` 一律回報 `PROOF_UNSUPPORTED`）。語意規格的 Workbench 畫面和交接（P1-16、P1-25、P1-26）還沒有任何程式。
- 證據：[訂單付款 spike](../../research/2026-12-07-order-payment-spike/README.md)（模型、例子表、組合程式 `compose.mjs`、輸出）。這一版沒有做新的實驗；方塊代數和線性算術的效能沒有量測（§12）。
- 讀法：「推得：Dxxx」是條文直接支撐的結論；「Qn」是 §7 給 owner 的問題（True Decision），「Cn」是 §8 的確認項；「實作細節」是內部、可逆的選擇（§10）。正文寫的是每一題照建議選項時的樣子，選了別的選項時照那一題的說明改。JSON 例子裡 `<…>` 是佔位，實際存的是小寫的 UUIDv7。

## 0. 摘要

| 主題 | 建議 | 性質 |
| --- | --- | --- |
| 給 owner 的問題（§7） | 九題：例子列的 Lifecycle 位置、「例子表都成立」的判斷、例子列的身分和欄位、Impact 的單位、名詞欄位和 enum 值的寫法、單位、證不出的主張和提示的歸類、作者撰寫的性質、交接的定義展開 | **Q1–Q9** |
| 確認項（§8） | 交接和 Workbench 的範圍、計畫調整、結束條件 3 的 fixture 改寫、修訂 D332 | **C1–C4** |
| 開放項目（§1） | 31 處：13 處要等 Q，14 處推得，2 處實作細節，1 處不屬於 W-03，1 處是總括 | — |
| 名詞的 `type`（§2.1） | `bedrock/expression` 的型別；欄位和 enum 值帶 ID、enum 值寫傳輸值 | 推得＋**Q5**、**Q6** |
| 公式、Predicate（§2.2） | Rule 的 `expression.formulas`、`predicates`，以 ID 為 key，元素帶 `key` | 推得：D324、D343 |
| 決策表（§2.3） | SpecDesk 格式：輸入欄指向名詞、公式、Predicate 或 Lifecycle member；規則帶 ID、`key`、理由；編譯成完全具體的 bedrock 決策表 | 推得：D343、D344 |
| 例子表（§2.4） | 欄和列帶 ID；列有 `title`、必填的 `source` | 推得＋**Q1**、**Q3** |
| invariant 錨點、範例資料（§2.6、§2.7） | `predicate: <Predicate ID>`；`noun: <名詞 ID>` | 推得：D312、D333 |
| 檢查（§3） | 例子求值流程、證明層、PBT、邊界、規格 mutation、建議的例子列；診斷和 D276 四種的對應 | 推得＋**Q2**、**Q7** |
| Impact、交接（§4） | 值的語意改變沿依賴遞移；多節點豁免的綁定形狀 | 推得＋**Q4**、**Q9** |
| 編譯器（§6.1） | 決策表和 expression 的編譯器放在 specdesk | 推得：D343、D344 |
| 拆分（§11） | 16 個程式 PR 加一個確認紀錄的文件 PR，含測試約 36,800–55,000 行（Q6 選了 (c) 之後是 38,100–57,500 行） | 計畫提案（C1、C2） |

## 原則

沿用 [F-00 設計提案](f00-foundation.md)的 P1–P6（單一事實來源、身分是內部 ID、內嵌元素的 ID 只在同一個持有資源裡保留、分析只看 digest 涵蓋的內容、不合法的狀態在結構上寫不出來、集合語意的陣列寫入時正規化）。另外兩條：

- **W1 編譯成完全具體的輸入**：SpecDesk 的格式帶引用（ID）和說明，編譯器把引用全部解析掉（名詞的型別內嵌、Lifecycle 的狀態變成 enum、名稱換成 ID 衍生的名稱），交給 bedrock 的輸入沒有任何「外部」的東西。依據：D343（存 SpecDesk 的格式、分析時編譯成 bedrock 的輸入）、D344 第 2 點（SpecDesk 節點的 ID 和引用不進 bedrock）。
- **W2 例子把數字釘在需求上**：工具算出來的值只當參考，不寫進例子的預期；工具提出的建議一律不帶預期值。依據：D328 第 3 點、D347 第 3 點。

## 1. 開放項目清單

`node docs/rfc/tools/check.mjs` 在 `5af558d8` 列出 34 筆〔待討論〕，加上 decisions.md 第 432 行 D347 的〔待討論〕。下表是其中提到 W-03、而且不在劃線裡的 31 處。

| # | 位置 | 原文摘要 | 分類 | 本文 |
| --- | --- | --- | --- | --- |
| O1 | 11:40 | 名詞選填的 `type`：寫法照 `bedrock/expression` 的型別 | **Q5**、**Q6**＋推得 | §2.1 |
| O2 | 11:63 | 公式、Predicate 的欄位形狀 | 推得：D324、D343 | §2.2 |
| O3 | 11:75 | 決策表寫入時拒絕的清單照 SpecDesk 的決策表格式改寫 | 推得：D250 | §2.3 |
| O4 | 11:125 | 值的佔位片段：指向定義、只在有例子表時合法的細節 | 推得：D250、D328＋實作細節 | §2.5 |
| O5 | 11:146 | 例子表和列的欄位、列的軟刪除和更新時照 ID 保留、匯出的 title | **Q1**、**Q3**＋推得 | §2.4 |
| O6 | 11:205 | 「落在錨定處」怎麼從列的事件序列和預期狀態判斷 | **Q1**、**Q2** | §3.2 |
| O7 | 11:210 | 邊界的定義和證據主張的寫法 | 實作細節（D328 已定是資訊） | §3.5 |
| O8 | 11:211 | 規格 mutation 的提示歸屬、微調的種類、預算 | **Q7**（歸屬）＋推得（種類）＋實作細節（預算） | §3.6 |
| O9 | 11:212 | 例子列來源標示的欄位寫法 | **Q3** | §2.4 |
| O10 | 11:218 | PBT 的 API、性質的撰寫格式、自動性質的清單、預算 | **Q8**、**Q7**＋推得（清單） | §2.8、§3.4 |
| O11 | 11:323 | 錨點上引用 Predicate 的欄位寫法 | 推得：D312、D324 | §2.6 |
| O12 | 11:382 | 建議的例子列和提示的形式、提示的歸屬 | **Q7**（歸屬）＋推得（形式） | §3.7 |
| O13 | 11:385 | W-03 新增的診斷碼和歸屬清單 | **Q2**、**Q7**＋推得 | §3.9 |
| O14 | 11:400 | 多節點豁免綁定欄位的形狀 | 推得：D329、11 §6〔推得：D84、D265、D278〕 | §4.3 |
| O15 | 11:455 | 決策表的編譯器放在 bedrock 還是 specdesk | 推得：D343、D344 | §6.1 |
| O16 | 11:461 | 決策表的欄位和 JSON 形狀、儲存格和區間、條件的引用、guard、預算和上限 | 推得＋**Q5**（enum 值） | §2.3、§3.11 |
| O17 | 11:485 | 方塊代數的預算、上限和超過時的處理 | 推得：D326、D312（數值是實作細節） | §3.11 |
| O18 | 11:497 | `guards` 在 SpecDesk 決策表格式裡的寫法 | 推得：D323、D343、D344 | §2.3 |
| O19 | 18:20 | `constrains` 加進來的 Rule 要不要展開、所屬 Feature 是否只列參照 | 推得：D336 | §4.4 |
| O20 | 18:77 | 結構化內文在交接裡的展開、新欄位、證據層級 | **Q9**＋推得 | §4.4 |
| O21 | 19:43 | 範例資料以名詞當型別的欄位寫法 | 推得：D333、D324 | §2.7 |
| O22 | 21:51 | 完整的來源 → 目標表、存放位置、解析方式 | 推得：D324、D333、D110 | §4.1 |
| O23 | 21:140 | 依賴圖怎麼算、例子列以列還是 Scenario 為單位 | **Q4**＋推得（依賴圖） | §4.2 |
| O24 | 24:65 | 工具的名稱、參數、查名稱的讀取工具 | 實作細節（24 §1：名稱在實作時決定） | §5 |
| O25 | 26:150 | Operation Contract 放在哪一層 | 不屬於 W-03（owner 2026-12-07 決定 W-03 不處理，backlog §11） | §9 |
| O26 | 26:199 | PBT 的 API、撰寫格式、自動性質的清單和預算（同 O10） | **Q8**、**Q7**＋推得 | §2.8、§3.4 |
| O27 | 26:201 | 證明能力的演算法、API、放在哪個 subpath | 推得（位置：D311、D345）＋實作細節（演算法） | §3.3、§6.2 |
| O28 | 26:205 | 欄位層級的具體語法（JSON 形狀、例子表的欄位、invariant 錨點的 `predicate`） | 總括：由 O2、O5、O11、O16 回答，不另外分類 | §2 |
| O29 | 26:228 | verdifold 是否改用 expression、merifold 是否依賴它 | 推得：D305、D307、D326 | §6.3 |
| O30 | 27:86 | 多重綁定的欄位形狀（同 O14） | 推得：D329 | §4.3 |
| O31 | decisions:432 | D347 的 API、撰寫格式、清單、預算（同 O10） | **Q8**、**Q7**＋推得 | §2.8、§3.4 |

- **統計**：至少一部分要等 Q 的 13 處（O1、O5、O6、O8、O9、O10、O12、O13、O16、O20、O23、O26、O31）；全部推得的 14 處（O2、O3、O4、O11、O14、O15、O17、O18、O19、O21、O22、O27、O29、O30，其中 O4、O17、O27 有實作細節的部分）；實作細節 2 處（O7、O24）；不屬於 W-03 1 處（O25）；總括 1 處（O28）。
- 有關、沒有算進 31 處的：11:487（和 O3 是同一件事）；26:126（§7「待研究」的標題，7.1、7.3 由 W-03 回答，7.2 的 Operation Contract 仍在 backlog，標題維持）；26:205 同一行的第二個標記；16:11（OpenAPI 引用名詞的寫法，第 4 階段）。

## 2. 資料格式

檔案是內部格式（D54），對外以 MCP 的輸入為準。每一節先寫存放的格式，再寫 MCP 的 key 檢視（以名稱和 `key` 代替 ID，寫入時換成 ID，和 Lifecycle 的 key 檢視相同，D323、D342）。

### 2.1 名詞的 `type`（O1）

照 Q5、Q6 的建議時，存放的格式：

```json
{
  "key": "items",
  "title": "訂單明細",
  "definition": [{ "text": "單價和數量的清單，最多 100 筆。" }],
  "type": {
    "type": "list",
    "maxItems": 100,
    "fields": [
      { "id": "<欄位 ID：unitPrice>", "key": "unitPrice", "title": "單價", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } },
      { "id": "<欄位 ID：quantity>", "key": "quantity", "title": "數量", "type": { "type": "integer", "min": "1" } }
    ]
  }
}
```

```json
{
  "key": "orderStatus",
  "title": "訂單狀態",
  "definition": [{ "text": "API 回傳的訂單狀態。" }],
  "type": { "type": "enum", "values": [
    { "id": "<enum 值 ID>", "value": "IN_PROGRESS", "title": "處理中" },
    { "id": "<enum 值 ID>", "value": "PAID", "title": "已付款" }
  ] }
}
```

- **型別的種類**（推得：D306 列的欄位、型別、範圍、精度、列舉；D326 第 5 點純量型別統一放在 core）：`boolean`、`integer`、`decimal`（`scale`）、`money`（`currency`、`scale`）、`enum`，以及 record 的 `list`（`maxItems` 選填）；數值可以有 `min`、`max`（十進位字串）。這是 `bedrock/expression` 現有的型別。D306 的「單位」見 Q6。
- **欄位和 enum 值的寫法**見 Q5：建議都是帶 ID 的元素，欄位的 `key` 照名詞 `key` 的寫法，enum 值寫傳輸值 `value`（可以是 `IN_PROGRESS`、`in_progress` 這種 API 實際送的字串）。
- **寫入時拒絕**（推得：11 §2〔共識：D250〕，名詞本身看得出來）：型別的形狀不對、`min` 大於 `max`、範圍不在 `scale` 的格點上、enum 沒有值、欄位的 `key` 或 enum 的 `value` 在同一個名詞裡重複、元素 ID 重複或格式不對。F-02 的 `semantic.noun_type_not_supported` 拿掉。
- **key 檢視**：`"fields": [{ "key": "unitPrice", "title": "單價", "type": … }]`；enum 的值可以只寫字串（`"values": ["IN_PROGRESS", "PAID"]`）。整份取代時元素依 `id` 對應，沒有 `id` 時依同一個名詞裡同 `key`（欄位）或同 `value`（enum 值）的元素沿用 ID（推得：D342 第 1 點的規則套到名詞的元素）。
- 欄位的 `key` 和 enum 的 `value` 是資料契約（由名詞產生的 JSON Schema 和範例資料用它們），所以名詞的 digest 包含它們（D340 的理由：名詞的 digest 只排除 `notes`、`derivedFrom`）。

### 2.2 公式和 Predicate（O2）

Rule 的選填欄位 `expression`（11 §2 的 Rule 檔欄位「W-03 加上 `expression`」），`formulas`、`predicates` 以 ID 為 key（F-00 §3.5）：

```json
{
  "parent": "<Feature ID>",
  "rank": "a1",
  "statement": [{ "text": "折扣後金額達 1000 元免運，否則運費 80 元。" }],
  "expression": {
    "formulas": {
      "<公式 ID：shipping>": {
        "key": "shipping",
        "title": "運費",
        "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" },
        "expression": {
          "op": "if",
          "condition": { "op": "gte", "args": [{ "formula": "<公式 ID：discounted>" }, { "literal": { "type": "money", "currency": "TWD", "value": "1000" } }] },
          "then": { "literal": { "type": "money", "currency": "TWD", "value": "0" } },
          "else": { "literal": { "type": "money", "currency": "TWD", "value": "80" } }
        }
      }
    }
  }
}
```

- **元素**：公式 `{ key, title?, type, expression }`，Predicate `{ key, title?, predicate }`；各帶工具配發的 UUIDv7（11 §2〔推得：D57、D321〕「公式、Predicate、決策表、例子列這些內嵌的定義各有工具配發的 UUIDv7」）。`key` 進 Workspace 的名稱空間（D324 第 3 點、D341）。
- **運算式**：形狀照 `bedrock/expression` 的 `ExpressionNode`、`ExpressionPredicate`，引用改成 ID：`{ "noun" }`、`{ "formula" }`、`{ "predicate" }`、`sum` 的 `list` 存定義的 ID（推得：D324 第 2 點「公式、Predicate、例子表裡的引用存內部 ID」）；`{ "field" }` 和 enum 字面值照 Q5。
- **寫入時拒絕**（推得：11 §2〔共識：D250〕）：形狀不對；元素的 `key` 在這條 Rule 裡重複；引用的格式不是 ID；閉包都在這條 Rule 裡時的型別、幣別、scale、循環錯誤。閉包用到別的資源時，同樣的錯誤是 validate 的 error（D110、21 §4）。
- **key 檢視**：`"formulas": { "shipping": { "title": "運費", "type": …, "expression": { …, "args": [{ "formula": "discounted" }, …] } } }`，`id` 放在元素裡，引用寫名稱。
- `title` 選填、公式的 `type` 可以寫 `{ "noun": <名詞 ID> }` 沿用純量名詞的型別、一條 Rule 可以有多個公式：實作細節（§10）。

### 2.3 決策表（O3、O16、O18）

Rule 的 `decisionTable`，SpecDesk 的格式。key 檢視：

```json
"decisionTable": {
  "key": "paymentDecision",
  "title": "付款決策",
  "inputs": ["amountMatchesTotal", "paymentMethod", "total"],
  "outputs": [
    { "key": "allowed", "type": { "type": "boolean" } },
    { "key": "reason", "type": { "noun": "paymentRejectReason" } }
  ],
  "hitPolicy": "first",
  "rules": [
    { "key": "mismatch", "when": { "amountMatchesTotal": false }, "then": { "allowed": false, "reason": "amountMismatch" }, "why": "付款金額和總額不符時一律拒絕（客服規範）" },
    { "key": "codLimit", "when": { "paymentMethod": "cashOnDelivery", "total": { "gt": "20000" } }, "then": { "allowed": false, "reason": "cashOnDeliveryLimit" }, "why": "物流商貨到付款的上限是 20000 元" },
    { "key": "accept", "then": { "allowed": true, "reason": "none" } }
  ],
  "guards": [
    { "event": "paymentAccepted", "output": "allowed", "values": [true] },
    { "event": "paymentRejected", "output": "allowed", "values": [false] }
  ]
}
```

存放的格式（只列和 key 檢視不同的地方）：

```json
"decisionTable": {
  "id": "<決策表 ID>",
  "key": "paymentDecision",
  "inputs": [
    { "id": "<欄 ID：a>", "source": { "predicate": "<Predicate ID：amountMatchesTotal>" } },
    { "id": "<欄 ID：m>", "source": { "noun": "<名詞 ID：paymentMethod>" } },
    { "id": "<欄 ID：t>", "source": { "formula": "<公式 ID：total>" } }
  ],
  "outputs": [
    { "id": "<輸出 ID：allowed>", "key": "allowed", "type": { "type": "boolean" } },
    { "id": "<輸出 ID：reason>", "key": "reason", "type": { "noun": "<名詞 ID：paymentRejectReason>" } }
  ],
  "rules": [
    { "id": "<規則 ID>", "key": "codLimit",
      "when": { "<欄 ID：m>": "<enum 值 ID：cashOnDelivery>", "<欄 ID：t>": { "gt": "20000" } },
      "then": { "<輸出 ID：allowed>": false, "<輸出 ID：reason>": "<enum 值 ID：cashOnDeliveryLimit>" },
      "why": [{ "text": "物流商貨到付款的上限是 20000 元" }] }
  ],
  "guards": [{ "event": "<事件 ID：paymentAccepted>", "output": "<輸出 ID：allowed>", "values": [true] }]
}
```

- **輸入欄一律指向定義**（推得：11 §8〔共識：D343〕「條件用 ID 引用名詞、公式、Predicate 和 Lifecycle 元素」；D306「決策表的 domain … 引用同一份」；D313「名詞是資料形狀的唯一來源」）：`source` 是 `{ noun }`、`{ formula }`、`{ predicate }`，或 Lifecycle 的 member `{ lifecycleId, member? }`（member 路徑，根是 FSM 時省略，和現在相同）。沒有表格自己寫的 domain；結束條件 3 的兩張表因此要改寫，見 C3。
  - 一張表不能有兩個欄指向同一個來源（寫入時拒絕）。欄沒有自己的 `key`，顯示和 key 檢視用來源的名稱，Lifecycle 欄用 member 的 `key` 路徑，根是 FSM 時用根機器的 `key`（實作細節，§10）。
- **輸出**：`{ id, key, title?, type }`，`key` 在表內不重複，不進名稱空間（D324 第 3 點只列名詞、公式、Predicate、決策表）。例子表用「表 + 輸出」引用（key 檢視寫 `paymentDecision.allowed`）。
  - `type` 可以直接寫純量型別，也可以寫 `{ noun }`。直接寫的理由：輸出和公式一樣是算出來的值，公式的結果型別本來就寫在公式上（`bedrock/expression` 現況、11 §2 的公式元素）；D313 管的是 OpenAPI 和範例資料用到的資料形狀，輸出的值也會出現在 API 時（例如拒絕原因）才寫 `{ noun }`，讓它只定義一次（實作細節，§10）。
  - 直接寫的 enum 型別和名詞的 enum 一樣：值是帶 ID 的元素，寫傳輸值（照 Q5）；規則的 `then`、`deny.values`、`guards[].values` 存 enum 值的 ID，key 檢視寫傳輸值。
- **規則**：`{ id, key, title?, when?, then, why? }`，順序有意義（first）。規則和輸出各帶 ID 和 `key`（推得：D343「元素帶內部 ID 和 `key`」），`key` 的寫法和其他元素相同（`^[a-z][A-Za-z0-9]*$`），所以 `read@configuring` 這種寫法要改（C3）。`why` 是規則的理由，片段陣列（推得：11 §8〔共識：D343、D344〕「規則 ID、理由」留在 SpecDesk 的格式；spike 的表每條規則都有 `source`）；選填（實作細節）。
- **儲存格**：boolean 寫 `true`、`false`；enum 和 Lifecycle 欄寫值或狀態的 ID；數值寫單一的十進位字串，或區間 `{ "gt" | "gte": <下界>, "lt" | "lte": <上界> }`（一邊或兩邊）；以上都可以寫成陣列表示聯集。數值在格點上判斷：格點是欄的來源型別的 `10^-scale`（integer 是 1），沒寫 `min`、`max` 的一邊延伸到無限大（D326 第 2 點）。結構用物件、不用字串語法：實作細節（§10）。
- **不可能的組合**：`infeasible: [{ id, when, why }]`，`why` 必填（現況），理由留在 SpecDesk 的格式（D344 第 4 點）。
- **hit policy**：`unique`、`first`、`deny-overrides`；deny-overrides 另外寫 `deny: { output: <輸出 ID>, values: […] }`（D235、D326 第 3 點）。
- **guard 留在決策表裡**（推得：11:497 的「`guards` 在 SpecDesk 的決策表格式（D343）裡的寫法」；guard 指向 Lifecycle 的條件事件，是 D344 第 2 點不進 bedrock 的 SpecDesk 引用）：`guards: [{ event: <事件 ID>, output: <輸出 ID>, values: […] }]`，位置和現在相同；`event` 要是同一條 Rule 的 condition 錨點的事件（11 §7.3〔推得：D110、D250〕照舊）。guard 由 specdesk 用 bedrock 回傳的「輸出值的區域」判斷（§6.2）。
- **寫入時拒絕的清單**（O3；推得：11 §2〔共識：D250〕，資源本身看得出來）：
  - 形狀：不認得的欄位；缺 `id`、`key`、`inputs`、`outputs`、`hitPolicy`、`rules`；`inputs`、`outputs` 是空的；元素 ID 格式不對或重複；`key` 寫法不對、輸出或規則的 `key` 重複。
  - 欄：`source` 不是四種之一、ID 格式不對、兩個欄同一個來源、兩個欄的顯示名稱相同。
  - 規則和不可能的組合：`when` 的 key 不是這張表的欄、`then` 的 key 不是輸出或少了某個輸出、`infeasible[].why` 是空的；區間寫錯（同一邊寫了 `gt` 和 `gte`、兩邊都沒寫、下界大於上界、空陣列）。
  - hit policy：不是三種之一；deny-overrides 沒有 `deny`，或其他 policy 寫了 `deny`；`deny.output` 不是輸出。
  - guard：事件 ID 格式不對、不是這條 Rule 的 condition 錨點的事件（現況）、`output` 不是輸出。
  - 型別在這條 Rule 裡看得出來時的值：輸出直接寫型別時 `then`、`deny.values`、`guards[].values` 的值不合型別；欄的來源是同一條 Rule 的 Predicate 或公式時，儲存格的值不合型別。
  - 大小上限：欄、輸出、guard 各 64 個，規則、不可能的組合各 1,000 筆（沿用 P1-20）；組合數上限拿掉（推得：D326 第 2 點，方塊代數不列舉組合）。
- **validate 的 error**（推得：D110、21 §4，牽涉其他資源）：欄或輸出型別的來源不存在、種類不對（list 名詞、不是純量）；Lifecycle、member、狀態不存在；儲存格的值不在來源的 enum 或狀態裡、數值欄寫了非數值或非數值欄寫了區間、區間端點或單一值不在格點上。已刪除的來源只警告（D110、D257）。

### 2.4 例子表（O5、O9）

Scenario 的選填欄位 `examples`。key 檢視：

```json
"examples": {
  "inputs": ["items", "coupon", "paymentAmount", "paymentMethod"],
  "expects": ["shipping", "total", "paymentDecision.allowed"],
  "rows": [
    { "title": "免運門檻下：折扣後 999", "source": "requirement",
      "values": { "items": [{ "unitPrice": "999", "quantity": "1" }], "coupon": "0", "paymentAmount": "1079", "paymentMethod": "card" },
      "expect": { "shipping": "80", "total": "1079", "paymentDecision.allowed": true } }
  ]
}
```

存放的格式：

```json
"examples": {
  "inputs": [
    { "id": "<欄 ID：items>", "source": { "noun": "<名詞 ID：items>" } },
    { "id": "<欄 ID：coupon>", "source": { "noun": "<名詞 ID：coupon>" } }
  ],
  "expects": [
    { "id": "<欄 ID：shipping>", "source": { "formula": "<公式 ID：shipping>" } },
    { "id": "<欄 ID：allowed>", "source": { "output": "<輸出 ID：allowed>" } }
  ],
  "rows": [
    { "id": "<列 ID>", "title": "免運門檻下：折扣後 999", "source": "requirement",
      "values": { "<欄 ID：items>": [{ "<欄位 ID：unitPrice>": "999", "<欄位 ID：quantity>": "1" }], "<欄 ID：coupon>": "0" },
      "expect": { "<欄 ID：shipping>": "80", "<欄 ID：allowed>": true } }
  ]
}
```

- **欄**：輸入欄指向名詞（推得：D318「一列是一組綁到名詞的值」），Q1 選 (a) 時也可以指向 Lifecycle 的 member；預期欄指向公式、Predicate 或決策表的輸出（`{ output: <輸出 ID> }`）。欄是帶 ID 的元素、列以欄 ID 為 key：實作細節（§10；F-00 §3.5 的草案是直接用定義 ID，Lifecycle 欄和決策表的輸出用定義 ID 表達不了）。
- **列**：`{ id, title?, source, values, expect }`。
  - `id`：工具配發的 UUIDv7（D321 第 3 點）；呼叫端能不能帶 ID、整份取代時沒帶 `id` 的列怎麼對應、拿掉的列怎麼處理，見 Q3。
  - `title`：選填，一行。匯出的 Scenario 標題是 `<Scenario 的 title>（<列的 title>）`，沒有 `title` 時是 `<Scenario 的 title>（k/n）`（實作細節，§10）。
  - `source`：`requirement`（預期值照需求寫）或 `derived`（預期值是算出來的、或從別的規格推出來的）；必填還是有預設值見 Q3。
  - `values`：每個輸入欄都要有值。寫法照 `bedrock/expression` 的輸入（數值是十進位字串，boolean 是 boolean，enum 和 list 照 Q5）；也可以寫 `{ "fixture": <範例資料 ID> }`（D333）。
  - `expect`：可以只寫一部分預期欄。
- **寫入時拒絕**（推得：11 §2〔推得：D250、D318〕「例子表本身形狀的錯誤」）：欄重複、欄的 `source` 種類不對（輸入欄寫了公式、預期欄寫了名詞）、`rows` 是空的、列缺少某個輸入欄的值、`values` 或 `expect` 有不是欄的 key、`source` 不是兩種之一、元素 ID 重複或格式不對；Q3b 選 (i) 時有 `title` 的列在同一個 Scenario 裡重複；Q1 選 (a) 時同一個 Scenario 既有某份 Lifecycle 的 `eventPath`、又有那份 Lifecycle 的狀態欄；上限（欄 64 個、列 200 列，實作的上限）。
- **validate 的 error**（推得：D318、D110）：欄的來源不存在或種類不對；輸入超出名詞的範圍（D314、D318）；值的型別或 scale 不對、enum 值不屬於那個名詞；範例資料不存在或型別不是這個欄的名詞；Lifecycle、member 或狀態不存在。
- **Lifecycle 位置**：Q1。

### 2.5 值的佔位片段（O4）

- 步驟片段多一種 `{ "value": <例子表的欄 ID> }`，匯出時換成那一列的值。指向欄、不指向定義：實作細節（§10；欄已經涵蓋決策表的輸出和 Lifecycle 欄，不需要 F-00 §5.1 草案的 `output` 附加欄位）。
- **寫入時拒絕**（推得：11 §2〔共識：D250〕，步驟和例子表在同一個 Scenario）：Scenario 沒有例子表；欄 ID 不是這個例子表的欄；指向預期欄、但有列沒寫那個預期（匯出會缺值）。F-06 的 `semantic.step_value_not_supported` 拿掉。
- 只能指向欄，不能指向沒列在表裡的公式（推得：D328 第 3 點「預期值要從需求寫，不照抄算出來的值」：匯出的值會被產品測試當成預期）。
- 匯出的值的格式、MCP 的 `{{value:coupon}}`、`{{value:paymentDecision.allowed}}` 寫法：實作細節（§10）。

### 2.6 invariant 錨點連到 Predicate（O11）

```json
{ "lifecycleId": "<Lifecycle ID>", "state": "<狀態 ID：awaitingPayment>", "kind": "invariant", "predicate": "<Predicate ID：couponWithinSubtotal>" }
```

- 錨點加選填的 `predicate`，存 Predicate 的 ID，MCP 寫名稱；一筆錨點最多一個 Predicate（推得：D312 第 4 點「invariant 錨點可以連到一個 Predicate」、D324 第 2 點）。
- 寫入時拒絕：非 invariant 的錨點寫了 `predicate`、ID 格式不對（推得：D312 第 4 點只給 invariant、11 §2〔共識：D250〕）。validate 的 error：Predicate 不存在或不是 Predicate（D110）。

### 2.7 範例資料的 `noun`（O21）

```json
{ "name": "大額訂單的明細", "noun": "<名詞 ID：items>", "value": [{ "unitPrice": "20001", "quantity": "1" }] }
```

- 範例資料加選填的 `noun`，存名詞 ID；值不符合名詞、名詞不存在是 validate 的 error，擋 merge；名詞已刪除只警告（推得：D333 第 1 點、D324 第 2 點、D110）。
- `value` 照名詞產生的 JSON Schema 寫，欄位和 enum 值用 `key`、`value`（範例資料是資料，D333）。
- 名詞改了型別，以它當型別的範例資料受影響，開 `fixture` 分類的影響確認串（推得：D147、D330）。
- 例子列的 `{ "fixture": <ID> }`：範例資料的 `noun` 要是這個欄的名詞，否則 validate 的 error（推得：D333 第 1 點、D110）。

### 2.8 作者撰寫的性質（O10、O26、O31）

照 Q8 的建議，Rule 的 `expression.properties`，每個性質是 `{ id, key, title?, assume?, followUp?, holds }`。key 檢視：

```json
"properties": {
  "moreCouponNeverRaisesTotal": {
    "title": "折價券多 1 元，總額不會變多",
    "followUp": { "coupon": { "op": "add", "args": [{ "noun": "coupon" }, { "literal": { "type": "money", "currency": "TWD", "value": "1" } }] } },
    "holds": { "op": "lte", "args": [{ "formula": "total", "run": "followUp" }, { "formula": "total" }] }
  },
  "zeroCouponKeepsSubtotal": {
    "title": "沒用折價券時，折扣後金額等於小計",
    "assume": { "op": "eq", "args": [{ "noun": "coupon" }, { "literal": { "type": "money", "currency": "TWD", "value": "0" } }] },
    "holds": { "op": "eq", "args": [{ "formula": "discounted" }, { "formula": "subtotal" }] }
  }
}
```

- `assume`：來源輸入要滿足的 Predicate（選填）。`followUp`：第二組輸入，名詞 → 由來源輸入算出的新值（沒列的名詞照抄）；list 名詞可以用 `{ "op": "map", "set": { "<欄位>": <運算式> } }` 改每一筆的欄位。`holds`：要成立的 Predicate；`{ "run": "followUp" }` 讀第二組輸入的值，沒寫是來源輸入。
- 第一個性質其實不成立：小計 1000、折價券從 0 變 1 時，折扣後金額從 1000 變 999，運費從 0 變 80，總額從 1000 變成 1079。
- 性質不被引用，不進名稱空間，`key` 在這條 Rule 裡不重複（推得：D324 第 3 點只列名詞、公式、Predicate、決策表）。
- 反例是已知矛盾（推得：D276 對已知矛盾的定義「規格自己打架」：性質和公式都是規格）。

### 2.9 格式版本（C4）

- D332 寫「每個 `schemaVersion` 對應哪一版 bedrock 格式寫在 specdesk 的 schema 政策；格式改變就是 `schemaVersion` 改變」。D343 之後 Workspace 存的是 SpecDesk 自己的格式，而且 D343 寫明「bedrock 的格式演進不等於 Workspace 的 schema 改變」，兩句衝突，要修訂 D332（C4）。
- 第一次公開發佈前 `schemaVersion` 維持 1（D112；F-00 §8 的做法），W-03 不寫升級程式。

### 2.10 完整例子：訂單付款

用批次寫入的 key 檢視表示（24 §1），每一題照建議的選項。模型取自 spike，加上 owner 對 t8 的決定（結帳時就擋下）。為了讓決策表的 `total` 有下界，替 `total` 宣告了 `min: "0"`（spike 沒有）。只列有代表性的操作。

```json
{
  "operations": [
    { "op": "create", "kind": "noun", "data": { "key": "items", "title": "訂單明細", "definition": "單價和數量的清單，最多 100 筆。",
      "type": { "type": "list", "maxItems": 100, "fields": [
        { "key": "unitPrice", "title": "單價", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } },
        { "key": "quantity", "title": "數量", "type": { "type": "integer", "min": "1" } } ] } } },
    { "op": "create", "kind": "noun", "data": { "key": "coupon", "title": "折價券金額", "definition": "折價券面額。", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } } },
    { "op": "create", "kind": "noun", "data": { "key": "paymentAmount", "title": "付款金額", "definition": "顧客付款的金額。", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } } },
    { "op": "create", "kind": "noun", "data": { "key": "paymentMethod", "title": "付款方式", "definition": "信用卡或貨到付款。", "type": { "type": "enum", "values": [{ "value": "card", "title": "信用卡" }, { "value": "cashOnDelivery", "title": "貨到付款" }] } } },
    { "op": "create", "kind": "noun", "data": { "key": "paymentRejectReason", "title": "付款被拒絕的原因", "definition": "none 表示沒有被拒絕。", "type": { "type": "enum", "values": ["amountMismatch", "cashOnDeliveryLimit", "none"] } } },
    { "op": "create", "kind": "rule", "alias": "tmp:shipping", "place": { "last": true }, "data": { "parent": "tmp:order",
      "statement": "折扣後金額達 1000 元免運，否則運費 80 元。",
      "expression": { "formulas": { "shipping": { "title": "運費", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" },
        "expression": { "op": "if", "condition": { "op": "gte", "args": [{ "formula": "discounted" }, { "literal": { "type": "money", "currency": "TWD", "value": "1000" } }] },
          "then": { "literal": { "type": "money", "currency": "TWD", "value": "0" } }, "else": { "literal": { "type": "money", "currency": "TWD", "value": "80" } } } } } } } },
    { "op": "create", "kind": "rule", "alias": "tmp:couponLimit", "place": { "last": true }, "data": { "parent": "tmp:order",
      "statement": "結帳時折價券不能超過小計；超過時不能進到付款。",
      "expression": { "predicates": { "couponWithinSubtotal": { "predicate": { "op": "lte", "args": [{ "noun": "coupon" }, { "formula": "subtotal" }] } } } },
      "anchors": [
        { "lifecycleId": "tmp:payment", "event": "submit", "kind": "data" },
        { "lifecycleId": "tmp:payment", "state": "awaitingPayment", "kind": "invariant", "predicate": "couponWithinSubtotal" } ] } },
    { "op": "create", "kind": "scenario", "data": {
      "title": "付款被接受",
      "given": ["購物車明細 {{value:items}}，折價券 {{value:coupon}} 元"],
      "when": ["顧客用 {{value:paymentMethod}} 付款 {{value:paymentAmount}} 元"],
      "then": ["運費是 {{value:shipping}} 元，總額是 {{value:total}} 元", "付款被接受"],
      "demonstrates": ["tmp:shipping", "tmp:total", "tmp:paymentDecision"],
      "eventPath": { "lifecycleId": "tmp:payment", "events": ["submit", "paymentAccepted"] },
      "examples": {
        "inputs": ["items", "coupon", "paymentAmount", "paymentMethod"],
        "expects": ["shipping", "total", "paymentDecision.allowed"],
        "rows": [
          { "title": "免運門檻下：折扣後 999", "source": "requirement", "values": { "items": [{ "unitPrice": "999", "quantity": "1" }], "coupon": "0", "paymentAmount": "1079", "paymentMethod": "card" }, "expect": { "shipping": "80", "total": "1079", "paymentDecision.allowed": true } },
          { "title": "免運門檻：折扣後剛好 1000", "source": "requirement", "values": { "items": [{ "unitPrice": "500", "quantity": "2" }], "coupon": "0", "paymentAmount": "1000", "paymentMethod": "card" }, "expect": { "shipping": "0", "total": "1000", "paymentDecision.allowed": true } },
          { "title": "貨到付款上限：總額剛好 20000", "source": "requirement", "values": { "items": [{ "unitPrice": "20000", "quantity": "1" }], "coupon": "0", "paymentAmount": "20000", "paymentMethod": "cashOnDelivery" }, "expect": { "total": "20000", "paymentDecision.allowed": true } },
          { "title": "（故意的矛盾）折扣後剛好 1000 也收運費", "source": "requirement", "values": { "items": [{ "unitPrice": "500", "quantity": "2" }], "coupon": "0", "paymentAmount": "1080", "paymentMethod": "card" }, "expect": { "shipping": "80", "total": "1080", "paymentDecision.allowed": true } } ] } } },
    { "op": "create", "kind": "scenario", "data": {
      "title": "付款被拒絕",
      "given": ["購物車明細 {{value:items}}，折價券 0 元"],
      "when": ["顧客用 {{value:paymentMethod}} 付款 {{value:paymentAmount}} 元"],
      "then": ["付款被拒絕，原因是 {{value:paymentDecision.reason}}"],
      "demonstrates": ["tmp:paymentDecision"],
      "eventPath": { "lifecycleId": "tmp:payment", "events": ["submit", "paymentRejected"] },
      "examples": {
        "inputs": ["items", "coupon", "paymentAmount", "paymentMethod"],
        "expects": ["paymentDecision.allowed", "paymentDecision.reason"],
        "rows": [
          { "title": "付款金額不符", "source": "requirement", "values": { "items": [{ "unitPrice": "500", "quantity": "2" }], "coupon": "0", "paymentAmount": "900", "paymentMethod": "card" }, "expect": { "paymentDecision.allowed": false, "paymentDecision.reason": "amountMismatch" } },
          { "title": "貨到付款上限：總額 20001", "source": "requirement", "values": { "items": [{ "unitPrice": "20001", "quantity": "1" }], "coupon": "0", "paymentAmount": "20001", "paymentMethod": "cashOnDelivery" }, "expect": { "paymentDecision.allowed": false, "paymentDecision.reason": "cashOnDeliveryLimit" } } ] } } },
    { "op": "create", "kind": "scenario", "data": {
      "title": "折價券超過小計時不能結帳",
      "given": ["購物車明細 {{value:items}}，折價券 {{value:coupon}} 元"],
      "when": ["顧客結帳"],
      "then": ["結帳被擋下，訂單留在購物車"],
      "demonstrates": ["tmp:couponLimit"],
      "examples": {
        "inputs": ["items", "coupon", { "lifecycleId": "tmp:payment" }],
        "expects": ["couponWithinSubtotal"],
        "rows": [
          { "title": "折價券 300 元、小計 100 元", "source": "requirement", "values": { "items": [{ "unitPrice": "100", "quantity": "1" }], "coupon": "300", "payment": "draft" }, "expect": { "couponWithinSubtotal": false } } ] } } }
  ]
}
```

`tmp:order`、`tmp:payment`、`subtotal`、`discounted`、`total`、`amountMatchesTotal` 和 `paymentDecision`（§2.3）照同樣的寫法，這裡省略；`tmp:total` 的 Rule 另外寫了 §2.8 的兩個性質。最後一個 Scenario 的第三個輸入欄是根為 FSM 的 Lifecycle 的狀態欄（Q1 (a)），顯示名稱用根機器的 `key`（這裡假設是 `payment`）。預期的結果：

| 檢查 | 結果 |
| --- | --- |
| 結構 | 名稱都在名稱空間裡唯一，引用都解析得到；編譯後 `defineExpression`、決策表的 define 都通過 |
| 決策表 | 方塊代數：沒有缺口；三條規則都有決定的區域；`paymentAccepted` 在 `accept` 的區域產生，`paymentRejected` 在另外兩條的區域產生。層級「證明」 |
| 「付款被接受」前三列、「付款被拒絕」兩列 | 一致 |
| 「付款被接受」第四列 | `example.mismatch`（已知矛盾，來源 `requirement`，提示「例子照需求寫：先檢查公式或需求」）：`shipping` 預期 80、算出 0；`total` 預期 1080、算出 1000；`amountMatchesTotal` 因此是 false，決策落在 `mismatch`，`allowed` 和預期不同；決策產生 `paymentRejected`，Scenario 的路徑卻是 `paymentAccepted`（layer `lifecycle`） |
| 邊界覆蓋（資訊） | 免運門檻 `discounted ≥ 1000` 的兩側（999、1000）都有例子；貨到付款上限 `total > 20000` 的兩側（20000、20001）都有例子；`amountMatchesTotal` 的 `eq` 只有差 0、−100、+80 的例子，差 ±1 沒有；`couponWithinSubtotal`（`coupon ≤ subtotal`）的兩側（差 0、差 +1）都沒有例子，現有的列差 −999 以下或 +200。缺的都附建議的例子列 |
| invariant 錨點 `couponWithinSubtotal` | 「付款被接受」「付款被拒絕」的 6 列都經過 `awaitingPayment`（Q2a 的「經過就算」），Predicate 都成立；最後一個 Scenario 的列在 `draft`，不在範圍內。第四列的矛盾在 `shipping`、`total`、決策，不在 Predicate 和它的依賴（`coupon`、`subtotal`）上，照 Q2c 的建議不影響；另外 `awaitingPayment` 出現在衍生路徑上、沒有必要 assertion FAIL（D279 的第 1、3 個條件），層級「例子一致（6 列）」 |
| 作者撰寫的性質 `moreCouponNeverRaisesTotal` | 反例（已知矛盾）。縮小的結果依縮小的順序而定，`[{1000, 1}]`、`[{500, 2}]`、`[{250, 4}]` 都是局部最小（折價券都是 0 → 1）；附兩列建議的例子（預期值留空） |
| 自動性質 | `discounted`、`shipping`、`total` 宣告的範圍由區間分析證明；`subtotal` 對 `quantity` 單調不減（結構推得，證明） |

## 3. 檢查和證據

### 3.1 例子的求值流程

每一列（推得：D312 第 5 點的一致性檢查、D307「組合在 SpecDesk 做」）：

1. 綁定輸入：名詞的值，範例資料的引用換成值；狀態欄的狀態（Q1 (a)）。
2. 編譯：列用到的閉包（預期欄的定義、它們依賴的公式和 Predicate、決策表的輸入欄依賴的定義、invariant 錨點的 Predicate）編譯成一份 `bedrock/expression` 的定義，名稱用 ID 衍生的名稱（11 §2〔推得：D337、D343〕）。
3. 求值：公式和 Predicate；決策表用 bedrock 的 match，Lifecycle 欄的值來自狀態欄，或 `eventPath` 重放到該點的快照。
4. Lifecycle：Scenario 有 `eventPath` 時重放一次（同一個 Scenario 的列共用）。路徑上每個條件事件，如果有 condition Rule 的 guard，用那一刻的快照和這一列的值求那張表：決策結果要產生這個事件，否則 `example.mismatch`（layer `lifecycle`）。預期欄裡的決策表輸出用路徑走完後的快照。
5. 比對：預期和算出的值不同是 `example.mismatch`（D312 第 5 點）；輸入都在範圍內、結果超出宣告的範圍是 `formula.result_out_of_range`（D314）；求不出值（缺輸入、除以 0）是 `example.not_evaluable`（D312 第 5 點「公式求不出值是未完成」）；決策沒有規則處理是 `example.decision_gap`（D312 第 5 點的跨層缺口）。

### 3.2 「落在錨定處」和「例子表都成立」（O6）

- D312 第 4 點把 D279 的三個條件裡的第 2 個（「那份 Lifecycle 的檢查有完成」）換成「Predicate 在例子表上都成立，而且沒有已知矛盾」；第 1 個（錨定的事件或狀態出現在衍生路徑上）和第 3 個（沒有未豁免的必要 assertion FAIL）照舊適用（11 §6 的表）。
- D327 定了範圍：整個 Workspace 裡落在錨定處的例子列，加上 `demonstrates` 錨點所在 Rule 的 Scenario 裡、在那份 Lifecycle 上沒有位置的列；至少一列。
- 列的位置怎麼來是 Q1；「落在錨定處」怎麼判斷、求不出值的列怎麼算、「沒有已知矛盾」看哪些是 Q2 的三個小題。照建議時：列經過的每個快照都算落在那裡；依位置進來、求不出 Predicate 的列排除並列成資訊，依 `demonstrates` 進來的算未完成；只看 Predicate 和它的依賴上的已知矛盾。
- 列落在錨定處、Predicate 不成立是已知矛盾（D327 第 2 點，`example.invariant_violated`）。

### 3.3 證明層（D345 (1)–(3)，O27）

- **區間分析**：在格點上對運算式做區間的抽象解釋，每個公式、Predicate 都得到一個包住全部可能值的區間；`mul` 用區間乘法，`sum` 在 list 有 `maxItems` 時是筆數乘每筆的區間，`if` 取兩邊的聯集。sound：不會證錯，可能證不出（D345 第 1 點）。
- **線性整數算術的判定程序**：十進位乘上 `10^scale` 變成整數；`add`、`sub`、乘以常數、`min`、`max`、比較、線性條件的 `if`、除以常數加捨入在片段內。全稱的性質用「否定是否可滿足」判斷：不可滿足就證明，可滿足就給格點上的反例（D345 第 2 點）。演算法是實作細節。
- **有上限的展開**：list 宣告了 `maxItems` 時把 `sum`、`where` 展開成固定長度的情況；變數相乘（例如 `unitPrice × quantity`）不在片段內（D345 第 3 點）。
- **會試著證明的主張**（推得：D314、D347 第 1 點 (b)、第 2 點）：公式宣告的範圍；求值不會失敗（除數不為零）；作者撰寫的性質；if 分支走不走得到（存在性，抽樣的樣本也可以當見證）；結構上的單調性。決策表由方塊代數負責（§6.2）。
- **證不出、也沒有反例時**怎麼歸類是 Q7a；建議只標證據層級（例如「抽樣通過；證明：處理不了（非線性）」），不另外產生診斷。
- **放在哪裡**（推得：D345 寫明「可以放進 bedrock（例如 `bedrock/expression`、`bedrock/core`）」、D311 的 core 是內部、不公開）：公開的 API 在 `bedrock/expression`；格點、區間、有理數這些共用的工具放在內部的 core，`bedrock/decision` 的方塊代數也用。

### 3.4 property-based testing（D347，O10）

- **產生器**（推得：D347 第 1 點 (a)）：依名詞的型別、範圍、精度、幣別產生合法的輸入；數值偏向值域端點、比較門檻和決策表區間端點的兩側；enum 依序輪流；list 偏向 0 筆、1 筆、`maxItems` 筆。分布細節是實作細節。
- **自動推出的性質**（推得：D347 第 1 點 (b) 列的四種）和反例的歸類：
  1. 結果在宣告的範圍內：反例是已知矛盾（推得：D314）。
  2. 求值不失敗：除以 0 的反例是未完成（推得：D312 第 5 點「公式求不出值是未完成」）；位數超過上限是檢查沒有完成（推得：D276 對「檢查沒有完成」的定義「預算用完」）。捨入後的 scale 由 `defineExpression` 的型別檢查在定義時保證，不需要抽樣。
  3. 每個 if 分支走得到：證明走不到時歸哪一種是 Q7b；只是抽樣沒走到時列成資訊（抽樣沒走到不是證據，D312「抽樣通過」不是證明）。
  4. 結構上的單調性：用符號分析推得（sound），結果是「證明」層級的顯示；推得的性質不會有反例。
- **縮小**：找到反例後把數值往 0 或下界、list 往較短、enum 往第一個值縮，直到每個值都不能再縮還保持反例；決定性，結果依縮小的順序而定（§2.10 的三個局部最小）。
- **seed**（推得：D328 第 2 點「seed 由內容決定」、11 §2〔推得：D337、D343〕編譯名稱用 ID 衍生的名稱）：seed 是編譯後定義的 digest，改 `key` 不改變 seed 和結果。
- **結果的標示**（推得：D347 第 4 點）：證得出就標「證明」；否則抽樣，沒有反例標「抽樣通過」，不是依據的種類（D312）。
- **分工**（推得：D347 第 5 點）：產生器、自動性質、縮小和撰寫的性質的求值放在 `bedrock/expression`；性質和 Rule 的對應、反例轉成建議的例子列、診斷的歸類留在 specdesk。API 是實作細節。

### 3.5 邊界覆蓋（D328，O7）

D328 第 1 點定了它是資訊、不屬於四種；定義是實作細節，可以在 dogfood 時調整。建議：

- **邊界的位置**：一條 Rule 的公式和 Predicate 裡每一個至少一邊是數值的比較，和它的決策表數值欄的每個區間端點、單一值。
- **切換點**：令 d 是比較兩邊在這一列的差（格點 s 是兩邊 scale 較細的一個）。`gte`、`lt` 在 d = −s 和 d = 0 之間翻轉；`gt`、`lte` 在 d = 0 和 d = +s 之間；`eq`、`neq` 的切換點是 −s、0、+s。決策表的 `gt x` 是 x 和 x + s，`gte x` 是 x − s 和 x，依此類推。
- **涵蓋**：每個切換點都有一列落在上面。算列的範圍是整個 Workspace 裡求值時實際算到那個比較的列。
- 名詞和公式宣告的 `min`、`max` 列成「值域端點」，另外計數。
- 主張：「例子 N 列；門檻 k／n 兩側都有例子；值域端點 i／j」，缺的切換點附建議的例子列（§3.7）。

### 3.6 規格的 mutation 測試（D345 (4)，O8）

- **微調的種類**（推得：D345 第 4 點「常數、比較子（例如門檻 ±1、`≥` 改 `>`）」）：運算式裡的數值字面值 ±s；比較子 `gte`↔`gt`、`lte`↔`lt`；決策表數值儲存格的端點 ±s、開閉互換。一次只改一處。
- **抓到**：至少有一列在改過的規格上從一致變成矛盾。區間分析證明改了也不影響任何可能輸入的 mutant 排除，不算存活。
- **存活的 mutant**（「例子太弱」）歸資訊還是未完成：Q7c；建議資訊，附能分辨兩者的輸入當建議的例子列。
- 在讀取工具和 Workbench 按需計算、不放 validate、預算的數值：實作細節（§10）。
- **分工**（推得：D345「(1)–(4) 的分析是通用能力，照 D344 可以放進 bedrock … 『例子太弱』的提示是 SpecDesk 的概念」）：產生 mutant、對一組通用的測試向量判斷存活在 bedrock；把列轉成測試向量、提示在 specdesk。

### 3.7 來源標示和建議的例子列（D345 (5)、D347 (3)，O9、O12）

- **來源標示**：一致性檢查的矛盾附上這一列的 `source`；`requirement` 時提示「例子照需求寫：先檢查公式或需求本身」，`derived` 時提示「例子是推導的：先檢查例子」。不自動判定誰對，矛盾的歸屬不變（推得：D345 第 5 點）。欄位必填與否見 Q3d。
- **建議的例子列**：PBT 的反例、沒涵蓋的邊界、存活的 mutant 都產生同一種建議 `{ values, reason }`，輸入填好，預期留空（推得：D347 第 3 點「預期值留空，由人照需求填」）。
- **不儲存**（推得：D347 第 3 點的「建議」：人採用並填了預期之後才是規格內容）：建議跟著診斷或讀取結果回傳，Workbench 顯示。
- 這些提示本身歸哪一種：Q7。

### 3.8 D347、D328、D345 的關係

| 能力 | 檢驗什麼 | 輸入從哪裡來 | 結果的歸屬 | 放在哪裡 |
| --- | --- | --- | --- | --- |
| 例子表（D312、D318） | 規格和需求的數字一致 | 作者照需求寫 | 矛盾是已知矛盾 | specdesk |
| PBT（D347：D328 第 2 點的抽樣改成 PBT） | 規格內部一致（範圍、求值、撰寫的性質） | 產生器 | 依性質（§3.4） | 產生器和性質求值在 bedrock，對應在 specdesk |
| 證明（D345 (1)–(3)） | 同上，對全部輸入 | 不需要 | 證得出升級成「證明」 | bedrock |
| 邊界覆蓋（D328 第 1 點） | 例子有沒有站在門檻兩側 | 例子 | 資訊 | specdesk，比較位置來自 bedrock |
| 規格 mutation（D345 (4)） | 例子能不能分辨門檻 ±1 | 例子 | Q7c | mutant 在 bedrock，判斷和提示在 specdesk |

- PBT 和邊界覆蓋共用同一份「比較的位置」：PBT 用它偏向門檻取值，邊界覆蓋用它檢查例子。
- PBT 的樣本不是例子：沒有照需求寫的預期，不算進邊界覆蓋，也不產生例子的證據（D347「手寫的例子表仍是唯一把數字釘在需求上的東西」）。

### 3.9 診斷碼和歸屬（O13）

寫入時拒絕用 `semantic.*`；validate 和檢查用功能前綴（第二版 §3 的慣例）。診斷碼本身是實作細節，下表的「依據」欄是歸屬的依據。

| 診斷碼 | 層級或種類 | 內容 | 依據 |
| --- | --- | --- | --- |
| `semantic.noun_type_invalid`、`semantic.expression_invalid`、`semantic.decision_table_invalid`、`semantic.examples_invalid`、`semantic.step_value_invalid`、`semantic.anchor_predicate_kind`、`semantic.property_invalid` | 寫入時拒絕 | §2 各節的清單 | 推得：11 §2〔共識：D250〕 |
| `expression.reference_missing`、`expression.reference_kind`、`expression.composition_invalid`、`decision_table.source_missing`、`decision_table.source_kind`、`decision_table.cell_type`、`example.column_missing`、`example.column_kind`、`example.value_invalid`、`example.fixture_missing`、`example.fixture_type`、`fixture.noun_missing`、`fixture.value_mismatch`、`anchor.predicate_missing`、`anchor.predicate_kind` | validate error | 牽涉其他資源的引用和型別錯誤 | 推得：D110、21 §4、D333 |
| `example.input_out_of_range` | validate error | 輸入超出名詞的範圍 | D318 |
| `semantic.element_id_duplicate` | validate error | 同一個內嵌元素 ID 在兩個檔案 | 11 §2〔推得：D57、D321〕 |
| 上面引用類的 `*_deleted` | warning | 目標已軟刪除 | D110、D257 |
| `example.mismatch` | 已知矛盾 | 預期和算出不同，`layer` 是 `formula`、`predicate`、`decision`、`lifecycle` | D312 第 5 點 |
| `formula.result_out_of_range` | 已知矛盾 | 來自例子或 PBT 的反例 | D314 |
| `example.invariant_violated` | 已知矛盾 | 列落在錨定處、Predicate 不成立 | D327 第 2 點 |
| `property.counterexample` | 已知矛盾 | 作者撰寫的性質不成立 | 推得：D276 對已知矛盾的定義（規格自己打架） |
| `decision_table.contradiction` | 已知矛盾 | 照舊 | D265、D276 |
| `example.not_evaluable` | 未完成 | 預期求不出值；依 `demonstrates` 進範圍的列求不出 invariant 的 Predicate（Q2b） | D312 第 5 點；Q2b |
| `example.decision_gap` | 未完成 | 這一列的條件組合沒有規則處理 | D312 第 5 點 |
| `formula.evaluation_failure` | 未完成 | PBT 找到合法輸入讓公式除以 0 | D312 第 5 點 |
| `decision_table.gap`、`decision_table.unreachable_rule`、`decision_table.ineffective_rule` | 未完成 | 照舊 | D276 |
| `formula.branch_unreachable`、`property.vacuous` | Q7b（建議未完成） | 證明 if 分支走不到；`assume` 永遠不成立 | Q7b |
| `decision_table.check_incomplete`、`example.evaluation_incomplete`、`formula.sampling_incomplete`、`expression.limit` | 檢查沒有完成 | 預算用完 | D276 的定義、D312 第 5 點 |
| `formula.proof_incomplete` | Q7a（建議不產生） | 宣告的主張證不出也沒有反例 | Q7a |
| `example.weak` | Q7c（建議資訊） | 存活的 mutant | Q7c |
| `decision_table.overlap`（輸出相同）、`example.boundary_uncovered`、`formula.branch_not_sampled`、`example.invariant_out_of_scope` | 資訊 | 不屬於四種 | D276、D328 第 1 點、§3.4、Q2b |

- 已知矛盾、未完成、檢查沒有完成都不擋 merge（D265）；已知矛盾擋 G2，可以豁免（§4.3）。
- 建議性診斷的 `kind` 用現有的五個值（`src/domain/diagnostic-kinds.ts`：`unfinished`、`checkIncomplete`、`knownContradiction`、`coverageGap`、`information`）。

### 3.10 證據層級和檢查標示

- 每一項證據帶 `kind`（D264 的種類）、`level`（`structure`、`examples`、`sampled`、`proved`）、`claim`、`assumptions`（推得：D265「證據帶種類、主張和假設」、D306 的四層、D312「證據層級和依據種類分開標示」）。
- 決策表通過檢查器的依據層級是 `proved`（方塊代數在格點上精確），假設寫「欄各自獨立取值，不推論公式之間的關聯；可能多報缺口，不會漏報」。
- invariant 錨點連到 Predicate 時層級是 `examples`，不會是 `sampled`。理由：invariant 只在經過 guard 的狀態下成立（例如 `coupon ≤ subtotal` 在 `awaitingPayment` 成立，是因為不合規時進不了這個狀態），而模型不含資料（D263），隨機產生的輸入和「在這個狀態下的資料」連不起來，抽樣只會產生假的反例。主張寫列數，假設寫「例子的值在整條事件序列上視為不變」（Q2a）。
- 公式本身沒有依據的種類：證明和抽樣的結果是層級的顯示，Rule 要算有驗證依據，仍要 Scenario、決策表、invariant 錨點或人接受的其他依據（D264；D312「抽樣通過不是依據的種類」）。
- **檢查標示**新增一種來源（推得：11 §6〔共識：D250、D265〕「有機械檢查支撐的格子加上它」）：例子表的每一列在公式、決策表和 Lifecycle 上都一致時，標在這個 Scenario `demonstrates` 的 Rule 的 Scenario 格，寫「例子表 N 列在公式、決策表和 Lifecycle 上求值一致」。

### 3.11 預算（O16、O17）

數值是實作細節，實作時量測後調整；行為的依據寫在「超過時」欄。

| 項目 | 建議的數值 | 超過時 |
| --- | --- | --- |
| 一次編譯的定義 | `bedrock/expression` 的預設（節點 10,000、深度 64、位數 1,000） | `expression.limit`（檢查沒有完成）；編譯之前就用完時拒絕寫入（比照 11 §7.2〔推得：D250〕對 Lifecycle 的規則） |
| 例子表 | 每個 Scenario 最多 200 列；每一列求值 100,000 work | 寫入拒絕；求值超過是 `example.evaluation_incomplete` |
| validate 的求值總量 | 一次 validate 共用 20,000,000 work | 沒算到的部分是檢查沒有完成 |
| PBT | 每個性質 200 個樣本、縮小 500 步，共用上面的總量 | `formula.sampling_incomplete` |
| 證明 | 每個性質的分支定界節點 10,000、情況拆分 1,024 | 證不出（Q7a） |
| 方塊代數 | 工作集最多 100,000 個方塊 | 改用 solver 判斷有沒有缺口、矛盾，附一個見證（推得：D326 第 2 點「solver 只當交叉驗證和後援」）；solver 也超過預算時 `decision_table.check_incomplete`，已經得到的區域照列、標明不完整（D312 第 5 點） |
| 決策表的大小 | 欄、輸出、guard 各 64，規則、不可能的組合各 1,000 | 寫入拒絕 |
| 規格 mutation | 每條 Rule 200 個 mutant | 標「沒有跑完」 |

## 4. 引用、Impact、交接

### 4.1 結構性引用表（O22）

21 §2 的「F 之後的結構性引用」加上這些列（推得：D324 第 2 點、D333、D95；解析照 D110 和 21 §2〔推得：D110、D323〕的內嵌元素規則）：

| 來源 → 目標 | 存放位置 | 解析 |
| --- | --- | --- |
| 運算式的 `noun`、`formula`、`predicate`、`sum.list` → 名詞、公式、Predicate | Rule | 一般規則；種類不對是 error |
| 運算式的 `field`、enum 字面值 → 名詞的欄位、enum 值（Q5） | Rule | 兩層：名詞，加上裡面的元素 |
| 公式和輸出的 `type: { noun }` → 名詞 | Rule | 一般規則；不是純量名詞是 error |
| 決策表輸入欄的 `source` → 名詞、公式、Predicate | Rule | 一般規則；list 名詞是 error |
| 決策表輸入欄的 `source` → Lifecycle 的 member | Rule | 兩層（現況） |
| 決策表儲存格 → enum 值、Lifecycle 狀態 | Rule | 兩層 |
| `guards[].event` → 事件元素 | Rule | 現況 |
| invariant 錨點的 `predicate` → Predicate | Rule | 一般規則 |
| 性質的引用 → 名詞、公式、Predicate | Rule | 一般規則 |
| 例子表的欄 → 名詞、公式、Predicate、決策表的輸出、Lifecycle 的 member | Scenario | 一般規則；輸出和 member 是兩層 |
| 例子列的值 → enum 值、名詞的欄位、範例資料 | Scenario（列） | 兩層；範例資料是一般規則，型別不符是 error |
| 步驟的值佔位 → 例子表的欄 | Scenario | 同一個資源，寫入時檢查（§2.5） |
| 範例資料的 `noun` → 名詞 | 範例資料 | 一般規則 |

- 帶 ID 的內嵌元素（公式、Predicate、決策表、決策表的輸出、名詞的欄位和 enum 值、例子表的欄和列）都是衍生索引的節點，記下所在的資源；元素不在了就是不存在，所在的資源軟刪除了就是已刪除（21 §2〔推得：D110、D323〕）。

### 4.2 依賴圖和 Impact（O23）

- **依賴圖**（推得：D330「沿公式和決策的依賴遞移」）：節點是名詞、公式、Predicate、決策表、例子列；邊來自編譯後的 `getExpressionDependencies`、決策表輸入欄的來源和輸出的名詞型別、例子表的欄、invariant 錨點的 Predicate、性質的引用。整個 Workspace 一張圖，從衍生索引算，可以重建。
- **值的語意改變**（推得：D330 列的「名詞的型別、公式或 Predicate 的運算式和型別、決策表的規則」）：名詞的 `type`；公式或 Predicate 的運算式和型別；決策表的欄、輸出、規則、不可能的組合、hit policy、guard（都決定表的結果）。依賴它的定義、例子列和持有它們的節點都受影響。只改 `key`、`title`、statement、理由是說明文字，照 D147 只讓直接引用的一方受影響；只改 `notes`、順序、`derivedFrom` 不算（D254、D271）。
- **例子列還是 Scenario 是單位**：Q4。建議以列為單位：Impact 列出受影響的列和它的 Scenario，D149 和 D152 以列判斷，交接的 `pinned.resources` 每一列一筆 digest，Review 可以錨定 `{ node: <列 ID> }`；Scenario 本身的 digest 不含 `examples.rows`、含欄的清單。
- 決策表的修改另外附 `compareDecisionTables` 的行為差異，只是附加資訊，不縮小範圍（比照 D243 對 Lifecycle 行為差異的處理；第 1 階段的 Impact 還沒有行為差異的欄位，W-03e 先加上決策表這一種）。

### 4.3 豁免的綁定（O14、O30）

D329 定了內容（每個牽涉節點的 digest 加上矛盾的識別）；形狀照現有的歸檔格式（`src/platform/reviews/archive-format.ts` 的 Decision 帶 `seen.anchor`、`seen.digest`）和覆蓋計算的種類名稱（`coverage.ts` 的 `waive`、`accept_as_evidence`）：

```json
"decision": {
  "kind": "waive",
  "binds": [
    { "node": "<Scenario ID>", "row": "<列 ID>", "digest": "sha256:…" },
    { "node": "<Rule ID：shipping>", "digest": "sha256:…" }
  ],
  "finding": { "code": "example.mismatch", "node": "<Scenario ID>", "path": "/examples/rows/<列 ID>/expect/<欄 ID：shipping>" },
  "author": { … }, "body": "…", "recordedAt": "…", "seen": { … }
}
```

- `kind`：`waive`（豁免）或 `accept_as_evidence`（接受為驗證依據），D278 的兩種，名稱和 `coverage.ts` 相同。
- `binds`：每個牽涉的節點一筆；例子列寫 `node`（Scenario）加 `row`（照 Q4 的建議；選 Scenario 為單位時只寫 `node`）。Lifecycle 用行為投影的 digest（D323、D339）。
- `finding`（推得：D329、11 §6〔推得：D84、D265、D278〕）：
  - 牽涉多個節點時必填：診斷碼和位置，位置用 validate 那一層的元素 ID 位置，改 `key` 不改變（D353 的分界）。任何一個 digest 改變，或那個 `finding` 不再出現，豁免就失效（D329）。
  - 只綁一個節點時選填：沒寫時照 11 §6 的現行規則，一份豁免涵蓋那個 digest 下的全部已知矛盾（例如一個 Lifecycle `model` digest 下全部的必要 assertion FAIL，`coverage.ts` 的現況）；寫了就只涵蓋那一個。
  - `accept_as_evidence` 沒有 `finding`（它不是在豁免矛盾）。
- 這是永久格式（D329）；歸檔的 `ARCHIVE_FORMAT` 照現在的規則處理（發佈前維持 1）。

### 4.4 交接（O19、O20）

- **`constrains` 加進來的 Rule**（O19；推得：18 §2 展開規則第 1 步〔共識：D336〕把「`constrains` 指向它或它的 Rule 的 Rule」列為範圍內的項目）：它們和範圍內的其他 Rule 一樣沿結構性引用展開；它們所屬的 Feature 不在第 1 步的範圍裡，只列參照，不展開那個 Feature 的其他 Rule（F-00 的建議）。
- **定義怎麼展開**：Q9。建議沿依賴遞移展開定義本身（不展開持有它的 Rule 的其他內容），全部的 digest 列進 `pinned`。
- **新欄位**（草擬，照 Q9 的建議）：

  ```text
  nouns[]: { ref, key, title, definition, type?, jsonSchema? }          # digest 列進 pinned
  definitions[]: { ref, kind, key, title?, holder, text, dependencies[], analysis? }
                                                                          # kind 是 formula、predicate、decisionTable；text 是由結構產生的文字（D306）；
                                                                          # analysis 是值域、證明結果、決策表的區域
  items[] 的 Scenario: + examples: { columns[], rows[{ ref, title, source, values, expect, results, position }] }
  items[] 的 Rule: + evidence[]: { kind, level, claim, assumptions }
  readiness.blocking[]、advisory[]: + finding { code, node, path }, waiver?
  ```

- **假設說明**加上三條（推得：D263 的固定假設說明的做法、D312、D265）：決策表的欄各自獨立取值；「抽樣通過」不是證明；例子的值在整條事件序列上視為不變。
- **結構化內容是權威**的說明擴大到公式、Predicate、決策表和例子表（推得：11 §2〔推得：D261、D312〕）。
- **Rule 搬進搬出範圍**（推得：18 §2.1〔推得：D281、D254、D321〕「要比對展開的節點清單才看得出來」）：`pinned` 另外記展開後的節點清單，讀取時節點清單不同也標成過期。
- 狀態欄（Q1 (a)）引用的 Lifecycle 和 `eventPath` 一樣加進 `lifecycles[]`（推得：18 §2.1〔共識：D250〕「範圍內的 Scenario 帶 `eventPath` 時，加上那個 Lifecycle」的同一個理由：結構性引用指向 Lifecycle）。

## 5. MCP 和 HTTP（O24）

工具名稱和參數照 24 §1 在實作時決定。

- **批次寫入**（`write_semantic_nodes`）：名詞的 `type`；Rule 的 `expression`（含 `properties`）、`decisionTable`（含 `guards`）；錨點的 `predicate`；Scenario 的 `examples`；步驟的 `{{value:}}`。名詞和決策表元素的 key 檢視照 D342 第 1 點；例子列照 Q3。範例資料的 `noun` 走範例資料的工具。
- **試算**（推得：D328 第 3 點）：在變更集上對給定的輸入算公式、Predicate 和決策表，不寫入；工具說明寫明預期值要從需求寫。
- **查名稱**：依前綴或種類列出名稱、種類、型別摘要、持有它的節點、被引用的次數，只列沒刪除的定義（D341）；24:65 提到這個工具，名稱和參數是實作細節。
- **讀取**：`get_semantic_node` 對 Rule 附上編譯後的依賴、由結構產生的文字（D306「審查時從結構產生文字」）、值域、證明和抽樣的結果、決策表的區域；對 Scenario 附上每一列的求值結果、位置、邊界、建議的例子列；名詞附上 JSON Schema 和被誰引用。
- **Gherkin 匯出**（HTTP，D59）：例子表每一列一個 Scenario，`@spec:id:<列 ID>`、`@spec:examples:<Scenario ID>`（11 §2〔共識：D321〕），加上 `@spec:demonstrates:`。
- **權限**（D130、D243）：結構化內文都屬於 `semantic`；範例資料仍是 `fixture`。

## 6. bedrock 和 specdesk 的分工

### 6.1 編譯器的位置（O15）

- **決策表和 expression 的編譯器都放在 specdesk**（推得：D343「編譯器放在哪裡照 D325 依內聚判斷」；D344 第 2 點「SpecDesk 節點的 ID 和引用、說明文字…不放進 bedrock」、第 3 點「要用 SpecDesk 的詞彙才說得清楚，就留在 SpecDesk」）。編譯器讀的是 SpecDesk 的格式：節點和定義的 ID、Lifecycle 元素、理由文字、guard；Lifecycle 的編譯器已經照同樣的理由放在 specdesk（11 §7.2〔推得：D325、D337〕）。
- 編譯的結果是完全具體的 bedrock 輸入（W1）：名詞型別內嵌、Predicate 欄是 boolean、公式欄是公式宣告的型別、Lifecycle 欄是以狀態的 ID 衍生名稱為值的 enum、名稱一律是 ID 衍生的名稱。所以 bedrock 的決策表格式不需要第二版 §6 的 `external` 值域。

### 6.2 bedrock 的新 API（O27）

草擬，實作時可以調整；公開 API 和文件都不提 SpecDesk（D344）：

- **core（內部）**：純量型別（含 enum、list 的欄位）、格點和區間、精確有理數（D326 第 5 點、D311）。
- **`bedrock/expression`**：只檢查形狀的入口；格式版本；由型別產生 JSON Schema；列出比較的位置、求值時回傳比較兩邊的值；值域分析；`proveExpression`（證明、反例、沒有完成和原因）；PBT、縮小、撰寫的性質（照 Q8）；產生運算式的 mutant。
- **`bedrock/decision`**：decimal、money 的值域（D326 第 5 點，既有 `number`、`integer` 不變）；決策表的格式（輸入、輸出、hit policy、規則、不可能的組合，不帶理由，D344 第 4 點）和版本；`defineDecisionTable`；`matchDecisionTable`；`analyzeDecisionTable`（缺口、重疊、矛盾、到不了、不會生效、每條規則和每個輸出值的區域，接受額外排除的區域，給 P1-33）；`compareDecisionTables`；產生決策表的 mutant。

### 6.3 verdifold、merifold 和 expression（O29）

推得：D305（decision「保留既有的 First Match 和可分析性要求」）、D307（merifold「事件只用名稱或 ID 引用契約、不求值」）、D326 第 5 點（純量型別統一放在 core）、26 §7.1（「不放寬 Verdifold 現有的驗證契約」）。

- decision 不改用 expression 的運算式：分工維持「expression 算值、decision 選結果」；決策表的儲存格只做比對，數值的來源是 expression 算出來的值，由 specdesk 組合。把算術搬進 decision 會讓 solver 失去現在能證明的片段。共用的是 core 的純量型別、十進位和格點。
- lifecycle 不依賴 expression。
- 26 §8.2 的「還沒決定的部分」可以劃掉，附上這兩點。

## 7. 給 owner 的問題（True Decision）

每一題的第一個選項是建議。題目之間的關係：Q1 決定列的位置怎麼來，Q2 用它判斷 invariant 的範圍；Q3、Q4 都和例子列的身分有關，其餘各自獨立。

### Q1 例子列在 Lifecycle 上的位置怎麼寫

- **背景**：例子列要知道自己在 Lifecycle 的哪裡，才能檢查「決策產生的條件事件」和 Scenario 走的路徑是否一致，也才能判斷 invariant 錨點的範圍（D327）。現在 Scenario 有選填的事件路徑 `eventPath`（不能是空的），列沒有自己的位置。訂單付款 spike 的做法是：路徑固定，條件事件由決策結果決定，每一列寫預期的最終狀態（`compose.mjs` 第 64–71 行、`examples.json` 的 `state`）。
- **選項**：
  - **(a) Scenario 的路徑，加上狀態欄**（建議）：同一個 Scenario 的列共用路徑；另外允許輸入欄指向 Lifecycle 的 member，列直接寫那個 member 的狀態；同一份 Lifecycle 在一個 Scenario 裡只能用其中一種。好處：權限表和「停在某個狀態」的例子寫得自然，路徑的意思不變。代價：要擴充 D318 的「一列是一組綁到名詞的值」；結果不同的列要分成不同的 Scenario。
  - (b) 只用 Scenario 的路徑。好處：最簡單，照 D318 的字面。代價：權限表要為每種狀態組合寫一個 Scenario 和路徑；t8 這種停在初始狀態的例子沒有位置。
  - (c) 每一列可以有自己的事件序列（第二版的草案），沒寫時用 Scenario 的路徑。好處：結果不同的列可以放在同一張表。代價：列的路徑可能和步驟敘述不同；列裡的條件事件和決策結果重複寫；空的路徑要另開例外。
  - (d) spike 的做法：Scenario 的路徑裡受 guard 控制的條件事件，每一列改用決策結果產生的那一個；每一列可以寫預期的最終狀態，和算出來的狀態比對。好處：結果不同的列放同一張表，條件事件不重複寫；預期狀態是照需求寫的數字。代價：`eventPath` 在有例子表時的意思改變（要修訂 11 §7.5 的手寫 Scenario 重放），沒有 guard 的條件事件決定不了；權限表仍然要寫路徑。
  - (e) 狀態欄當路徑的起點：列先放到狀態欄寫的狀態，再從那裡走 Scenario 的路徑。好處：可以表達「已在等待付款、再被拒絕一次」。代價：起點只寫了部分 member，其他 member 要另外假設；起點可能是走不到的狀態（例如 `setup = configuring` 而 `cred = failed`），要另外檢查可達。
- **具體例子**：

  | 例子 | (a) | (b) | (c) | (d) | (e) |
  | --- | --- | --- | --- | --- | --- |
  | 訂單付款：有的列被接受、有的被拒絕 | 兩個 Scenario：「付款被接受」路徑 `submit, paymentAccepted`，「付款被拒絕」路徑 `submit, paymentRejected` | 同 (a) | 一個 Scenario，被拒絕的列寫 `"events": ["submit", "paymentRejected"]` | 一個 Scenario，路徑 `submit, paymentAccepted`，被拒絕的列由決策改走 `paymentRejected`；列寫預期狀態 `paid` 或 `awaitingPayment` | 同 (a)，或從 `awaitingPayment` 起各走一個條件事件 |
  | 權限表：「已封存的專案不能 merge」 | 一個 Scenario，欄 `operation`、`setup`、`cred`、`arch`，列直接寫狀態 | 每一種狀態組合一個 Scenario，各寫走到那裡的路徑 | 每一列寫走到那裡的路徑 | 同 (b) | 同 (a)（不寫路徑） |
  | t8：折價券超過小計，訂單停在購物車 | 狀態欄寫 `draft`，不在 `awaitingPayment` 的 invariant 範圍內 | 列沒有位置，依 `demonstrates` 進了 `couponLimit` 的 invariant 範圍；它的 Predicate 是 false，`couponLimit` 的依據因此失效，但這一列正是在示範「被擋下」 | `"events": []`，要放寬「路徑不能是空的」 | 路徑 `submit`、預期狀態 `draft`；模型裡 `submit` 沒有條件，算出 `awaitingPayment`，報矛盾（模型沒有寫出「擋下」，作者要把結帳改成條件事件，或不寫預期狀態） | 狀態欄寫 `draft`、不寫路徑，同 (a) |

  權限表的 (a) 寫法（`project-state-ops` 的四個條件都要有值，少了 `cred` 這張表就求不出結果，照 §3.1 是未完成）：

  ```json
  "examples": {
    "inputs": ["projectOperation",
      { "lifecycleId": "<Lifecycle ID：project>", "member": ["setup"] },
      { "lifecycleId": "<Lifecycle ID：project>", "member": ["cred"] },
      { "lifecycleId": "<Lifecycle ID：project>", "member": ["arch"] }],
    "expects": ["projectAccess.allowed"],
    "rows": [
      { "title": "已封存的專案不能 merge", "source": "requirement",
        "values": { "projectOperation": "mergeChangeSet", "setup": "normal", "cred": "valid", "arch": "archived" },
        "expect": { "projectAccess.allowed": "no" } }
    ]
  }
  ```

- **推薦 (a)**：specdesk 自己的規格最常見的結構化內容是 D262 的權限表，(a) 寫得最自然；路徑的意思和 11 §7.5 相同，實作最單純。(d) 的「每一列寫預期狀態、條件事件由決策產生」是真的優點，但它改變 `eventPath` 的意思；之後需要時可以用新的欄位加上，不改 (a) 的資料。會推翻的證據：dogfood 時常常要把結果不同的列拆成多個 Scenario，而且拆了之後讀不懂。
- **影響**：W-03f（例子表的欄和求值）、W-03g1（invariant 的範圍）、W-03h3（交接的 `lifecycles[]`）、W-03i2（例子表畫面）。

### Q2 「例子表都成立」怎麼判斷（三個小題）

- **背景**：invariant 錨點連到 Predicate 時，D312 第 4 點把 D279 的第 2 個條件換成「Predicate 在例子表上都成立，而且沒有已知矛盾」，第 1 個（錨定處出現在衍生路徑上）和第 3 個（沒有未豁免的必要 assertion FAIL）照舊。D327 定了範圍是「落在錨定處的列，加上 `demonstrates` 進來、沒有位置的列」，至少一列。下面三件事沒有定。共同的例子：`couponLimit` 的 invariant 錨點是「在 `awaitingPayment` 時，`coupon ≤ subtotal`」（Predicate `couponWithinSubtotal`）。

#### Q2a 「落在錨定處」看經過的狀態，還是最後的狀態

- 例子：「付款被接受」的列走 `draft → awaitingPayment → paid`。
- **(i) 經過就算**（建議）：列經過的每個快照都算，這一列在 `awaitingPayment` 的範圍內；事件錨點看路徑有沒有那個事件。好處：範圍大，被接受和被拒絕的 6 列都在檢驗這個 invariant。代價：假設一列的值在整條路徑上不變（模型不含資料，D263），要寫進證據的假設。
- (ii) 只看最後（預期）的狀態：這一列停在 `paid`，不在範圍內；只有被拒絕、停在 `awaitingPayment` 的 2 列算。11:205 的原文提到「預期狀態」，spike 的列也帶最終狀態 `state`。好處：不需要「值不變」的假設。代價：範圍小，常常只剩路徑剛好停在錨定處的列，可能是空的（第二版 §11 的風險）。
- **推薦 (i)**：模型沒有改變資料的轉換，一列的值就是它經過每個狀態時的值；(ii) 會讓大部分 invariant 的範圍只剩少數列。

#### Q2b 範圍裡求不出 Predicate 的列怎麼算

- 例子：一個示範「付款方式只能是信用卡或貨到付款」的 Scenario，列只綁 `paymentMethod`，路徑經過 `awaitingPayment`，沒有綁 `items`、`coupon`，算不出 `couponWithinSubtotal`。
- **(i) 依位置進來的排除並列成資訊，依 `demonstrates` 進來的算未完成**（建議）。好處：沒綁的列沒有說任何關於 Predicate 的事，不被迫綁不相關的名詞；作者宣告示範這條 Rule 的列才要求寫完整。代價：一條規則裡有兩種處理。
- (ii) 兩種都算未完成。好處：最保守。代價：每個經過 `awaitingPayment` 的例子都要綁 `items`、`coupon`，否則 `couponLimit` 的依據失效。
- (iii) 對沒綁的名詞做全稱檢查（證明或抽樣「所有 `items`、`coupon` 都成立」）。好處：不排除任何列。代價：invariant 只在經過 guard 的狀態下成立，全稱檢查會找到假的反例（隨便一個折價券大於小計的輸入），報出不存在的矛盾。
- (iv) 兩種都排除。好處：最寬鬆。代價：作者可以宣告 `demonstrates` 卻不綁名詞，範圍默默變小。
- **推薦 (i)**。

#### Q2c 「沒有已知矛盾」看哪些矛盾

- 例子：§2.10「付款被接受」的第四列有 `example.mismatch`，錯在 `shipping`、`total` 和決策；`couponWithinSubtotal` 只依賴 `coupon` 和 `subtotal`。
- **(i) 只看 Predicate 和它的依賴（公式、名詞）上的已知矛盾**（建議），不論矛盾來自範圍內的列、PBT 或範圍檢查。第四列的矛盾不影響，依據成立。好處：一個例子寫錯了運費，不會讓另一條規則的依據失效。代價：一列有矛盾時，它的其他值也可能有問題，這個讀法不管。
- (ii) 範圍內的列上任何已知矛盾。第四列讓 `couponLimit` 的依據失效，直到修好或豁免。好處：保守。代價：不相關的規則互相牽連，寫錯一個例子會讓多條規則同時失去依據。
- (iii) (ii) 再加上錨點所在 Rule 的任何已知矛盾（第二版的寫法）。好處和代價同 (ii)，牽連更大。
- **推薦 (i)**。
- **影響**：W-03g1（範圍和依據）、W-03h3（交接的證據）、W-03i2。

### Q3 例子列的身分和欄位（四個小題）

- **背景**：D321 第 3 點定了每一列是 Scenario 的內嵌節點，ID 由工具配發 UUIDv7，匯出時是那個 Scenario 的 `@spec:id:`。產品測試、交接的 pin、Review 的錨點和豁免都可能指向列的 ID，所以 ID 怎麼保持穩定、拿掉的列怎麼處理要定下來。D352 讓 Lifecycle 的元素可以帶回原本的 ID，但它只講 Lifecycle。

#### Q3a 呼叫端能不能帶列的 ID

- 例子：變更集衝突時，作者把自己版本的 Scenario 整份寫回（D230），裡面的列帶著讀到的 ID，但目標版本已經拿掉了其中一列。
- **(i) 接受格式正確、Workspace 裡沒有別的元素用的 UUIDv7**（建議；比照 D352 的理由）。那一列帶原 ID 回來，`@spec:id:` 和 Review 錨點都接得上。代價：要另外檢查 ID 沒被別處使用。
- (ii) 只由工具配發（D321 第 3 點的字面）。那一列被當成新列、換新 ID，產品測試的追溯斷掉。好處：規則最簡單。

#### Q3b 整份取代時沒帶 `id` 的列怎麼對應

- 例子：Agent 依自己的草稿重寫一張 7 列的表，忘了帶 `id`。
- **(i) 依 `title` 對應**（建議；比照 D342 第 1 點「沒有 `id` 就沿用同範圍裡同 `key` 的元素」）：同一個 Scenario 裡 `title` 相同的列沿用 ID；有 `title` 的列在同一個 Scenario 裡不能重複；沒有 `title` 也沒有 `id` 的是新列。好處：常見的重寫不會斷掉追溯。代價：改了 `title` 又沒帶 `id` 時還是會換 ID。
- (ii) 一律是新列：7 列全部換 ID，產品測試的 `@spec:id:`、交接的 pin、Review 錨點和綁定在列上的豁免都斷掉，回應裡只附提示。好處：規則最簡單。
- (iii) 拒絕會讓既有的列全部換 ID 的寫入，要求帶 `id` 或明寫要整批重建。好處：不會意外斷掉。代價：多一個參數，Agent 要多一次往返。

#### Q3c 拿掉的列怎麼處理

- 例子：「免運門檻下」這一列上有一串開著的 Review 留言，作者把列拿掉。
- **(i) 硬刪除**（建議）：拿掉就是刪除；指向它的引用照 21 §2〔推得：D110、D323〕的內嵌元素規則算不存在；Review 留言串的錨點解析不到，照 27 §4 第 7 點「錨點解析不到的歸檔」比照軟刪除處理；要復原就帶原 ID 加回（需要 Q3a 選 (i)）。好處：檔案只有現有的列，和 Lifecycle 元素的做法相同。代價：被刪的列上的留言串顯示「列已刪除」；D73「內容被軟刪除後錨點仍然解析得到」對列不成立。
- (ii) 軟刪除：列帶刪除標記留在檔案裡（D321 之前內嵌 Rule 的做法，D252），錨點照樣解析得到。好處：復原和錨點都簡單。代價：整份取代時要保留已刪除的列，D255、`semantic.embedded_node_omitted` 那一類規則會回來。

#### Q3d `source` 必填還是有預設值

- 例子：Agent 一次寫 7 列，沒有想到來源。
- **(i) 必填、沒有預設值**（建議；D345 第 5 點「例子列標明來源」，D323 讓 assertion 的 `necessary` 必填是同樣的理由）。好處：每一列的來源都是作者明確寫的。代價：每一列多一個欄位。
- (ii) 選填，預設 `requirement`。代價：預期值其實是用試算工具算的列也被當成可信的一邊，矛盾時的提示指錯方向。
- (iii) 選填，沒寫就是「不知道」，矛盾時不給提示。
- **推薦**：Q3a (i)、Q3b (i)、Q3c (i)、Q3d (i)。
- **影響**：W-03f（例子表的寫入）、W-03h1、W-03h2（pin、豁免）。

### Q4 Impact、pin、影響確認和 Review 以例子列還是 Scenario 為單位

- **背景**：D330 說值的語意改變時，「依賴它的…例子列和持有它們的節點都受影響」，21:140 留下「例子列以列還是 Scenario 為單位」。D247 曾經讓內嵌的 Rule 以節點為單位，理由是改了一條 Rule 不該讓同一個 Feature 的其他 Rule 免除影響確認；D321 之後 Rule 自己是資源，而例子列仍是內嵌的。
- **具體例子**：改了免運門檻；「付款被接受」有 7 列，其中 4 列預期了 `shipping` 或 `total`；這個變更集同時改了第 1 列。
- **選項**：
  - **(a) 以列為單位**（建議）：Impact 列出那個 Scenario 和受影響的 4 列；第 1 列算「這個變更集也改到它」（D149），另外 3 列要開影響確認串；交接每一列一筆 digest，只有改到的列讓交接過期；Review 可以錨定在列上。好處：精確，和 D247 的理由一致。代價：影響確認串、pin、Review 錨點都要能表達「Scenario 加列」。
  - (b) 以 Scenario 為單位：Impact 列出 Scenario，受影響的列只當附加資訊；改了第 1 列，整個 Scenario 算改到，另外 3 列不需要確認；任何一列改了，整個 Scenario 的交接過期。好處：沿用現有以資源為單位的機制。代價：改一列就免除其他列的影響確認，正是 D247 當初要避免的情況。
  - (c) 混合：Impact 和 pin 以列為單位，影響確認和 Review 以 Scenario 為單位。好處：交接精確、確認串的機制不用改。代價：確認的範圍和 Impact 不一致，第 1 列改了照樣免除另外 3 列的確認。
- **推薦 (a)**：第二版 Q8 讓列成為內嵌節點的理由就是 Review、交接的 pin、Impact 都能以列為單位（owner 選了那一題，D321 第 3 點）。
- **影響**：W-03f（Impact、digest）、W-03h1（pin）、W-03h2（豁免綁定）、P1-14 已有的影響確認串（要能列「Scenario 加列」）。

### Q5 名詞的欄位和 enum 值怎麼寫（三個小題）

- **背景**：list 名詞有欄位（例如明細的 `unitPrice`），enum 名詞有值（例如 `card`）。公式、決策表的儲存格、例子列都會引用它們。D324 第 2 點讓公式、Predicate、例子表的引用存內部 ID、名稱可以直接改，但它講的是「定義」，沒有說欄位和 enum 值。D340 規定名詞的 `key` 是小寫開頭的 camelCase，也只管名詞本身。

#### Q5a 欄位和 enum 值有沒有自己的 ID

- 例子：把 enum 值 `cashOnDelivery` 改名成 `cod`；它出現在 1 個決策表儲存格、3 個例子列、1 個公式字面值、2 份範例資料。
- **(i) 帶 ID 的元素，引用存 ID**（建議）：只改名詞；儲存格、例子列、公式跟著；範例資料是資料，寫的是舊字串，變成 validate 的 error（資料契約確實改了）。好處：和 Lifecycle 的狀態、D324 的做法一致，改名不用逐一改寫。代價：MCP 的 key 檢視要多換一層，格式比較重。
- (ii) 存字串：要改名詞、1 個儲存格、3 列、1 個字面值，漏改的每一處都是 validate 的 error、擋 merge，範例資料一樣要改。好處：格式簡單，存的就是看到的。代價：改名要逐一改寫引用（D324 拿掉「名稱就是契約」想避免的事）。

#### Q5b enum 值寫成什麼

- 例子：API 回傳的訂單狀態是 `IN_PROGRESS`、`PAID`。
- **(i) 一個傳輸值 `value`**（建議）：任意不空的一行字串，例如 `{ "value": "IN_PROGRESS", "title": "處理中" }`；MCP、儲存格的 key 檢視、JSON Schema 都用它。好處：一個值只有一個名字，和 API 實際送的一樣。代價：值可能不是識別名稱的樣子，MCP 的字串寫法要允許任意字串。
- (ii) 識別用的 `key`（camelCase）加傳輸值 `value`：`{ "key": "inProgress", "value": "IN_PROGRESS" }`；MCP 寫 `inProgress`，JSON Schema 寫 `IN_PROGRESS`。好處：MCP 的寫法統一是識別名稱。代價：同一個值有兩個名字。
- (iii) 只有 camelCase 的 `key`，傳輸值就是 `key`：`IN_PROGRESS` 寫不出來，API 的契約和規格對不上。

#### Q5c 欄位的 `key` 寫法

- 例子：API 的欄位是 `unit_price`。
- **(i) 和名詞的 `key` 相同（camelCase）**（建議）：寫成 `unitPrice`。好處：D340 已經讓名詞的 `key` 成為 JSON Schema 的欄位名，同一份 schema 的命名一致。代價：snake_case 的 API 要在第 4 階段的 API 層另外對應（D333 第 2 點：API 自己的設定放在引用名詞的那一層）。
- (ii) 允許 JSON 欄位名的寫法（例如 `unit_price`）。好處：直接對上 API。代價：同一份 schema 裡名詞是 camelCase、欄位是 snake_case。
- **推薦**：Q5a (i)、Q5b (i)、Q5c (i)。直接寫在公式和輸出上的 enum 型別用同一種寫法。
- **影響**：W-03b1（core 的型別）、W-03d（名詞的 `type`）、W-03e（儲存格）、W-03f（例子列的值）、C3（fixture 改寫）。

### Q6 名詞型別要不要有「單位」

- **背景**：D321 第 2 點寫名詞「可以帶型別（D306 的欄位、型別、單位、範圍、精度、列舉）」，11:40 的草案寫「照 `bedrock/expression` 的型別」，而 `bedrock/expression` 只有 money 的幣別，沒有一般的單位。
- **具體例子**：運費依重量計算，`parcelWeight`（公斤）、`packagingWeight`（公克）、`feePerKg`（每公斤的運費）。

  | 選項 | `parcelWeight + packagingWeight`（公斤加公克，寫錯了） | `parcelWeight × feePerKg`（應該合法） | 由名詞產生的 JSON Schema |
  | --- | --- | --- | --- |
  | (a) `{ "type": "decimal", "scale": 3, "min": "0" }`，單位寫在 `definition` | 型別檢查通過；要靠照需求寫的例子才抓得到 | 合法（decimal × money） | 沒有單位 |
  | (b) `"unit": "kg"`、`"unit": "g"`；加減、比較、`min`、`max` 要同單位，乘除的結果不帶單位 | `UNIT_MISMATCH` | 合法，結果是 money（重量的單位在乘法後拿掉） | `x-bedrock-unit: "kg"` |
  | (c) `"unit": { "kg": 1 }`；`feePerKg` 是 `{ "type": "money", "currency": "TWD", "scale": 0, "unit": { "kg": -1 } }` | `UNIT_MISMATCH`；換算要寫帶單位的字面值 | 合法，結果是 TWD，單位相消 | `x-bedrock-unit` |
  | (d) `"unit": "kg"` 只標註、不檢查 | 型別檢查通過 | 合法 | `x-unit: "kg"` |

- **選項**：
  - **(a) W-03 只支援 money 的幣別，一般的單位之後再加**（建議）。好處：沒有新的型別規則；之後加上選填的 `unit` 是相容的擴充，既有的名詞照樣有效。代價：D321 第 2 點的「單位」暫時只涵蓋幣別。
  - (b) 單位標籤，加減、比較要同單位，乘除的結果不帶單位。好處：便宜，抓得到最常見的「公斤加公克」，不擋合法的費率計算。代價：乘除之後單位資訊就沒了，「每公斤」和「每公克」的費率弄混抓不到。
  - (c) 量綱分析。好處：有單位時正確的終態。代價：型別檢查要加單位的代數、帶單位的字面值、MCP 的單位字串（例如 `TWD/kg`）解析，換算和單位的命名要另外約定。
  - (d) 只標註、不檢查。好處：幾乎沒有成本，JSON Schema 帶得出單位。代價：看起來像有檢查，其實沒有。
- **推薦 (a)**：訂單付款和 specdesk 自己的規格（大小上限、次數、天數多半只做比較，不跨單位計算）目前沒有用例；延後不會讓之後的資料要轉換。owner 要在 W-03 就檢查單位時，建議 (b)；要做完整的終態時選 (c)。會推翻的證據：dogfood 的規格出現跨單位的計算，或例子常抓到單位寫錯。
- **影響**：W-03b1（core 的型別）、W-03d（名詞的 `type`）；選 (a) 時要記一條決定，一般單位列進 backlog §11。
- **owner 的決定（2026-12-09，D359）**：選 (c)，沒有選建議的 (a)。owner 補充的規則：
  - 單位名稱由作者自訂，是開放的詞彙（`kg`、`g`、`箱`、`件`、`點數` 都可以），每個名稱是獨立的基本單位。
  - 沒有隱含的換算：`kg + g` 是 `UNIT_MISMATCH`；換算明寫成帶單位的字面值或常數，例如 `packagingWeight ÷ 1000 g/kg`（F# units of measure 的做法）。
  - 單位的指數就是型別：`feePerKg` 是幣別 TWD、單位 kg 的 −1 次方，`parcelWeight × feePerKg` 的單位抵銷，結果是 TWD。加減、比較、`min`、`max` 要同單位；乘除把指數相加減。
  - 單位只是型別檢查，值照舊是精確的十進位。
- **推得的細節**（寫進 [11](../domains/11-semantic-spec.md) §2「`type` 的寫法」，都標〔推得：D359…〕）：
  - `unit` 只能寫在 `integer`、`decimal`、`money`（包括 list 的欄位）；boolean、enum 寫了是寫入拒絕。owner 的例子同時有 decimal（公斤）、money（每公斤的運費）和計數（箱、件），三種數值型別都要能帶單位。
  - 存放的形式是單位名稱 → 非零整數指數的物件：`{ "kg": 1 }`、`{ "kg": -1 }`、`{ "g": 1, "kg": -1 }`。指數 0 不存，指數全部抵銷時省略 `unit`；沒有 `unit` 就是無量綱。這樣同一個單位只有一種寫法（P5、P6）。
  - 幣別照舊是 money 的 `currency`，不放進 `unit`：owner 把 `feePerKg` 描述成「money TWD，單位 kg⁻¹」，幣別和單位是兩件事。money 現有的規則（不同幣別不能相加、money 乘 money 不合法、同幣別相除時幣別抵銷）不變，`unit` 另外照乘除的規則計算。
  - `if` 的兩支和 `in` 的選項要同單位（結果只有一個型別）；`round`、`sum` 保留單位；公式宣告的型別要和推出的單位相同（和幣別現在的規則相同）；名詞的 `min`、`max` 是名詞自己的單位。
  - 單位名稱依原字串比較，不轉大小寫、不做 Unicode 正規化。每個名稱是獨立的基本單位，寫法不同就是不同的單位；混用時是 `UNIT_MISMATCH`，錯誤會被看見，不會默默換算。
  - 帶單位的字面值：`{ "literal": { "type": "decimal", "value": "1000", "unit": { "g": 1, "kg": -1 } } }`。換算的例子：`{ "op": "div", "args": [{ "noun": "<packagingWeight>" }, { "literal": { "type": "decimal", "value": "1000", "unit": { "g": 1, "kg": -1 } } }], "scale": 3, "rounding": "half-up" }`，g ÷ (g/kg) 得到 kg。和帶單位的值加減、比較的字面值要帶同樣的單位，`0` 也一樣（F# 也要求 `0.0<kg>`）。
  - 綁到型別的位置的值不另外寫單位：例子列的值、決策表的儲存格、範例資料的值都是那個位置的型別（欄的來源、名詞）的值，和幣別現在的寫法相同（§2.4 的 `"coupon": "0"` 沒有寫 TWD）。一個欄只有一個型別，所以決策表條件比較的值永遠和來源同單位；「條件和字面值要同單位」的要求在決策表裡自動成立。
  - 單位不進 `bedrock/decision`：決策表的 match 和方塊代數只看格點和範圍，單位已經由 expression 的型別檢查和 specdesk 的 validate 處理（W1、D344）。產生器、PBT、證明、區間分析和規格 mutation 也不看單位；字面值的 ±格點保留單位。
  - 單位的錯誤和其他型別錯誤相同：閉包都在同一條 Rule 裡時寫入拒絕，用到別的資源時是 validate 的 error（D250、D110）；改單位就是改型別，照 D330 沿依賴遞移。
  - 由名詞產生的 JSON Schema 在帶單位的數值加上 `x-bedrock-unit` 標註（D313；`x-bedrock-` 前綴不提 SpecDesk，D344）。
  - 匯出的佔位值不附單位，和幣別現在的做法相同（步驟文字自己寫「元」「公斤」）：實作細節（§10）。
- **MCP 的單位字串寫法**（2026-12-09 owner 選 (a)，D367，見 [11](../domains/11-semantic-spec.md) §2；原本是開放項目，下面的選項保留作紀錄）。存放的形式推得出來，但 MCP 是對外的介面（D54），Agent 寫的字串長什麼樣子有實質的替代方案。例子是 `feePerKg` 的 `unit`：
  - **(a) 物件和字串都接受，字串用 `*`、`^`、單一的 `/`**（建議）：寫 `"1/kg"`；其他例子 `"g/kg"`、`"kg*m/s^2"`。`/` 後面全部是分母；只有分母時寫 `1/…`。輸出的正規形式：分子、分母各依碼位排序，指數 1 省略，有分母時用 `/`；Workbench 顯示 money 時把幣別放前面（`TWD/kg`）。`x-bedrock-unit` 的值用同一個正規字串。單位名稱不能有空白、`*`、`/`、`^`、括號，也不能是 `1`。好處：讀起來和 owner 的例子（`TWD/kg`、`kg*m/s^2`）一樣。代價：`J/kg*K` 這種寫法讀的人可能誤會成 (J/kg)·K，要在工具說明寫明；名稱有字元限制。
  - (b) 字串只用負指數、不用 `/`：寫 `"kg^-1"`、`"kg*m*s^-2"`。好處：沒有歧義。代價：比較難讀，費率類的單位都要寫負指數。
  - (c) MCP 只接受物件：寫 `{ "kg": -1 }`。好處：沒有文法、名稱沒有字元限制。代價：Agent 寫起來冗長，和 key 檢視其他位置接受字串的做法不同；`x-bedrock-unit` 也只能是物件。
  - **推薦 (a)**。會推翻的證據：dogfood 時 Agent 常寫錯分母的範圍。影響：W-03b1 的 `x-bedrock-unit` 和單位的正規化、W-03d 的 MCP 輸入和輸出。

### Q7 證不出的主張和工具的提示怎麼歸類（三個小題）

- **背景**：readiness 的診斷分四種（D265、D276）：未完成、檢查沒有完成、已知矛盾、覆蓋缺口，另外有不屬於四種的資訊。工具會試著證明公式宣告的範圍、求值不會失敗、作者撰寫的性質（§3.3），也會產生幾種提示。RFC 的文字有兩種說法：D328 第 2 點和 D347 第 4 點說抽樣通過「只顯示」，11 §7.4（D345）說處理不了的證明「算檢查沒有完成」；11:211、11:382 明寫提示的歸屬由 W-03 定。

#### Q7a 宣告的主張證不出、抽樣也沒有反例時

- 例子：作者寫了性質「每一筆數量加 1，小計不會變少」，小計是單價乘數量的加總（非線性），證明層處理不了；200 個樣本都沒有反例。
- **(i) 只標證據層級，不產生診斷**（建議）：Workbench 和交接顯示「抽樣通過；證明：處理不了（非線性）」，`readiness` 裡沒有這一項；抽樣本身預算用完才是檢查沒有完成。好處：`readiness.advisory` 只列需要處理的事，層級已經寫清楚檢查到哪裡。代價：要把 D312 第 5 點「solver 不支援的證明是檢查沒有完成」讀成「需要證明才算完成的檢查」，W-03 沒有這種檢查。
- (ii) 另外產生「檢查沒有完成」，列進 `advisory`（照 11 §7.4 的字面）。好處：字面一致。代價：每個非線性的主張都多一筆 advisory，和層級的顯示重複，蓋過真的要處理的項目。
- (iii) 作者標成「要證明」的主張證不出時才產生。好處：作者可以要求證明。代價：多一個欄位和一條規則。

#### Q7b 證明了某個 if 分支永遠走不到、或性質的 `assume` 永遠不成立

- 例子：`shipping` 寫成 `if discounted ≥ 1000 then 0 else 80`，但 `discounted` 宣告了 `max: "500"`，免運那一支永遠走不到。
- **(i) 未完成**（建議）：和決策表「到不了的規則」（D276 列在未完成）同一類，都是規格裡永遠不會生效的一部分。好處：決策表和公式的同類問題歸類一致。代價：作者要處理才會從 `advisory` 消失。
- (ii) 資訊：D347 第 1 點的用字是「提示那段公式不會生效」。好處：不增加 `advisory`。代價：決策表的同類問題是未完成，公式卻只是資訊。
- 只是抽樣沒走到、沒有證明走不到時，兩個選項都列成資訊。

#### Q7c 規格 mutation 存活（「例子太弱」）

- 例子：把門檻 `discounted ≥ 1000` 改成 `≥ 1001`，沒有任何一列從一致變成矛盾（沒有 `discounted` 剛好是 1000 的列）。
- **(i) 資訊**（建議）：和 D328 的邊界覆蓋相同，附上能分辨兩者的建議例子列。好處：例子是選用的（D306「只在出錯代價高的地方要求正規化」），不逼作者每條規則都補滿例子。代價：容易被忽略。
- (ii) 未完成：每個存活的 mutant 一筆 `advisory`。好處：強迫補例子。代價：mutant 很多，`advisory` 會很長。
- **推薦**：Q7a (i)、Q7b (i)、Q7c (i)。
- **影響**：W-03b2、W-03b3（回傳的結果）、W-03g2（歸類）、W-03h1（`readiness`）。

### Q8 作者撰寫的性質用什麼格式

- **背景**：D347 第 2 點要「一級的性質撰寫，包括關係型性質，也就是兩次求值之間的關係……Expression 要能綁兩組輸入」，格式由 W-03 定。
- **具體例子**：「折價券多 1 元，總額不會變多」：

  ```json
  // (a)
  { "followUp": { "coupon": { "op": "add", "args": [{ "noun": "coupon" }, { "literal": { "type": "money", "currency": "TWD", "value": "1" } }] } },
    "holds": { "op": "lte", "args": [{ "formula": "total", "run": "followUp" }, { "formula": "total" }] } }

  // (b)
  { "runs": ["a", "b"],
    "assume": { "op": "all", "args": [
      { "op": "eq", "args": [{ "noun": "coupon", "run": "b" }, { "op": "add", "args": [{ "noun": "coupon", "run": "a" }, { "literal": { "type": "money", "currency": "TWD", "value": "1" } }] }] },
      { "op": "eq", "args": [{ "noun": "paymentAmount", "run": "b" }, { "noun": "paymentAmount", "run": "a" }] },
      { "op": "eq", "args": [{ "noun": "paymentMethod", "run": "b" }, { "noun": "paymentMethod", "run": "a" }] }
    ] },
    "holds": { "op": "lte", "args": [{ "formula": "total", "run": "b" }, { "formula": "total", "run": "a" }] } }
  ```

  這個性質其實不成立（小計 1000 時總額從 1000 變 1079）；PBT 會找到反例，縮小的結果依縮小的順序而定，`[{1000, 1}]`、`[{500, 2}]`、`[{250, 4}]` 都是局部最小。
- **選項**：
  - **(a) 由來源輸入改出第二組輸入**（建議）：`assume`、`followUp`、`holds`。好處：「其他條件相同」是預設（沒列的名詞照抄）；產生器先產生來源再算出第二組，每個樣本都可用；這是 metamorphic testing 的標準寫法。代價：`bedrock/expression` 要加兩種新寫法：`followUp` 裡對 list 每一筆改欄位的 `map`，和讀第二組值的 `run`。`map` 只在同一個 list 裡逐筆轉換，不引用別的 aggregate、沒有量詞，在 D313「單一 aggregate 內用 record 的 list」的界線內，但它是 D313 列的 sum、篩選之外的新運算，要一併記下。第二組超出名詞的範圍時捨棄那個樣本並計數，全部捨棄時回報沒有完成。
  - (b) 兩組獨立的輸入加前提。好處：表達力最高。代價：「其他條件相同」要逐一寫，漏寫一個名詞性質就錯了；`items` 這種 list 要寫「每一筆相同」需要量詞，D313 決定現在不加 `forall`；隨機產生的兩組輸入幾乎不會滿足等式，產生器得先解出前提。
  - (c) W-03 只做單一輸入的性質（`assume` 加 `holds`），關係型延後。好處：最小，不用新運算。代價：要修訂 D347；上面這種只有關係型性質抓得到的需求問題抓不到。
- **推薦 (a)**。會推翻的證據：dogfood 常需要「第二組輸入不是由第一組改出來」的關係（例如兩張獨立的訂單互相比較），這時再加 (b)，和 (a) 並存。
- **影響**：W-03b3（bedrock 的性質求值、`map`、`run`）、W-03g2（性質的儲存和對應）。

### Q9 交接要不要沿依賴遞移展開定義

- **背景**：18 §2.1〔共識：D250〕規定從範圍內的節點沿第 1 階段新增的結構性引用「再走一步，不遞迴」，statement 引用的目標只列參照。W-03 的定義會連成鏈：決策表引用總額，總額依賴折扣後金額和運費，再依賴小計和明細。D330 讓值的語意改變沿依賴遞移。
- **具體例子**：交接範圍是只有 `paymentDecision` 這條 Rule 的 Feature。它的輸入欄是 `amountMatchesTotal`、`paymentMethod`、`total`；`total` 依賴 `discounted`、`shipping`，再依賴 `subtotal`、`items`、`coupon`。
- **選項**：
  - **(a) 遞移展開**（建議）：`definitions[]` 列出 `amountMatchesTotal`、`total`、`discounted`、`shipping`、`subtotal`，`nouns[]` 列出 `items`、`coupon`、`paymentAmount`、`paymentMethod`，全部進 `pinned`；改了 `subtotal`，交接過期。好處：Developer Agent 拿到算得出結果的完整定義（18 §1「不必自己搜尋」）；過期的判斷和 D330 一致。代價：交接變大；要記一條決定，擴充 18 §2.1 的展開規則（只對 W-03 的定義）。
  - (b) 一步加參照：只展開 `amountMatchesTotal`、`total` 和 `paymentMethod`，其他列參照（`uri`），`pinned` 只有直接引用的；改了 `subtotal`（`total` 的值跟著變）交接卻不會過期。好處：照 18 §2.1 的現行規則。代價：過期的判斷漏掉依賴的改變；Agent 要自己一層層讀。
  - (c) 一步展開內容，依賴閉包的 digest 全部進 `pinned`：內容照 (b)，過期照 (a)。好處：交接小，過期正確。代價：Agent 仍要自己讀依賴；`pinned` 的項目和展開的內容不一致。
- **推薦 (a)**：公式鏈通常很短，內容不大；少了依賴的公式算不出值，交接的目的就是不讓 Agent 自己找。
- **影響**：W-03h3（交接的結構化內文）。

## 8. 給 owner 的確認項

這些不是 RFC 的設計選擇，但改變範圍、計畫或已有的決定，需要 owner 確認。

### C1 W-03h、W-03i 的範圍

D320 寫的是把 P1-16、P1-25、P1-26、P1-29「的相關部分」拉進 W-03。這兩個選項都符合字面，差在交接和 Workbench 的核心算不算「相關部分」。

- **(a) 全部**（建議）：W-03h 做完 P1-16、P1-25，W-03i 做完 P1-26。理由：交接和畫面的核心現在沒有任何程式，結構化內文要放進去就得先有核心；分開做，核心要設計兩次（第二版 Q12 的理由，那一題的 W-03h 也寫了「P1-16 的核心」）。第 1 階段之後剩下：P1-02、P1-24、P1-27、P1-28、P1-29（結構化內文以外的部分）、P1-31、P1-33。
- (b) 只做結構化內文相關的部分：W-03h 做結構化內文的交接組件（名詞、定義閉包、例子列、證據、readiness 的歸類、豁免），先接進現有的讀取工具；W-03i 做結構化內容的元件和最小的節點檢視；Implementation Context 的組裝、`pinned`、分頁、Lifecycle 的交接內容、大綱和追溯矩陣留在第 1 階段。第 1 階段之後剩下：P1-02、P1-16（核心）、P1-24、P1-25、P1-26（核心）、P1-27、P1-28、P1-29、P1-31、P1-33。W-03 少約 6,000–9,000 行，第 1 階段多同樣的量，加上兩邊的介面。

### C2 計畫的調整

- 拆分：W-03b 拆成 b1、b2、b3；W-03c、W-03g、W-03i 各拆成兩個；W-03h 拆成三個（核心、Decision 種類和豁免、Lifecycle 和結構化內文）。規模和相依見 §11.2。
- 移動：多節點豁免從 W-03g 移到 W-03h2（Decision 的種類原本就隨 P1-16 加上，`coverage.ts` 的註解）；範例資料以名詞當型別從 W-03f 移到 W-03d（只需要名詞的型別和 validate）；唯讀的試算工具從 W-03g 移到 W-03d（公式和 Predicate 先有，決策表在 W-03e、例子列在 W-03f 才加進試算和遞移的 Impact）；決策表的 mutant 產生放在 W-03c2，W-03b3 只做 expression 的部分。
- 新增 W-03r：確認紀錄的文件 PR，比照 F-00r。

### C3 結束條件 3 的兩張決策表改寫

決策表的輸入欄一律指向定義（§2.3），兩張表自己寫的 domain 要改成名詞，規則的 ID 改成 `key`。改寫後缺口、矛盾、到不了的規則、guard 的結果要和改寫前一致（涵蓋的組合相同）。

改寫前（`tests/fixtures/decision-tables/project-state-ops.json`，P1-20 的格式）：

```json
{ "name": "op", "domain": ["read", "writeContent", "writeWorkspaceConfig", "…（共 17 種）"] }
{ "id": "read@configuring", "when": { "op": "read", "setup": "configuring" }, "then": { "allowed": "no" } }
```

改寫後（key 檢視）：

```json
{ "op": "create", "kind": "noun", "data": { "key": "projectOperation", "title": "專案操作", "definition": "對專案執行的操作（狀態 × 操作表用）。",
  "type": { "type": "enum", "values": ["read", "writeContent", "writeWorkspaceConfig", "…（共 17 種）"] } } }

"inputs": ["projectOperation", { "lifecycleId": "<project>", "member": ["setup"] }, { "lifecycleId": "<project>", "member": ["cred"] }, { "lifecycleId": "<project>", "member": ["arch"] }],
"outputs": [{ "key": "allowed", "type": { "type": "enum", "values": ["yes", "no"] } }],
"rules": [{ "key": "readConfiguring", "when": { "projectOperation": "read", "setup": "configuring" }, "then": { "allowed": "no" } }]
```

`git-failure.json` 同樣：`gitOp`（fetch、push）、`signal`（11 種）改成名詞 `gitOperation`、`gitSignal`；輸出 `projectEvent`、`action` 直接寫 enum 型別；`R1-nonff` 這種規則 ID 改成 `r1NonFastForward` 這種 `key`，原本的 `source` 文字搬到規則的 `why`。

### C4 修訂 D332

- 現在：「每個 `schemaVersion` 對應哪一版 bedrock 格式寫在 specdesk 的 schema 政策；格式改變就是 `schemaVersion` 改變」。
- 衝突：D343 之後 Workspace 存 SpecDesk 自己的格式，D343 寫明「bedrock 的格式演進不等於 Workspace 的 schema 改變」。
- 提議的修訂：schema 政策裡 `schemaVersion` 對應的是 SpecDesk 的結構化內文格式（決策表、公式、Predicate、例子表、Lifecycle 元素）；`bedrock/expression`、`bedrock/decision` 的決策表格式各自匯出版本號，是編譯器的目標，bedrock 的格式改了只改編譯器。D332 的「物件本身不帶版本」照舊。

## 9. 推得的清單

每一項一句話加依據；確認紀錄（W-03r）時照這張表把對應的〔待討論〕改成〔推得〕。

| 項目 | 依據 | RFC 位置 |
| --- | --- | --- |
| 名詞 `type` 的型別種類照 `bedrock/expression`（單位依 Q6） | D306、D326 第 5 點 | 11:40 |
| 公式、Predicate 存在 Rule 的 `expression`，以 ID 為 key，元素帶 `key`，引用存 ID | D324 第 2 點、D343、11 §2〔推得：D57、D321〕 | 11:63 |
| 公式、Predicate、決策表的 `key` 進名稱空間，撞名和復原照 D341 | D324 第 3、4 點、D341 | 11:63、11:461 |
| 寫入時拒絕只限資源本身看得出來的錯誤，牽涉其他資源的是 validate error | 11 §2〔共識：D250〕、D110、21 §4 | 11:75、11:487 |
| 決策表的輸入欄指向名詞、公式、Predicate 或 Lifecycle member | 11 §8〔共識：D343〕、D306、D313 | 11:461 |
| 決策表的規則和輸出帶 ID 和 `key`；規則有理由欄位 | D343、11 §8〔共識：D343、D344〕 | 11:461 |
| 不可能的組合的理由留在 SpecDesk 格式，bedrock 的格式不帶 | D344 第 4 點 | 11:461 |
| guard 留在 SpecDesk 的決策表格式，事件存 ID | 11:497、D323、D344 第 2 點 | 11:497 |
| 組合數上限拿掉；方塊代數超過預算改用 solver，再超過是檢查沒有完成 | D326 第 2 點、D312 第 5 點 | 11:485 |
| 值的佔位只能指向例子表的欄，寫入時檢查 | D328 第 3 點、11 §2〔共識：D250〕 | 11:125 |
| invariant 錨點的 `predicate` 存 ID、只給 invariant、最多一個 | D312 第 4 點、D324 第 2 點 | 11:323 |
| 範例資料的 `noun` 存 ID，值不符合是 validate error | D333 第 1 點、D324 | 19:43 |
| 例子的一致性檢查歸類：預期不同是已知矛盾、求不出值和決策缺口是未完成、結果超出範圍是已知矛盾、輸入超出範圍是 validate error | D312 第 5 點、D314、D318 | 11:385 |
| 作者撰寫的性質不成立是已知矛盾 | D276 對已知矛盾的定義 | 11:385 |
| 邊界覆蓋是資訊 | D328 第 1 點 | 11:210 |
| 規格 mutation 只微調常數和比較子；產生 mutant 在 bedrock，提示在 specdesk | D345 第 4 點 | 11:211 |
| 建議的例子列不帶預期值、不儲存 | D347 第 3 點 | 11:382 |
| PBT 的產生器和自動性質四種；seed 由編譯後定義決定，改 `key` 不變 | D347 第 1 點、D328 第 2 點、11 §2〔推得：D337、D343〕 | 11:218、26:199 |
| 證明能力放在 `bedrock/expression`，共用工具在內部 core | D345、D311 | 26:201 |
| 決策表和 expression 的編譯器放在 specdesk，bedrock 收完全具體的輸入 | D343、D344 第 2、3 點 | 11:455 |
| decision 不改用 expression 的運算式，lifecycle 不依賴 expression | D305、D307、D326 第 5 點、26 §7.1 | 26:228 |
| 多節點豁免綁定每個節點的 digest 加 `finding`；單一節點時 `finding` 選填；種類名稱對齊 `coverage.ts` | D329、11 §6〔推得：D84、D265、D278〕 | 11:400、27:86 |
| 結構性引用表；內嵌元素不在了就是不存在 | D324、D333、21 §2〔推得：D110、D323〕 | 21:51 |
| 依賴圖從編譯後的依賴、決策表輸入、例子表的欄、錨點的 Predicate 算 | D330 | 21:140 |
| `constrains` 加進來的 Rule 照範圍內的 Rule 展開，所屬 Feature 只列參照 | 18 §2 第 1 步〔共識：D336〕 | 18:20 |
| 交接的假設說明加三條；結構化內容是權威的說明擴大；比對展開的節點清單 | D263、D265、D312、11 §2〔推得：D261、D312〕、18 §2.1〔推得：D281、D254、D321〕 | 18:77 |
| 檢查標示新增例子表一致的來源 | 11 §6〔共識：D250、D265〕 | 11 §6 |
| Operation Contract 不屬於 W-03，維持〔待討論〕並註明 backlog §11 | owner 2026-12-07 的決定（plan「這一輪不處理的缺口」） | 26:150 |
| 26:205 由 §2 各節回答後劃掉 | — | 26:205 |

## 10. 實作細節

內部、可逆，照建議做，實作時可以調整：

- 診斷碼的名稱（§3.9）、工具名稱和參數（§5）、預算的數值（§3.11）。
- 邊界的切換點慣例、值域端點另外計數（§3.5）。
- 證明的演算法（精確有理數 simplex 加分支定界，或 Omega test）、PBT 的產生器分布和縮小的順序（§3.3、§3.4）。
- 規格 mutation 按需計算、跨變更集快取（D345 (C)），不放 validate（§3.6）。
- 例子表的欄是帶 ID 的元素，列以欄 ID 為 key（§2.4）；值的佔位指向欄（§2.5）。F-00 §3.5 草案用定義 ID，表達不了 Lifecycle 欄和決策表的輸出。
- 決策表欄的顯示名稱用來源的名稱，兩個欄同名時寫入拒絕（§2.3）。
- 儲存格用物件表示區間，不用字串語法（§2.3）。
- 公式、Predicate、決策表、輸出、性質的 `title` 選填；公式和輸出的型別可以寫 `{ noun }`；規則的 `why` 選填；`infeasible[].why` 和規則的 `why` 用片段陣列（§2.2、§2.3）。
- 匯出的例子列標題、佔位匯出的值的格式、`{{value:}}` 的字串寫法（§2.4、§2.5）。

## 11. W-03b～j 的拆分、範圍和驗收草稿

### 11.1 為什麼要再拆

- 第二版的 W-03b 只有型別和 expression 的基本能力（估 L）；之後 D345 加了證明層三項、D347 加了 PBT。三塊內容獨立、各自要有 oracle 測試，拆開比較好審。
- W-03c（方塊代數）、W-03g、W-03h、W-03i（現在沒有任何語意規格的畫面）各自超過 XL，照 F-04 的做法拆開。
- 規模的校正：F 的估計和實際插入行數相比，F-06 是上限的 0.4 倍、F-05 是 3.3 倍，其餘在 0.6–1.3 倍（插入行數含文件）；F 的 8 個 PR 在 2026-12-08 一天內 merge。下面的估計同樣沒有量測，誤差可能到一倍以上。

### 11.2 拆分和順序（照 C1 (a)、C2）

| 編號 | 內容 | 相依 | 規模（含測試） |
| --- | --- | --- | --- |
| W-03r | 確認紀錄（文件）：Q1–Q9、C1、C3、C4 記進 decisions.md，C1、C2 寫進計畫，§9 的推得寫進各章，這張表的驗收 | owner 確認 | M（文件） |
| W-03b1 | core 的純量型別（包括單位，D359）、格點和區間；decision 原生 decimal、money；expression 的單位型別檢查、格式版本、形狀檢查、JSON Schema、比較位置和比較的值；expression 加進 mutation target | W-03r | ~~2,000–3,500~~ 2,800–5,000 |
| W-03c1 | decision 的決策表格式、define、match、三種 hit policy；暴力 oracle | W-03b1 | 2,000–3,000 |
| W-03c2 | 方塊代數的分析、輸出值的區域、排除區域、預算和 solver 後援、行為比較、決策表的 mutant、benchmark | W-03c1 | 2,500–4,000 |
| W-03d | specdesk 的公式和 Predicate、名詞的 `type`（包括單位，D359）、名稱空間、編譯器、validate、遞移的 Impact（公式和 Predicate 的部分）、查名稱、試算（公式和 Predicate）、範例資料的 `noun` | W-03b1 | ~~3,000–4,500~~ 3,500–5,500 |
| W-03e | specdesk 的決策表改用 bedrock；試算和遞移的 Impact 加上決策表 | W-03c2、W-03d | 2,500–3,500 |
| W-03f | 例子表、值的佔位、一致性檢查、Gherkin；遞移的 Impact 加上例子列 | W-03e | 3,000–4,500 |
| W-03g1 | invariant 錨點連到 Predicate、D327 的範圍、邊界覆蓋、證據層級（結構和例子）和檢查標示進覆蓋 | W-03f | 2,000–3,000 |
| W-03h1 | 交接的核心（P1-16，不含 Decision 的種類和豁免） | W-03g1 | 2,500–3,500 |
| W-03b2 | 證明層：區間分析、線性整數算術、有上限的展開 | W-03b1 | 2,000–3,500 |
| W-03b3 | PBT、自動性質、縮小、撰寫的性質、expression 的 mutant；expression 轉正 | W-03b2 | 2,000–3,000 |
| W-03g2 | specdesk 的 PBT、性質、規格 mutation、建議的例子列、證據層級加上抽樣和證明 | W-03g1、W-03b3、W-03c2 | 2,500–3,500 |
| W-03h2 | Decision 的種類（`waive`、`accept_as_evidence`）和多節點豁免 | W-03h1、W-03g2 | 1,500–2,500 |
| W-03h3 | 交接的 Lifecycle 內容（P1-25）和結構化內文 | W-03h2 | 2,500–3,500 |
| W-03i1 | Workbench：大綱樹、節點檢視、追溯矩陣、局部關聯圖 | W-03h3 | 3,000–4,000 |
| W-03i2 | Workbench：Lifecycle 檢視、決策表、名詞和公式、例子表、邊界 | W-03i1 | 3,000–4,000 |
| W-03j | skill | W-03i2 | 800–1,500 |

- 總量：16 個程式 PR 加一個文件 PR，含測試約 ~~36,800–55,000~~ 38,100–57,500 行（表中各列的加總；第二版是 30,000–45,000 行，差距來自 D345、D347 和 C1 (a) 把 P1-16、P1-26 全部算進來）。選 C1 (b) 時，W-03h1、W-03h3、W-03i1、W-03i2 合計少約 6,000–9,000 行。
- **Q6 選了 (c) 之後的調整**（2026-12-09）：
  - W-03b1 多約 800–1,500 行：core 的純量型別加上單位的指數；expression 的型別推導每一種運算都要處理單位（加減、比較、`min`、`max`、`if`、`in` 要同單位，乘除合併指數，`round`、`sum` 保留）；字面值的形狀和檢查加上 `unit`；`UNIT_MISMATCH` 診斷；JSON Schema 的 `x-bedrock-unit`；單位代數的性質測試（交換、結合、相消）和「去掉單位後求值結果逐項相同」的對照；新程式也要達到 mutation 和 coverage 的門檻。D367 的正規化和格式化也在這裡（`x-bedrock-unit` 要用）。
  - W-03d 多約 500–1,000 行：名詞 `type` 的 `unit` 寫入時檢查；MCP key 檢視的單位寫法和輸出；跨資源的 `UNIT_MISMATCH` 對回 validate 的診斷位置；試算、讀取和由結構產生的文字顯示單位；改單位的遞移 Impact 測試。
  - W-03e、W-03f、W-03i2、W-03j 只多幾個測試案例或一段說明（決策表的數值欄和輸出帶單位、例子列的值沿用欄的單位、畫面顯示單位、skill 寫換算的寫法），不另外估。
- 順序的理由：先做 bedrock 的型別和決策表引擎（方塊代數的碎片化是最大的技術風險），再接 specdesk 的格式；交接的核心（W-03h1）只需要 W-03g1，排在證明和 PBT 之前，讓證明和 PBT 的 API 在格式被實際用過之後才定。
- 可以調換：W-03d 只依賴 W-03b1，可以排在 W-03c1 之前；W-03b2、W-03b3 只依賴 W-03b1，owner 想先處理證明的風險時可以提前。

### 11.3 驗收草稿

每條標依據；「依 Qn」「依 Cn」的要等那一題確認。2026-12-09 確認之後，每一項的定稿寫在 [plan/phase-1](../../plan/phase-1.md) 的 W-03 表（「依 Qn」「依 Cn」都換成決定的內容和 D 編號）；這一節只改了 Q6 影響的 W-03b1、W-03d。

- **W-03b1**：(1) 既有 decision 的測試不改內容照樣通過；改前改後的建置對既有 fixture 和測試產生的定義，求值、分析、比較的結果逐項相同（D310）。(2) decision 的輸入、輸出值域接受 decimal 和 money，在格點上推理，solver 不會找到格點之間的值；不同幣別在定義時拒絕；和 BigInt 的整數單位 oracle 比較（D326 第 5 點）。(3) 純量型別只有一套，在內部的 core，不公開 `bedrock/core`（D311、D326）。(4) expression 匯出格式版本和 wire format 文件。(5) 只檢查形狀的入口不讀引用和型別。(6) 由型別產生的 JSON Schema 接受合法的值、擋下不合法的值（D313、D317、D333）。(7) 列出比較的位置，求值回傳每個比較兩邊的值（§3.5）。(8) expression 加進 mutation target，不算 timeout ≥ 90%，每個模組 coverage ≥ 90%（D325）；之後每個 W-03b PR 都維持。(9) 公開 API 和文件不提 SpecDesk（D344）。(10) ~~enum 值和欄位的形狀依 Q5，單位依 Q6。~~ enum 值接受任意不空的一行字串，list 的欄位以 `key` 識別（D358）。(11) 單位（D359）：`integer`、`decimal`、`money` 帶單位的指數；加減、比較、`min`、`max`、`if` 的兩支、`in` 的選項不同單位是 `UNIT_MISMATCH`；乘除把指數相加減，抵銷後是無量綱；帶單位的字面值；沒有隱含的換算（`kg + g` 拒絕，`÷ 1000 g/kg` 得到 kg）；幣別的規則照舊；同一份定義去掉單位後求值的結果逐項相同；單位代數的性質測試（交換、結合、相消）；帶單位的數值在 JSON Schema 有 `x-bedrock-unit`，值是 D367 的正規單位字串；單位的正規化和格式化（碼位排序、負指數放到 `/` 後面、無量綱不寫 `unit`、物件和字串互轉後相同）。
- **W-03c1**：(1) 決策表格式：輸入和輸出是 core 的純量型別、三種 hit policy、規則、不可能的組合不帶理由；格式版本和文件（D326、D344 第 4 點）。(2) 有缺口、矛盾的表照樣 define 得過（D241）。(3) match 回傳命中的規則、狀態（決定、缺口、矛盾）和輸出；三種 hit policy 的語意照 11 §8〔推得：D235〕（D326 第 3 點）。(4) 小的有限值域上和暴力 oracle 比較 match 的全部結果。(5) 既有的 First Match 圖不變（D305、D310）。(6) decision 的 mutation 含新程式不算 timeout ≥ 90%（D315）。(7) 不提 SpecDesk（D344）。
- **W-03c2**：(1) 分析回傳缺口、重疊、矛盾、到不了和不會生效的規則、每條規則和每個輸出值的區域，結果是區域、完整列出（D326 第 2 點）。(2) 格點上精確：scale 0 的 `lt 1000` 和 `gte 1000` 沒有缺口，scale 2 的 `lte 999` 和 `gte 1000` 有缺口。(3) 接受額外排除的區域。(4) 方塊數超過預算時改用 solver 判斷有沒有缺口和矛盾並給見證；solver 也超過時回報不完整，已得到的區域照列（D326、D312）。(5) 交叉驗證：小值域對暴力 oracle 全部結果相同；隨機表的性質測試（缺口和各規則決定的區域互斥、聯集等於可能的值域）；轉成 First Match 圖，既有 solver 判斷缺口和矛盾的存在一致。(6) 行為比較回傳輸出改變、新增或失去覆蓋的區域。(7) 決策表的 mutant：區間端點 ±格點、開閉互換（D345 第 4 點）。(8) benchmark：結束條件 3 的兩張表和合成的大表，記下方塊數和時間。(9) mutation 同 W-03c1。
- **W-03d**：(1) 名詞的 `type` 照 §2.1 寫入時檢查形狀，`semantic.noun_type_not_supported` 拿掉；~~欄位和 enum 值依 Q5，單位依 Q6。~~ 欄位和 enum 值是帶 ID 的元素，MCP 的 key 檢視和整份取代照 D342 第 1 點的規則（D358）；`unit` 存成指數物件，boolean、enum 寫了 `unit` 拒絕，MCP 接受物件和字串、輸出正規字串，文法不對或名稱不合法時寫入拒絕（D367）；閉包都在同一條 Rule 裡的 `UNIT_MISMATCH` 寫入拒絕，跨資源的是 validate 的 error（D359）。(2) Rule 的 `expression` 照 §2.2，引用存 ID，MCP 用名稱（D324、D343）。(3) 公式和 Predicate 的 `key` 進名稱空間，D341 的撞名、復原規則；Feature 的復原和 Rule 從已刪除的 Feature 搬出來兩條路徑經過撞名檢查（plan 既有的驗收）。(4) §2.2 的寫入時拒絕。(5) validate：引用不存在擋 merge、已刪除只警告（D110）；跨資源組合的錯誤擋 merge（21 §4）；同一個元素 ID 在兩個檔案擋 merge（11 §2）。(6) 編譯器在 specdesk，名稱用 ID 衍生的名稱，診斷對回 ID；任意改 `key` 不改變任何分析結果（D337、D343）。(7) 遞移的 Impact（公式和 Predicate）：值的語意改變遞移，只改說明只算直接引用（D330、D147）。(8) 查名稱、試算（公式和 Predicate，D328 第 3 點）、讀取附上依賴和由結構產生的文字（D306）。(9) 範例資料的 `noun`：值不符合擋 merge；名詞改型別時以它當型別的範例資料受影響（D333、D147；依 C2）。
- **W-03e**：(1) SpecDesk 的決策表格式照 §2.3，取代 P1-20 的格式；§2.3 的寫入時拒絕和 validate 清單。(2) 編譯成完全具體的 bedrock 決策表，名稱用 ID 衍生的名稱，改 `key` 不改變結果（D343、D337）。(3) 檢查改用 bedrock，`decision-table-check.ts` 的笛卡兒積檢查和組合數上限刪除（D326）。(4) 結束條件 3 的兩張表照 C3 改寫後，缺口、矛盾、到不了的規則、guard 的結果和改寫前一致（依 C3）。(5) guard：每個條件事件至少一個區域產生、一個區域不產生（D235、D232）。(6) 決策表的 `key` 進名稱空間（D324 第 4 點）。(7) 覆蓋的「通過檢查器」改用 bedrock 的結果，條件照 11 §6（D264）。(8) Impact 附上行為差異，不縮小範圍；試算和遞移的 Impact 加上決策表。
- **W-03f**：(1) 例子表照 §2.4；列的 ID、整份取代的對應、刪除和 `source` 依 Q3。(2) §2.4 的寫入時拒絕；值的佔位照 §2.5，`semantic.step_value_not_supported` 拿掉。(3) validate：欄的來源、值的型別和範圍、範例資料的引用（D318、D314、D333、D110）。(4) 一致性檢查照 §3.1（D312 第 5 點、D314）。(5) Lifecycle 位置依 Q1。(6) 矛盾附上比較可信的一邊的提示（D345 第 5 點）。(7) Gherkin：每一列一個 Scenario，`@spec:id:<列 ID>`、`@spec:examples:<Scenario ID>`、`@spec:demonstrates:`，佔位換成值，能被 `@cucumber/gherkin` 解析（D321、D250）。(8) Impact、pin、D149 的單位依 Q4；遞移的 Impact 加上例子列。(9) 結束條件 3 的 fixture 照舊通過。
- **W-03g1**：(1) invariant 錨點的 `predicate` 照 §2.6：只有 invariant 能寫，不存在或種類不對擋 merge（D312 第 4 點、D110）。(2) 「例子表都成立」依 Q1、Q2；D279 的第 1、3 個條件照舊（D312 第 4 點）；列落在錨定處、Predicate 不成立是已知矛盾（D327）。(3) 邊界覆蓋照 §3.5，只列成資訊（D328）。(4) 證據帶 kind、level、claim、assumptions，這個 PR 先有結構和例子兩層（D265、D312）。(5) 檢查標示新增例子表一致的來源（§3.10）。
- **W-03h1**：(1) P1-16 原本的驗收，不含豁免的部分（豁免在 W-03h2）；展開規則第 1 步照 D336，`constrains` 加進來的 Rule 照 §4.4 展開。(2) 展開的節點清單不同也標成過期（18 §2.1〔推得：D281、D254、D321〕）。(3) 讀取交接的專案狀態規則（29 §8、P1-32 第 5 點）。(4) 範圍依 C1。
- **W-03b2**：(1) 區間分析 sound：隨機定義上抽樣的值都落在算出的區間裡。(2) 線性整數算術：片段內判斷全稱性質成立或給反例；反例是格點上的合法輸入；小值域上和暴力列舉比較，在預算內結果相同（D345 第 2 點）。(3) list 有 `maxItems` 時展開；非線性和沒有上限的 list 回報沒有完成並寫原因（D345 第 3 點）。(4) `proveExpression` 回傳證明、反例或沒有完成（原因、方法）。(5) mutation 和 coverage 同 W-03b1；不提 SpecDesk。
- **W-03b3**：(1) 產生器依型別、範圍、精度、幣別產生合法輸入，偏向端點和門檻兩側；同一個 seed 同樣的結果（D347 第 1 點 (a)、D328）。(2) 自動性質照 §3.4 的四種（D347 第 1 點 (b)）。(3) 反例縮到局部最小，決定性（D347 第 1 點 (c)）。(4) 撰寫的性質依 Q8。(5) 證得出的升級成證明（D347 第 4 點）。(6) expression 的 mutant：常數 ±格點、比較子互換；區間分析排除等價的 mutant（D345 第 4 點）。(7) expression 轉正：拿掉「實驗性」字樣，wire format 文件定稿（D325）。(8) mutation、coverage 同 W-03b1。
- **W-03g2**：(1) PBT 放進 validate，seed 是編譯後定義的 digest，改 `key` 不改變結果（D328、D337）。(2) 反例的歸類照 §3.4、§3.9，證不出和提示的歸類依 Q7。(3) 撰寫的性質存在 `expression.properties`（依 Q8），反例是已知矛盾。(4) 建議的例子列：來自反例、沒涵蓋的邊界、存活的 mutant；預期留空；不儲存（D347 第 3 點）。(5) 規格 mutation 的結果依 Q7c。(6) 證據層級加上抽樣和證明（D347 第 4 點）。
- **W-03h2**：(1) Decision 的種類 `waive`、`accept_as_evidence`（D278）和綁定照 §4.3：多節點時任何一個 digest 改變、或 `finding` 不再出現，豁免失效（D329）；單一節點沒寫 `finding` 時照 11 §6 涵蓋那個 digest 下的全部已知矛盾。(2) 豁免的 Decision 歸檔進 Git，格式通過歸檔的 schema 驗證（27 §4）。(3) 已知矛盾列進 `readiness.blocking`，有效的豁免除外（D265）。
- **W-03h3**：(1) P1-25 原本的驗收全部。(2) 結構化內文照 §4.4：名詞、定義的展開（依 Q9）、例子列（每一列的結果和 digest，依 Q4）、決策表的區域、證據和假設說明（D261、D265、D312）。(3) 狀態欄引用的 Lifecycle 加進 `lifecycles[]`（依 Q1）。
- **W-03i1**：P1-26 的大綱樹、追溯矩陣（依據的種類和證據層級分開顯示，沒有籠統的「經過檢查」字樣，D264、D265、D312）、局部關聯圖；名詞出現在大綱；瀏覽器測試。範圍依 C1。
- **W-03i2**：P1-26 的 Lifecycle 狀態圖、折疊圖、可用事件表；決策表和區域；名詞（型別、JSON Schema、被誰引用）；公式（由結構產生的文字和 statement 並排、依賴、在例子上的值，D306）；例子表（每一格一致或矛盾、算出的值、位置、邊界、建議的例子列）；瀏覽器測試。
- **W-03j**：撰寫方法和審查準則裡結構化內文的部分（D266）；寫明預期值從需求寫、`source` 的意思、粒度、名稱的命名紀律、什麼時候用決策表或公式、性質的寫法（D328、D345、D347）；skill 提到的工具名稱都存在（測試檢查）。

## 12. 風險和不確定處

- **方塊代數的碎片化**（第二版就有）：規則多、數值欄多的表可能超過預算；W-03c2 的 benchmark 是第一次量測。會推翻的證據：常見的表超過預算，solver 後援成為常態，要重新評估。
- **線性整數算術的實用性**：完整的判定程序在最壞情況是指數時間；實際的公式大多含變數相乘（`unitPrice × quantity`），證明層對訂單付款的主要貢獻是區間分析。
- **Q 之間的牽連**：Q2 的範圍依賴 Q1 的位置；Q3c 的「帶原 ID 加回」依賴 Q3a；Q4 的列為單位影響 §4.3 的 `binds`。owner 選了和建議不同的組合時，相關段落要一起調整。
- **決策表的輸入欄一律指向定義**（§2.3，推得）：結束條件 3 的兩張表要新增名詞（C3）。如果 owner 認為權限表的「操作」不值得成為名詞，要另外決定允許表格自己寫 domain，代價是那些欄不能被例子餵值，也和 11 §8〔共識：D343〕的「條件用 ID 引用名詞、公式、Predicate 和 Lifecycle 元素」不一致。
- **範圍變大**：W-03 從第二版的 10 個 PR 變成 16 個（C1 (a)），期間第 1 階段的其他項目都暫停。
- **沒有驗證的假設**：這一版沒有寫程式，也沒有新的實驗；§2.10 的預期結果是推論。F 的實際規模顯示估計可能差到 3 倍。
- **Q6 選了量綱分析**（2026-12-09 新增）：
  - 型別檢查變複雜：每一種運算都要處理單位，和幣別的規則互相交錯（money 乘 money 不合法，但單位可以相乘）；W-03b1 的估計因此加大，誤差也跟著變大。
  - 寫起來比較冗長：和帶單位的名詞比較的每個字面值都要帶單位，`0` 也一樣；Agent 漏寫時是 `UNIT_MISMATCH`。錯誤會被看見，不會默默算錯，但 dogfood 初期可能常常遇到；skill（W-03j）要寫明寫法。
  - 開放的詞彙抓不到同義的寫法：`kg` 和 `公斤`、`kg` 和 `KG` 是不同的單位，混用時報 `UNIT_MISMATCH`，作者要自己統一名稱；Workbench 列出 Workspace 用到的單位名稱可以幫忙，這是實作細節。
  - 幣別仍然獨立：匯率這類跨幣別的換算還是寫不出來（現在的 money 規則就不允許），量綱分析沒有改變這一點。
  - 目前沒有用例：訂單付款和 specdesk 自己的規格都還沒有跨單位的計算，成本是先付的。會讓這個選擇值得的證據：dogfood 的規格出現費率、重量、數量相乘的公式，例子或型別檢查抓到單位寫錯。
  - MCP 的單位字串寫法已由 D367 定下（§7 Q6）；字串的 `/` 後面全部是分母，`J/kg*K` 這種寫法讀的人可能誤會，工具說明和 skill 要寫明。

## 附錄 A：和第二版、F-00 §3.5 的差異

| 主題 | 第二版 | F-00 §3.5 的草案 | 第三版 | 原因 |
| --- | --- | --- | --- | --- |
| 名詞 | 詞彙表的條目 | 名詞檔案 | 名詞檔案（F-02），型別寫在 `type` | D321、D340 |
| 引用 | 裸名稱 | 存 ID | 存 ID，MCP 用名稱 | D324 |
| 原子改名 | 名稱是契約 | 不需要 | 不需要 | D324 |
| list 欄位、enum 值 | 字串 | 沒有談 | 帶 ID 的元素，enum 寫傳輸值 | Q5 |
| 決策表 | 存 bedrock 的 wire，`external` 值域，欄有本地名稱 | 欄寫 `{ type: external, ref }`，`ref` 存 ID | 存 SpecDesk 格式，輸入欄的 `source` 指向定義，編譯成完全具體的 bedrock 輸入 | D343、D344 |
| 決策表的規則 | 作者給的 `id` | 沒有談 | 工具配發的 ID 加 `key` 和理由 | D343、11 §8 |
| guard | Rule 上的 `guards` | `{ event: <ID>, output, values }` | 留在決策表裡，事件存 ID | 11 §8、D343 |
| 例子表的欄 | 名稱的陣列 | `inputs`、`expects` 是定義 ID，`values`、`expect` 以定義 ID 為 key | 帶 ID 的欄元素，列以欄 ID 為 key | 實作細節（§10） |
| 例子列的位置 | 每一列的 `lifecycle: { events, state }` | 事件序列加預期狀態 `{ member?, state }` | Scenario 的路徑加狀態欄 | Q1 |
| 例子列 | `label`、`note` | 沒有談 | `title`、`source`；身分和刪除照 Q3 | D345、Q3 |
| 值的佔位 | 步驟文字裡的 `<名稱>` | `{ value: <定義 ID>, output? }` | `{ value: <欄 ID> }` | 實作細節（§10） |
| 豁免 | `binds` 草擬 | 沒有談 | `kind`、`binds`、`finding`（單一節點選填） | D329、11 §6 |
| 證明 | 一律不支援 | 沒有談 | 區間分析、線性整數算術、有上限的展開 | D345 |
| 抽樣 | 固定 seed 的隨機抽樣 | seed 不受改名影響 | PBT：偏向門檻、自動性質、縮小、撰寫的性質 | D347 |
| 例子的強度 | 只有邊界覆蓋 | 沒有談 | 邊界覆蓋、規格 mutation、建議的例子列 | D345 |
| 格式版本 | `schemaVersion` 對應 bedrock 的格式 | 同第二版 | 對應 SpecDesk 的格式（修訂 D332） | C4 |
| 拆分 | 10 個 PR | — | 16 個程式 PR 加確認紀錄 | C1、C2 |
