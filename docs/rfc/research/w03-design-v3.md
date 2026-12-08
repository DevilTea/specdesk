# W-03 結構化內文的設計提案（第三版）

[← 索引](../README.md)

- 狀態：**〔草案〕，全部是提案**。owner 確認、記進 [decisions.md](../decisions.md) 之後才算數，再寫進各章並標成〔共識〕或〔推得〕，之後才實作（[plan/phase-1](../../plan/phase-1.md)「W-03：結構化內文」，D320）。這份文件不改 RFC 正文和 decisions.md。
- 範圍：RFC 裡標成〔待討論〕、而且留給 W-03 設計的 31 處（§1），以及計畫裡要由 W-03 設計回答的事：expression 和決策表編譯器的位置（D343）、D345 的五項、D347 和 D328 的關係、「例子表都成立」的範圍（D327）、例子表和列的欄位、值的佔位片段、決策表的格式和預算，加上 W-03b～j 的範圍、驗收草稿和拆分（§10）。
- 依據：D312–D335、D336–D353 和它們修訂的舊決定；[W-03 設計第二版](w03-structured-content.md)（2026-12-07，部分被之後的決定取代，差異見附錄 A）；[F-00 設計提案](f00-foundation.md)的原則 P1–P6 和 §3.5 的引用寫法；11、18、19、21、24、26、27 章。
- 現況：讀過 main `5af558d8` 的程式。名詞（`src/platform/semantic/names.ts`、`schema.ts`，F-02）、片段陣列（`fragments.ts`，F-03）、Lifecycle 元素格式和 ID 引用（`lifecycle-*.ts`，F-04a/b）、bedrock/lifecycle 的六項分析（F-05）、Scenario 三段（`schema.ts`，F-06）、P1-20 的決策表（`decision-table.ts`、`decision-table-check.ts`，F-04b 之後條件存元素 ID）、`bedrock/decision`（R0 的 First Match 圖、solver）、`bedrock/expression`（實驗性：名詞型別、公式、Predicate、精確十進位求值、依賴圖，`proveExpression` 一律回報 `PROOF_UNSUPPORTED`）。語意規格的 Workbench 畫面和交接（P1-16、P1-25、P1-26）還沒有任何程式。
- 證據：[訂單付款 spike](../../research/2026-12-07-order-payment-spike/README.md)（模型、例子表、輸出）。這一版沒有做新的實驗；方塊代數和線性算術的效能沒有量測（§11）。
- 讀法：每一項建議標出性質。「推得：Dxxx」是從既有決定直接推出來的；「Qn」是 §7 列給 owner 的真正選擇（True Decision）；「實作細節」是內部、可逆的選擇，照建議做，實作時可以調整。JSON 的例子裡 `<…>` 是佔位，實際存的是小寫的 UUIDv7。

## 0. 摘要

| 主題 | 建議 | 性質 |
| --- | --- | --- |
| 給 owner 的問題 | 三題：例子列的 Lifecycle 位置（Q1）、名詞型別的單位（Q2）、作者撰寫的性質的格式（Q3） | **Q1–Q3** |
| 開放項目（§1） | 31 處：6 處依 Q1–Q3，23 處推得，2 處是實作細節 | — |
| 名詞的 `type`（§2.1） | 照 `bedrock/expression` 的純量型別和 record 的 list；list 的欄位和 enum 的值都是帶 ID 的元素，引用存 ID | 推得：D324、D340、D323 的先例；單位是 **Q2** |
| 公式、Predicate（§2.2） | Rule 的 `expression.formulas`、`expression.predicates`，以 ID 為 key，元素帶 `key`、選填的 `title` | 推得：D324、D343 |
| 決策表（§2.3） | SpecDesk 格式：輸入欄指向名詞、公式、Predicate 或 Lifecycle member；輸出、規則各帶 ID 和 `key`；儲存格是值、值的陣列或區間；guard 留在決策表裡；編譯成完全具體的 bedrock 決策表 | 推得：D306、D313、D343、D344 |
| 例子表（§2.4） | 欄是帶 ID 的元素，指向名詞（輸入）或公式、Predicate、決策表的輸出（預期）；列帶 ID、選填的 `title`、必填的 `source`；拿掉的列就是刪除 | 推得：D318、D321、D324、D345；Lifecycle 位置是 **Q1** |
| 值的佔位（§2.5） | 步驟片段 `{ "value": <例子表的欄 ID> }`，寫入時檢查 | 推得：D250、D328 |
| invariant 錨點（§2.6） | 錨點加 `predicate: <Predicate ID>`，只有 invariant 能寫 | 推得：D312、D324 |
| 範例資料（§2.7） | `noun: <名詞 ID>`，值不符合是 validate 的 error | 推得：D333 |
| 作者撰寫的性質（§2.8） | Rule 的 `expression.properties`：`assume`、`followUp`（由來源輸入改出第二組輸入）、`holds` | **Q3** |
| 證明層（§3.3） | 區間分析（sound）、線性整數算術、有上限的 list 展開；`proveExpression` 回傳證明、反例或沒有完成的原因 | 推得：D345；演算法是實作細節 |
| PBT（§3.4） | 產生器偏向門檻和端點；自動性質四種；縮小；seed 是編譯後定義的 digest | 推得：D347、D328、D337 |
| 邊界、mutation、來源（§3.5–§3.7） | 都只列成資訊；三者產生的「建議的例子列」用同一種形式，不儲存 | 推得：D328、D345、D347 |
| 診斷（§3.9） | 新的診斷碼和 D276 四種的對應表 | 推得：D276、D312、D314、D327、D328 |
| Impact（§4.2） | 值的語意改變沿依賴遞移；例子列是 Impact、pin、D149 的單位 | 推得：D330、D247、D321 |
| 交接（§4.4） | 定義沿依賴遞移展開；`constrains` 加進來的 Rule 和範圍內的 Rule 一樣展開 | 推得：18 §1、D330、D336 |
| 編譯器（§6.1） | 決策表和 expression 的編譯器都放在 specdesk | 推得：D343、D344 |
| 拆分（§10） | W-03b 拆成三個、W-03c、W-03g、W-03h、W-03i 各拆成兩個；共 15 個程式 PR 加確認紀錄的文件 PR | 計畫提案 |

## 原則

沿用 [F-00 設計提案](f00-foundation.md)的 P1–P6（單一事實來源、身分是內部 ID、內嵌元素的 ID 只在同一個持有資源裡保留、分析只看 digest 涵蓋的內容、不合法的狀態在結構上寫不出來、集合語意的陣列寫入時正規化）。這一版另外用到三條：

- **W1 編譯成完全具體的輸入**：SpecDesk 的格式帶引用（ID）和說明，編譯器把引用全部解析掉（名詞的型別內嵌、Lifecycle 的狀態變成 enum、名稱換成 ID 衍生的名稱），交給 bedrock 的輸入沒有任何「外部」的東西（D343、D344）。
- **W2 例子把數字釘在需求上**：工具算出來的值只當參考，不寫進例子的預期；工具提出的建議一律不帶預期值（D328、D347）。
- **W3 資訊和四種診斷分開**：作者沒有宣告過的事（邊界、例子的強度、單調性）只列成資訊，不進 `readiness`；作者宣告過、或兩份權威衝突的事才進 D276 的四種（D265、D276、D328）。

## 1. 開放項目清單

`node docs/rfc/tools/check.mjs` 在 `5af558d8` 列出 34 筆〔待討論〕，加上 decisions.md 第 432 行 D347 的〔待討論〕。下表是其中提到 W-03、而且不在劃線裡的 31 處；分類欄的「Q」是依 §7 的問題，「推得」「實作」照「讀法」。

| # | 位置 | 原文摘要 | 分類 | 本文 |
| --- | --- | --- | --- | --- |
| O1 | 11:40 | 名詞選填的 `type`：寫法照 `bedrock/expression` 的型別 | 推得＋**Q2**（單位） | §2.1 |
| O2 | 11:63 | 公式、Predicate 的欄位形狀 | 推得：D324、D343 | §2.2 |
| O3 | 11:75 | 決策表寫入時拒絕的清單照 SpecDesk 的決策表格式改寫 | 推得：D250 | §2.3 |
| O4 | 11:125 | 值的佔位片段：指向定義、只在有例子表時合法的細節 | 推得：D250、D328 | §2.5 |
| O5 | 11:146 | 例子表和列的欄位、列的軟刪除和更新時照 ID 保留、匯出的 title | 推得＋**Q1**（位置） | §2.4 |
| O6 | 11:205 | 「落在錨定處」怎麼從列的事件序列和預期狀態判斷 | **Q1** | §3.2 |
| O7 | 11:210 | 邊界的定義和證據主張的寫法 | 實作細節（資訊，D328） | §3.5 |
| O8 | 11:211 | 規格 mutation 的提示歸屬、微調的種類、預算 | 推得：D328、D345 | §3.6 |
| O9 | 11:212 | 例子列來源標示的欄位寫法 | 推得：D345、D323 的先例 | §2.4、§3.7 |
| O10 | 11:218 | PBT 的 API、性質的撰寫格式、自動性質的清單、預算 | **Q3**（撰寫格式）＋推得 | §2.8、§3.4 |
| O11 | 11:323 | 錨點上引用 Predicate 的欄位寫法 | 推得：D312、D324 | §2.6 |
| O12 | 11:382 | 建議的例子列和提示的形式、提示的歸屬 | 推得：D347、D328 | §3.7 |
| O13 | 11:385 | W-03 新增的診斷碼和歸屬清單 | 推得：D276 等 | §3.9 |
| O14 | 11:400 | 多節點豁免綁定欄位的形狀 | 推得：D329、D353 | §4.3 |
| O15 | 11:455 | 決策表的編譯器放在 bedrock 還是 specdesk | 推得：D343、D344 | §6.1 |
| O16 | 11:461 | 決策表的欄位和 JSON 形狀、儲存格和區間、條件的引用、guard、預算和上限 | 推得：D306、D313、D343 | §2.3、§3.11 |
| O17 | 11:485 | 方塊代數的預算、上限和超過時的處理 | 推得：D326、D312（數值是實作細節） | §3.11 |
| O18 | 11:497 | `guards` 在 SpecDesk 決策表格式裡的寫法 | 推得：D323、D343 | §2.3 |
| O19 | 18:20 | `constrains` 加進來的 Rule 要不要展開、所屬 Feature 是否只列參照 | 推得：D336 | §4.4 |
| O20 | 18:77 | 結構化內文在交接裡的展開、新欄位、證據層級 | 推得：18 §1、D330 | §4.4 |
| O21 | 19:43 | 範例資料以名詞當型別的欄位寫法 | 推得：D333 | §2.7 |
| O22 | 21:51 | 完整的來源 → 目標表、存放位置、解析方式 | 推得：D324、D333 | §4.1 |
| O23 | 21:140 | 依賴圖怎麼算、例子列以列還是 Scenario 為單位 | 推得：D330、D247、D321 | §4.2 |
| O24 | 24:65 | 工具的名稱、參數、查名稱的讀取工具 | 實作細節（24 §1：名稱在實作時決定） | §5 |
| O25 | 26:150 | Operation Contract 放在哪一層 | 推得：不屬於 W-03（backlog §11） | §8 |
| O26 | 26:199 | PBT 的 API、撰寫格式、自動性質的清單和預算（同 O10） | **Q3**＋推得 | §2.8、§3.4 |
| O27 | 26:201 | 證明能力的演算法、API、放在哪個 subpath | 推得：D311、D345 | §3.3、§6.2 |
| O28 | 26:205 | 欄位層級的具體語法（JSON 形狀、例子表的欄位、invariant 錨點的 `predicate`） | 推得（由 §2 各節回答） | §2 |
| O29 | 26:228 | verdifold 是否改用 expression、merifold 是否依賴它 | 推得：D305、D307、D326 | §6.3 |
| O30 | 27:86 | 多重綁定的欄位形狀（同 O14） | 推得：D329 | §4.3 |
| O31 | decisions:432 | D347 的 API、撰寫格式、清單、預算（同 O10） | **Q3**＋推得 | §2.8、§3.4 |

- **統計**：依 True Decision 的 6 處（O1 依 Q2；O5、O6 依 Q1；O10、O26、O31 是同一件事，依 Q3）、推得 23 處、實作細節 2 處（O7、O24）。三個問題各自獨立。
- 有關、沒有算進 31 處的：11:487（和 O3 是同一件事，在 §8 一起改）；26:126（§7「待研究」的標題，7.1、7.3 由 W-03 回答，7.2 的 Operation Contract 仍在 backlog，標題維持）；26:205 同一行的第二個標記；16:11（OpenAPI 引用名詞的寫法，第 4 階段）。

## 2. 資料格式

檔案是內部格式（D54），對外以 MCP 的輸入為準。下面每一節先寫存放的格式，再寫 MCP 的 key 檢視（以名稱和 `key` 代替 ID，寫入時換成 ID，和 Lifecycle 的 key 檢視相同，D323、D342）。

### 2.1 名詞的 `type`（O1）

存放的格式：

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
  "key": "paymentMethod",
  "title": "付款方式",
  "definition": [{ "text": "顧客選的付款方式。" }],
  "type": { "type": "enum", "values": [
    { "id": "<enum 值 ID：card>", "key": "card", "title": "信用卡" },
    { "id": "<enum 值 ID：cashOnDelivery>", "key": "cashOnDelivery", "title": "貨到付款" }
  ] }
}
```

- **型別**：`boolean`、`integer`、`decimal`（`scale`）、`money`（`currency`、`scale`）、`enum`，以及 record 的 `list`（`maxItems` 選填）；數值可以有 `min`、`max`（十進位字串）。這是 `bedrock/expression` 現有的型別，涵蓋 D306 列的欄位、型別、範圍、精度、列舉（推得：D306、D326 第 5 點的純量型別統一放在 core；11:40 草案的方向）。單位見 Q2。
- **list 的欄位和 enum 的值是帶 ID 的元素**（推得：D324 第 2 點、P2、D323 的先例）：公式的 `{ "field" }`、決策表和例子表的儲存格、例子列的 list 值都會引用它們；存名稱的話，改名就要逐一改寫引用，這正是 D324 拿掉「名稱就是契約」要避免的事。Lifecycle 的狀態已經這樣做（決策表的 Lifecycle 欄存狀態 ID，F-04b）。
  - `key` 是英文識別名稱（`^[a-z][A-Za-z0-9]*$`），在同一個名詞裡不重複；`title` 選填，一行。
  - 欄位和 enum 值的 `key` 是資料契約：由名詞產生的 JSON Schema 和範例資料的值用 `key`（D333、D340），所以名詞的 digest 包含它們（D340 的理由）。改了 `key`，以這個名詞當型別、而且寫了舊 `key` 的範例資料變成 validate 的 error，這是預期的。
  - 陣列保留作者的順序（顯示和 JSON Schema 的欄位順序）；分析時 enum 值的順序照 ID 衍生的名稱，改 `key` 不改變結果（D337、P4）。
- **寫入時拒絕**（11 §2，D250：名詞本身看得出來）：型別的形狀不對、`min` 大於 `max`、範圍或格點不合 `scale`、enum 沒有值、欄位或 enum 值的 `key` 重複、元素 ID 重複或格式不對。F-02 的 `semantic.noun_type_not_supported` 拿掉。
- **key 檢視**：`"fields": [{ "key": "unitPrice", "title": "單價", "type": … }]`；enum 的值可以只寫 `key`（`"values": ["card", "cashOnDelivery"]`）。整份取代時元素依 `id` 對應，沒有 `id` 時依同一個名詞裡同 `key` 的元素沿用 ID，找不到的是新元素（推得：D342 的規則）。

### 2.2 公式和 Predicate（O2）

Rule 的選填欄位 `expression`，`formulas`、`predicates` 以 ID 為 key（F-00 §3.5）：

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

- **元素**：公式 `{ key, title?, type, expression }`，Predicate `{ key, title?, predicate }`。`key` 進 Workspace 的名稱空間（D324 第 3 點、D341）；`title` 選填，沒有時顯示 `key`（實作細節）。說明寫在 statement，不另外放 `description`（D261：statement 是摘要）。
- **運算式**：形狀照 `bedrock/expression` 的 `ExpressionNode`、`ExpressionPredicate`，引用改成 ID：`{ "noun": <名詞 ID> }`、`{ "formula": <公式 ID> }`、`{ "predicate": <Predicate ID> }`、`{ "field": <欄位 ID> }`、`sum` 的 `list` 是 list 名詞的 ID、enum 字面值的 `value` 是 enum 值的 ID（推得：D324 第 2 點）。
- **型別**：公式的 `type` 是純量型別，或 `{ "noun": <名詞 ID> }` 沿用一個純量名詞的型別（實作細節：讓 API 也會用到的 enum 只定義一次，D313；編譯時內嵌）。
- **一條 Rule 可以有多個公式和 Predicate**（輔助的中間值）；粒度寫進撰寫方法：一條 Rule 一條業務規則（W-03j）。
- **寫入時拒絕**（D250）：形狀不對；元素的 `key` 在這條 Rule 裡重複；引用的格式不是 ID；閉包都在這條 Rule 裡時的型別、幣別、scale、循環錯誤（`defineExpression` 在同一個資源上找得到）。閉包用到別的資源時，同樣的錯誤是 validate 的 error（D110、21 §4）。
- **key 檢視**：`"formulas": { "shipping": { "title": "運費", "type": …, "expression": { …, "args": [{ "formula": "discounted" }, …] } } }`，`id` 放在元素裡；引用寫名稱，enum 字面值寫值的 `key`。

### 2.3 決策表（O3、O16、O18）

Rule 的 `decisionTable`，SpecDesk 的格式（D343）。key 檢視（MCP 寫的樣子）：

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
    { "key": "mismatch", "when": { "amountMatchesTotal": false }, "then": { "allowed": false, "reason": "amountMismatch" } },
    { "key": "codLimit", "when": { "paymentMethod": "cashOnDelivery", "total": { "gt": "20000" } }, "then": { "allowed": false, "reason": "cashOnDeliveryLimit" } },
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
      "then": { "<輸出 ID：allowed>": false, "<輸出 ID：reason>": "<enum 值 ID：cashOnDeliveryLimit>" } }
  ],
  "guards": [{ "event": "<事件 ID：paymentAccepted>", "output": "<輸出 ID：allowed>", "values": [true] }]
}
```

- **輸入欄一律指向定義**（推得：D306「決策表的 domain、公式輸入、Scenario 的數值都引用同一份」、D313「名詞是資料形狀的唯一來源」）：`source` 是 `{ noun }`、`{ formula }`、`{ predicate }`，或 Lifecycle 的 member `{ lifecycleId, member? }`（member 路徑，根是 FSM 時省略，和現在相同）。沒有表格自己寫的 domain。
  - 另一個理由：例子列只綁名詞（D318），表格自己寫的欄永遠沒有值可以餵，例子求不出這張表的結果（§3.1）。結束條件 3 的 `project-state-ops` 的 `op`（17 種操作）、`git-failure` 的 `gitOp`、`signal` 因此要改寫成名詞；權限類的表（D262）本來就需要一份「操作」的定義，這是合理的單一來源。
  - 一張表不能有兩個欄指向同一個來源（寫入時拒絕）；欄沒有自己的 `key`，顯示和 key 檢視用來源的名稱，Lifecycle 欄用 member 的 `key` 路徑（例如 `setup`），根是 FSM 時用根機器的 `key`。同一張表裡兩個欄的顯示名稱相同（例如名詞 `setup` 和 member `setup`）時寫入拒絕，作者改其中一個的 `key`（實作細節）。
- **輸出**：`{ id, key, title?, type }`，`type` 是純量型別或 `{ noun }`；`key` 在表內不重複，不進名稱空間（D324 只列名詞、公式、Predicate、決策表）。例子表用「表 + 輸出」引用（key 檢視寫 `paymentDecision.allowed`）。
- **規則**：`{ id, key, title?, when?, then }`，順序有意義（first）；`when` 以欄 ID 為 key，沒寫的欄是任何值，沒有 `when` 是全部；`then` 給每個輸出一個值。規則和輸出各帶 ID 和 `key`（推得：D343「元素帶內部 ID 和 `key`」），`key` 的寫法和其他元素相同，所以 `read@configuring` 這種寫法要改成 `readConfiguring`。
- **儲存格**：boolean 寫 `true`、`false`；enum 和 Lifecycle 欄寫值或狀態的 ID；數值寫單一的十進位字串，或區間 `{ "gt" | "gte": <下界>, "lt" | "lte": <上界> }`（一邊或兩邊）；以上都可以寫成陣列表示聯集。結構用物件，不用 `"[1000, 20000)"` 這種字串語法（推得：D324「解析只在輸入邊界」的原則）。
  - 數值在格點上判斷：格點是欄的來源型別的 `10^-scale`（integer 是 1），沒寫 `min`、`max` 的一邊延伸到無限大（D326 第 2 點，和第二版 §2.4 相同）。
- **不可能的組合**：`infeasible: [{ id, when, why }]`，`why` 是片段陣列（實作細節：常要引用另一條 Rule），理由留在 SpecDesk 的格式（D344 第 4 點）。
- **hit policy**：`unique`、`first`、`deny-overrides`；deny-overrides 另外寫 `deny: { output: <輸出 ID>, values: […] }`（D235、D326 第 3 點）。
- **guard 留在決策表裡**（推得：11 §8「在 SpecDesk 的決策表格式裡的寫法」、D307）：`guards: [{ event: <事件 ID>, output: <輸出 ID>, values: […] }]`，位置和現在相同；`event` 要是同一條 Rule 的 condition 錨點的事件（11 §7.3〔推得〕照舊）。guard 不編譯進 bedrock，由 specdesk 用 bedrock 回傳的「輸出值的區域」判斷（§6.2）。
- **寫入時拒絕的清單**（O3；推得：D250，資源本身看得出來）：
  - 形狀：不認得的欄位；缺 `id`、`key`、`inputs`、`outputs`、`hitPolicy`、`rules`；`inputs`、`outputs` 是空的；元素 ID 格式不對或重複；`key` 不是英文識別名稱、輸出或規則的 `key` 重複。
  - 欄：`source` 不是四種之一、ID 格式不對、兩個欄同一個來源、兩個欄的顯示名稱相同。
  - 規則和不可能的組合：`when` 的 key 不是這張表的欄、`then` 的 key 不是輸出或少了某個輸出、`infeasible[].why` 是空的；區間寫錯（同一邊寫了 `gt` 和 `gte`、兩邊都沒寫、下界大於上界、空陣列）。
  - hit policy：不是三種之一；deny-overrides 沒有 `deny`，或其他 policy 寫了 `deny`；`deny.output` 不是輸出。
  - guard：事件 ID 格式不對、不是這條 Rule 的 condition 錨點的事件（現況）、`output` 不是輸出。
  - 型別在這條 Rule 裡看得出來時的值：輸出直接寫型別時 `then` 和 `deny.values`、`guards[].values` 的值不合型別；欄的來源是同一條 Rule 的 Predicate 或公式時，儲存格的值不合型別。
  - 大小上限：欄、輸出、guard 各 64 個，規則、不可能的組合各 1,000 筆（沿用 P1-20；組合數上限拿掉，D326 不列舉組合）。
- **validate 的 error**（D110，牽涉其他資源）：欄或輸出型別的來源不存在、種類不對（list 名詞、不是純量）；Lifecycle、member、狀態不存在；儲存格的值不在來源的 enum 或狀態裡、數值欄寫了非數值或非數值欄寫了區間、區間端點或單一值不在格點上。已刪除的來源只警告（D110、D257）。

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

- **欄是帶 ID 的元素**（推得：D324 第 2 點、P3）：輸入欄指向名詞（D318），Q1 選 (a) 時也可以指向 Lifecycle 的 member；預期欄指向公式、Predicate 或決策表的輸出（`{ output: <輸出 ID> }`，輸出 ID 本身就決定是哪張表）。列以欄 ID 為 key，所以 Lifecycle 欄和決策表的輸出不需要拼接的字串 key。欄的順序就是顯示的順序。
- **列**：`{ id, title?, source, values, expect }`。
  - `id`：工具配發的 UUIDv7（D321 第 3 點）。整份取代時帶 `id` 的列照 ID 保留；沒有 `id` 的列是新的；沒出現的既有列就是刪除。列沒有軟刪除：拿掉就是刪除，指向它的東西照 D110 處理；格式正確、這個 Scenario 裡沒有別的元素使用的 UUIDv7 可以帶回來當 ID，衝突時寫回自己的版本、刪掉再加回，`@spec:id:` 的追溯都不會斷（推得：D352 的理由、P3、D252 在 D321 之後不再需要刪除標記）。同一個 ID 出現在兩個檔案是 validate 的 error（11 §2〔推得：D57、D321〕）。
  - `title`：選填，一行。匯出的 Scenario 標題是 `<Scenario 的 title>（<列的 title>）`，沒有 `title` 時是 `<Scenario 的 title>（k/n）`（推得：D284 對衍生 Scenario 的寫法、11 §2「一行」）。
  - `source`：必填，`requirement`（預期值照需求寫）或 `derived`（預期值是算出來的、或從別的規格推出來的）。理由：D345 第 5 點要每一列「標明來源」，沒有預設值才不會讓每一列都默默變成可信的一邊（推得：D345、D323 對 `necessary` 必填的先例）。標的是預期值的來源：工具建議的列（§3.7）由人照需求填了預期值，就是 `requirement`。
  - `values`：每個輸入欄都要有值。寫法照 `bedrock/expression` 的輸入（數值是十進位字串，boolean 是 boolean，enum 是值的 ID，list 是以欄位 ID 為 key 的物件陣列）；也可以寫 `{ "fixture": <範例資料 ID> }` 引用範例資料（D333）。
  - `expect`：可以只寫一部分預期欄。
- **寫入時拒絕**（推得：D250、11 §2「例子表本身形狀的錯誤」）：欄重複（同一個來源兩次）、欄的 `source` 不是允許的種類（輸入欄寫了公式、預期欄寫了名詞）、`rows` 是空的、列缺少某個輸入欄的值、`values` 或 `expect` 有不是欄的 key、`source` 沒寫或不是兩種之一、元素 ID 重複或格式不對；Q1 選 (a) 時，同一個 Scenario 既有某份 Lifecycle 的 `eventPath`、又有那份 Lifecycle 的狀態欄；上限（欄 64 個、列 200 列）。
- **validate 的 error**（D318、D110）：欄的來源不存在或種類不對；輸入超出名詞的範圍（D314、D318）；值的型別或 scale 不對、enum 值不屬於那個名詞；範例資料不存在或型別不是這個欄的名詞；Lifecycle、member 或狀態不存在。
- **Lifecycle 位置**：Q1。

### 2.5 值的佔位片段（O4）

- 步驟片段多一種 `{ "value": <例子表的欄 ID> }`，匯出時換成那一列的值。指向欄、不指向定義：欄已經涵蓋名詞、公式、決策表的輸出和 Lifecycle 欄，不需要再寫 `output` 之類的附加欄位（F-00 §5.1 的 `{ value: <定義 ID>, output? }` 改成這樣；11:125 整段是〔待討論〕，所以可以改）。
- **寫入時拒絕**（推得：D250，步驟和例子表在同一個 Scenario）：Scenario 沒有例子表；欄 ID 不是這個例子表的欄；指向預期欄、但有列沒寫那個預期（匯出會缺值）。F-06 的 `semantic.step_value_not_supported` 拿掉。
- 只能指向欄，不能指向沒列在表裡的公式：匯出的值會被產品測試當成預期，不能是工具算的值（推得：D328 的提醒、W2）。
- **匯出的值**（實作細節）：十進位字串照原樣、boolean 寫 `true`／`false`、enum 值和 Lifecycle 狀態寫 `key`、list 寫成一行的 JSON（欄位用 `key`）。數值不加千分位和幣別，產品測試才好解析。
- **MCP 的字串寫法**（實作細節）：`{{value:coupon}}`、`{{value:paymentDecision.allowed}}`，和 `{{ref:}}` 一致（D342），在輸入邊界換成欄 ID。

### 2.6 invariant 錨點連到 Predicate（O11）

```json
{ "lifecycleId": "<Lifecycle ID>", "state": "<狀態 ID：awaitingPayment>", "kind": "invariant", "predicate": "<Predicate ID：couponWithinSubtotal>" }
```

- 錨點加選填的 `predicate`，存 Predicate 的 ID，MCP 寫名稱（推得：D312 第 4 點、D324、F-00 §3.5）。一筆錨點最多一個 Predicate（D312 第 4 點）。
- 寫入時拒絕：非 invariant 的錨點寫了 `predicate`、ID 格式不對（D250）。validate 的 error：Predicate 不存在或不是 Predicate（D110）。
- 錨點清單是集合（11 §7.3），`predicate` 是錨點身分的一部分：同一個位置、不同 Predicate 是兩筆錨點。

### 2.7 範例資料的 `noun`（O21）

```json
{ "name": "大額訂單的明細", "noun": "<名詞 ID：items>", "value": [{ "unitPrice": "20001", "quantity": "1" }] }
```

- 範例資料加選填的 `noun`（推得：D333、F-00 §3.5）。`value` 照名詞產生的 JSON Schema 寫，欄位和 enum 值用 `key`（範例資料是資料，不是規格的引用，D333、D340）。
- 寫入時只檢查 ID 的格式；值不符合名詞、名詞不存在是 validate 的 error，擋 merge（D333）；名詞已刪除只警告。
- 名詞改了型別或欄位、enum 值的 `key`，以它當型別的範例資料受影響，開 `fixture` 分類的影響確認串（D147、D330）。
- 例子列的 `{ "fixture": <ID> }`：範例資料的 `noun` 要是這個欄的名詞，否則 validate 的 error；求值時把 `key` 換成欄位和 enum 值的 ID。

### 2.8 作者撰寫的性質（O10、O26、O31；格式是 Q3）

Q3 的建議 (a)：Rule 的 `expression.properties`，每個性質是 `{ id, key, title?, assume?, followUp?, holds }`。key 檢視：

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
- 第一個性質其實不成立：小計 1000、折價券從 0 變 1 時，折扣後金額從 1000 變 999，運費從 0 變 80，總額從 1000 變成 1079。PBT 會找到它、縮成最小的明細（§3.4），這是需求層級的問題（「多用折價券反而多付錢」），自動推出的性質抓不到，所以 D347 保留作者撰寫的性質。
- 性質不被引用，不進名稱空間，`key` 在這條 Rule 裡不重複（推得：D324 第 3 點只列四種名稱）。
- 反例是已知矛盾（推得：D314 的理由：性質和公式都是權威，彼此衝突）；`assume` 被證明永遠不成立時，性質沒有檢查任何東西，算未完成（比照 D276「到不了的規則」）。

### 2.9 格式版本（D332 和 D343）

- 推得：D332、D343。D343 之後 Workspace 存的是 SpecDesk 自己的格式，bedrock 的格式只是編譯的目標。所以 schema 政策裡 `schemaVersion` 對應的是 SpecDesk 的結構化內文格式；`bedrock/expression`、`bedrock/decision` 的決策表格式各自匯出版本號，給編譯器確認目標版本，bedrock 的格式改了只要改編譯器，不是 Workspace 的 schema 改變（D343 的理由）。
- 第一次公開發佈前 `schemaVersion` 維持 1（D112、F-00 §8），W-03 不寫升級程式；結束條件 3 的兩張決策表 fixture 用一次性的轉換改寫，轉換後的檔案進版控。

### 2.10 完整例子：訂單付款

用批次寫入的 key 檢視表示（24 §1），同一批用 `tmp:` 代號互相引用。模型取自 spike，加上 owner 對 t8 的決定（結帳時就擋下），Q1 照建議 (a)。為了讓決策表的 `total` 有下界，替 `total` 宣告了 `min: "0"`（spike 沒有）。只列有代表性的操作。

```json
{
  "operations": [
    { "op": "create", "kind": "noun", "alias": "tmp:items", "data": { "key": "items", "title": "訂單明細", "definition": "單價和數量的清單，最多 100 筆。",
      "type": { "type": "list", "maxItems": 100, "fields": [
        { "key": "unitPrice", "title": "單價", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } },
        { "key": "quantity", "title": "數量", "type": { "type": "integer", "min": "1" } } ] } } },
    { "op": "create", "kind": "noun", "data": { "key": "coupon", "title": "折價券金額", "definition": "折價券面額。", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } } },
    { "op": "create", "kind": "noun", "data": { "key": "paymentAmount", "title": "付款金額", "definition": "顧客付款的金額。", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } } },
    { "op": "create", "kind": "noun", "data": { "key": "paymentMethod", "title": "付款方式", "definition": "信用卡或貨到付款。", "type": { "type": "enum", "values": [{ "key": "card", "title": "信用卡" }, { "key": "cashOnDelivery", "title": "貨到付款" }] } } },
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
| 邊界覆蓋（資訊） | 免運門檻 `discounted ≥ 1000` 的兩側（999、1000）都有例子；貨到付款上限 `total > 20000` 的兩側（20000、20001）都有例子；`amountMatchesTotal` 的 `eq` 只有差 0、−100、+80 的例子，差 ±1 沒有，列成資訊並附建議的例子列 |
| invariant 錨點 `couponWithinSubtotal` | 「付款被接受」「付款被拒絕」的列都經過 `awaitingPayment`，Predicate 都成立；最後一個 Scenario 的列在 `draft`，不在範圍內。第四列有未豁免的已知矛盾，所以不算依據；修好或豁免後層級是「例子一致（6 列）」 |
| 作者撰寫的性質 `moreCouponNeverRaisesTotal` | 反例（已知矛盾），縮小後是明細 `[{1000, 1}]`、折價券 0 → 1；附兩列建議的例子（預期值留空） |
| 自動性質 | `discounted`、`shipping`、`total` 的範圍由區間分析證明；`subtotal` 對 `quantity` 單調不減（證明）；`total` 對 `coupon` 不單調（資訊，附反例） |

## 3. 檢查和證據

### 3.1 例子的求值流程

每一列（推得：D312 第 5 點、D307「組合在 SpecDesk 做」）：

1. 綁定輸入：名詞的值，範例資料的引用換成值；狀態欄的狀態（Q1 (a)）。
2. 編譯：列用到的閉包（預期欄的定義、它們依賴的公式和 Predicate、決策表的輸入欄依賴的定義、invariant 錨點的 Predicate）編譯成一份 `bedrock/expression` 的定義，名稱用 ID 衍生的名稱（D343、11 §2〔推得：D337、D343〕）。
3. 求值：公式和 Predicate；決策表用 bedrock 的 match，Lifecycle 欄的值來自狀態欄，或 `eventPath` 重放到該點的快照（下一步）。
4. Lifecycle：Scenario 有 `eventPath` 時重放一次（同一個 Scenario 的列共用）。路徑上每個條件事件，如果有 condition Rule 的 guard，用那一刻的快照和這一列的值求那張表：決策結果要產生這個事件，否則 `example.mismatch`（layer `lifecycle`）。預期欄裡的決策表輸出用路徑走完後的快照。
5. 比對：預期和算出的值不同是 `example.mismatch`；輸入都在範圍內、結果超出宣告的範圍是 `formula.result_out_of_range`（D314）；求不出值（缺輸入、除以 0）是 `example.not_evaluable`（D312）；決策沒有規則處理是 `example.decision_gap`（D312 的跨層缺口）。

### 3.2 「落在錨定處」和「例子表都成立」（O6）

D327：範圍是整個 Workspace 裡落在錨定處的例子列，加上 `demonstrates` 錨點所在 Rule 的 Scenario 裡、在那份 Lifecycle 上沒有位置的列；至少一列。照 Q1 (a)：

- **列的位置**：Scenario 有那份 Lifecycle 的 `eventPath` 時，列經過重放的每一個快照（含初始和最後的快照），經過路徑上的每一個事件；重放在第 k 步走不通時只到第 k 步。Scenario 有那份 Lifecycle 的狀態欄時，列在欄寫的狀態（只有那個 member）。兩者都沒有時，列在這份 Lifecycle 上沒有位置。
- **狀態錨點**（member 路徑 m、狀態 s）：列經過的某個快照裡 m 在 s，或狀態欄寫 m 是 s。**事件錨點** e：列的路徑經過 e。
- **經過就算**（推得：D263、D307）：模型不含資料，例子的值沒有隨事件改變的寫法，所以一列的值在整條路徑上視為不變，經過的每個狀態都適用 invariant。這個假設寫進證據的 `assumptions`（D265）。
- **Predicate 求不出值的列**（例如列沒有綁 `coupon`）：
  - 第一部分（依位置進來的列）：不算進範圍，列成資訊。這一列沒有說任何關於 Predicate 的事；把它算成未完成，會讓每個經過 `awaitingPayment` 的例子都被迫綁 `coupon`。
  - 第二部分（`demonstrates` 宣告進來的列）：未完成（D312「求不出值」），因為作者宣告了這一列示範這條 Rule。
- 範圍內每一列的 Predicate 都是 true、範圍至少一列、這些列和 Predicate 依賴的公式和錨點所在的 Rule 都沒有未豁免的已知矛盾，才算 D312 第 4 點的依據；列落在錨定處、Predicate 不成立是已知矛盾（D327 第 2 點，`example.invariant_violated`）。
- 這一節的「第一部分排除、第二部分未完成」是我對 D312 和 D327 的讀法，見 §11。

### 3.3 證明層（D345 (1)–(3)，O27）

- **區間分析**：在格點上對運算式做區間的抽象解釋，每個公式、Predicate 都得到一個包住全部可能值的區間；`mul` 用區間乘法，`sum` 在 list 有 `maxItems` 時是筆數乘每筆的區間，沒有時視項目的正負延伸到無限大，`if` 取兩邊的聯集（條件能縮小時縮小）。sound：不會證錯，可能證不出。
- **線性整數算術的判定程序**：把十進位乘上 `10^scale` 變成整數；`add`、`sub`、乘以常數、`min`、`max`、比較、線性條件的 `if`（拆成情況）、除以常數加捨入（用輔助的整數變數表示）在片段內。全稱的性質用「否定是否可滿足」判斷：不可滿足就證明，可滿足就給格點上的反例。演算法是實作細節（建議精確的有理數 simplex 加分支定界，或 Omega test）；驗收看行為：sound、反例都是合法輸入、片段內在預算內完整（§10 W-03b2）。
- **有上限的展開**：list 宣告了 `maxItems` n 時，把 `sum`、`where` 展開成長度 0 到 n 的情況，每筆的項是線性時整個仍在片段內；`unitPrice × quantity` 這種變數相乘不在片段內，回報「檢查沒有完成」並寫出原因（D345）。
- **哪些性質會試著證明**：公式宣告的範圍（D314）、求值不會失敗（除數不為零）、作者撰寫的性質；if 分支走不走得到（存在性，PBT 的樣本也可以當見證）；單調性用符號分析（sound）。決策表的檢查由方塊代數負責（§6.2）。
- **沒有證出來時的歸屬**（推得：D312 第 5 點、D345）：作者宣告過的主張（範圍、求值不會失敗、撰寫的性質）沒有證明、也沒有反例時，列「檢查沒有完成」，層級照實際顯示（例如「抽樣通過；證明：處理不了（非線性）」）。單調性和分支是工具推出來的資訊，證不出來不產生診斷（W3）。
- **放在哪裡**（推得：D311、D345、D344）：公開的 API 在 `bedrock/expression`（`proveExpression` 改成真的回傳結果、新增值域分析）；格點、區間、有理數這些共用的工具放在內部的 core，`bedrock/decision` 的方塊代數也用。不公開 `bedrock/core`（D311）。

### 3.4 property-based testing（D347，O10）

- **產生器**（D347 (1)(a)）：依名詞的型別、範圍、精度、幣別產生合法的輸入；數值偏向值域端點、0、比較門檻和決策表區間端點的兩側（門檻由 §3.5 的比較位置和呼叫端傳入的區間端點提供）；enum 依序輪流；list 偏向 0 筆、1 筆、`maxItems` 筆。沒有上下界的數值在 `maxDigits` 內取值。
- **自動推出的性質**（D347 (1)(b) 的完整清單）：
  1. 結果在宣告的範圍內：反例是已知矛盾（D314）。
  2. 求值不失敗（除以 0、位數超過上限）：除以 0 的反例是未完成（D312「公式求不出值」）；位數超過上限是「檢查沒有完成」（上限是預算，不代表規格錯）。捨入後的 scale 由 `defineExpression` 的型別檢查在定義時保證（宣告的 scale 放不下時要求明確 `round`），不需要抽樣。
  3. 每個 if 分支走得到：證明走不到（§3.3）時是未完成，比照 D276「到不了的規則」；只是抽樣沒走到時列成資訊。
  4. 結構上的單調性：符號分析證明的單調性列成資訊（層級「證明」）；證不出、而且抽樣找到「這個輸入加一格，結果反而變小」的一對輸入時，也只列成資訊並附那一對（作者沒有宣告單調性，W3）。訂單付款的 `total` 對 `coupon` 就是這種情況。
- **縮小**：找到反例後依序把數值往 0 或下界、list 往較短、enum 往第一個值縮，直到每個值都不能再縮還保持反例；決定性。
- **seed**（推得：D328、D337）：seed 是編譯後定義（ID 衍生的名稱）的 digest，改 `key` 不改變 seed 和結果。
- **結果的標示**（D347 (4)）：先試證明（§3.3），證得出就標「證明」；否則抽樣，沒有反例標「抽樣通過」。「抽樣通過」不是依據的種類（D312）。
- **API**（實作細節，草擬）：`checkExpressionProperties(definition, { properties, thresholds, samples, seed, limits })` 回傳每個性質的 `proved`、`counterexample`（含縮小後的輸入）或 `incomplete`（原因）。性質包括自動推出的和作者撰寫的（§2.8），都是通用的說法，不提 SpecDesk（D344）。
- **SpecDesk 的部分**（D347 (5)）：性質和 Rule 的對應、反例轉成建議的例子列（§3.7）、診斷的歸屬。

### 3.5 邊界覆蓋（D328，O7）

D328 定了這是資訊、不屬於四種；定義是實作細節，可以在 dogfood 時調整。建議：

- **邊界的位置**：一條 Rule 的公式和 Predicate 裡每一個至少一邊是數值的比較（`gt`、`gte`、`lt`、`lte`、`eq`、`neq`），和它的決策表數值欄的每個區間端點、單一值。
- **切換點**：令 d 是比較兩邊在這一列的差（格點 s 是兩邊 scale 較細的一個）。`gte`、`lt` 在 d = −s 和 d = 0 之間翻轉；`gt`、`lte` 在 d = 0 和 d = +s 之間；`eq`、`neq` 兩邊都翻轉，切換點是 −s、0、+s。決策表的 `gt x` 是 x 和 x + s，`gte x` 是 x − s 和 x，依此類推。
- **涵蓋**：每個切換點都有一列落在上面。算列的範圍是整個 Workspace 裡求值時實際算到那個比較的列（if 沒走到的分支不算），和 D327 的理由相同：任何算到它的例子都在檢驗它。
- **名詞和公式宣告的 `min`、`max`** 列成「值域端點」，另外計數（只有端點那一側能有例子）。
- **證據的主張**：「例子 N 列；門檻 k／n 兩側都有例子；值域端點 i／j」，沒涵蓋的列出位置和缺的切換點，附建議的例子列（§3.7）。
- 需要 bedrock 列出比較的位置、求值時回傳比較兩邊的值（W-03b1）。

### 3.6 規格的 mutation 測試（D345 (4)，O8）

- **微調的種類**（推得：D345 寫明「常數、比較子」）：運算式裡的數值字面值 ±s；比較子 `gte`↔`gt`、`lte`↔`lt`；決策表數值儲存格的端點 ±s、開閉互換（`gt`↔`gte`、`lt`↔`lte`）。一次只改一處。
- **抓到**：至少有一列在改過的規格上從一致變成矛盾。範圍是求值時算到被改的位置的列。
- **等價的 mutant**：區間分析證明被改的地方不影響任何可能的輸入（例如門檻在值域外）時排除，不算存活。
- **歸屬**（推得：D328 的比照、D345 稱它為「提示」、W3）：存活的 mutant 列成資訊 `example.weak`，附能分辨兩者的輸入當建議的例子列（§3.7）。超過預算只標「沒有跑完」，也是資訊。
- **在哪裡跑**（實作細節）：讀取工具和 Workbench 按需計算、跨變更集快取（D345 (C)），不放在 validate：結果只是資訊，不影響 merge 和 `readiness`。
- **分工**：產生 mutant、對一組通用的測試向量判斷存活是 bedrock 的通用能力（D345、D344）；把列轉成測試向量、提示的文字是 specdesk。

### 3.7 來源標示和建議的例子列（D345 (5)、D347 (3)，O9、O12）

- **來源標示**的欄位見 §2.4。一致性檢查的矛盾附上這一列的 `source`：`requirement` 時提示「例子照需求寫：先檢查公式或需求本身」，`derived` 時提示「例子是推導的：先檢查例子」。不自動判定誰對，矛盾的歸屬不變（D345）。
- **建議的例子列**：PBT 的反例、沒有涵蓋的邊界、存活的 mutant 都產生同一種建議 `{ values, reason }`：輸入填好，預期留空（D347 (3)、W2）。作者採用時自己填預期、標 `source`。
- **不儲存**（推得：11 §7.5 衍生的 Scenario 不儲存的先例）：建議跟著診斷或讀取結果回傳，Workbench 顯示。建議本身是資訊；附著的診斷照它自己的歸屬（例如性質的反例是已知矛盾）。

### 3.8 D347、D328、D345 的關係

| 能力 | 檢驗什麼 | 輸入從哪裡來 | 結果的歸屬 | 放在哪裡 |
| --- | --- | --- | --- | --- |
| 例子表（D312、D318） | 規格和需求的數字一致 | 作者照需求寫 | 矛盾是已知矛盾 | specdesk |
| PBT（D347：D328 第 2 點的抽樣改成 PBT） | 規格內部一致（範圍、求值、撰寫的性質） | 產生器 | 依性質（§3.4） | 產生器和性質求值在 bedrock，對應在 specdesk |
| 證明（D345 (1)–(3)） | 同上，對全部輸入 | 不需要 | 證得出升級成「證明」 | bedrock |
| 邊界覆蓋（D328 第 1 點） | 例子有沒有站在門檻兩側 | 例子 | 資訊 | specdesk，比較位置來自 bedrock |
| 規格 mutation（D345 (4)） | 例子能不能分辨門檻 ±1 | 例子 | 資訊 | mutant 在 bedrock，判斷和提示在 specdesk |

- PBT 和邊界覆蓋共用同一份「比較的位置」：PBT 用它偏向門檻取值，邊界覆蓋用它檢查例子。
- PBT 的樣本不是例子：沒有照需求寫的預期，不算進邊界覆蓋，也不產生例子的證據（D347「手寫的例子表仍是唯一把數字釘在需求上的東西」）。
- 三個資訊類的結果（邊界、mutation、PBT 反例）產生同一種建議的例子列（§3.7）。

### 3.9 診斷碼和歸屬（O13）

寫入時拒絕用 `semantic.*`；validate 和檢查用功能前綴（第二版 §3 的慣例）。診斷碼本身是實作細節，歸屬是推得。

| 診斷碼 | 層級或種類 | 內容 | 依據 |
| --- | --- | --- | --- |
| `semantic.noun_type_invalid`、`semantic.expression_invalid`、`semantic.decision_table_invalid`、`semantic.examples_invalid`、`semantic.step_value_invalid`、`semantic.anchor_predicate_kind`、`semantic.property_invalid` | 寫入時拒絕 | §2 各節的清單 | D250 |
| `expression.reference_missing`、`expression.reference_kind`、`expression.composition_invalid` | validate error | 定義不存在、種類不對；跨資源組合的型別、幣別、scale 錯誤或循環 | D110、21 §4 |
| `decision_table.source_missing`、`decision_table.source_kind`、`decision_table.cell_type` | validate error | §2.3 的 validate 清單 | D110 |
| `example.column_missing`、`example.column_kind`、`example.value_invalid`、`example.input_out_of_range`、`example.fixture_missing`、`example.fixture_type` | validate error | §2.4 的 validate 清單 | D110、D314、D318、D333 |
| `fixture.noun_missing`、`fixture.value_mismatch` | validate error | 範例資料的名詞不存在、值不符合 | D333 |
| `anchor.predicate_missing`、`anchor.predicate_kind` | validate error | 錨點的 Predicate 不存在、不是 Predicate | D110、D312 |
| `semantic.element_id_duplicate` | validate error | 同一個內嵌元素 ID 在兩個檔案 | 11 §2〔推得：D57、D321〕 |
| 同上的 `*_deleted` | warning | 目標已軟刪除 | D110、D257 |
| `example.mismatch` | 已知矛盾 | 預期和算出不同，`layer` 是 `formula`、`predicate`、`decision`、`lifecycle` | D312 |
| `formula.result_out_of_range` | 已知矛盾 | 來自例子或 PBT 的反例 | D314 |
| `example.invariant_violated` | 已知矛盾 | §3.2 | D327 |
| `property.counterexample` | 已知矛盾 | 作者撰寫的性質不成立 | D314 的比照 |
| `decision_table.contradiction` | 已知矛盾 | unique、deny-overrides 下的矛盾（照舊） | D265、D276 |
| `example.not_evaluable` | 未完成 | 預期求不出值；`demonstrates` 進來的列求不出 invariant 的 Predicate | D312 |
| `example.decision_gap` | 未完成 | 這一列的條件組合沒有規則處理 | D312 |
| `formula.evaluation_failure` | 未完成 | PBT 找到合法輸入讓公式除以 0 | D312 |
| `formula.branch_unreachable`、`property.vacuous` | 未完成 | 證明 if 分支走不到、`assume` 永遠不成立 | D276 的比照 |
| `decision_table.gap`、`decision_table.unreachable_rule`、`decision_table.ineffective_rule` | 未完成 | 照舊 | D276 |
| `decision_table.check_incomplete`、`example.evaluation_incomplete`、`formula.sampling_incomplete`、`formula.proof_incomplete`、`expression.limit` | 檢查沒有完成 | 預算用完；宣告過的主張證不出也沒有反例（§3.3） | D312、D345 |
| `decision_table.overlap`（輸出相同）、`example.boundary_uncovered`、`example.weak`、`formula.branch_not_sampled`、`formula.not_monotone`、`formula.monotone`、`example.invariant_out_of_scope` | 資訊 | 不屬於四種；可以附建議的例子列 | D276、D328、D345、W3 |

- 已刪除的來源持有的引用照 D257 降成 warning；merge 前的驗證只看 error（22 §3）。
- 已知矛盾、未完成、檢查沒有完成都不擋 merge（D265）；已知矛盾擋 G2，可以豁免（§4.3）。
- 建議性診斷的 `kind` 用現有的五個值（`src/domain/diagnostic-kinds.ts`：`unfinished`、`checkIncomplete`、`knownContradiction`、`coverageGap`、`information`），上表的「資訊」就是 `information`。

### 3.10 證據層級和檢查標示

- 每一項證據帶 `kind`（D264 的種類）、`level`（`structure`、`examples`、`sampled`、`proved`）、`claim`、`assumptions`（推得：D265、D306、D312）。
- 決策表通過檢查器的依據層級是 `proved`（方塊代數在格點上精確），假設寫「欄各自獨立取值，不推論公式之間的關聯；可能多報缺口，不會漏報」。
- invariant 錨點連到 Predicate 時層級是 `examples`，主張寫列數，假設寫「例子的值在整條事件序列上視為不變」（§3.2）。
- 公式本身沒有依據的種類：證明和抽樣的結果是層級的顯示，Rule 要算有驗證依據，仍要 Scenario、決策表、invariant 錨點或人接受的其他依據（D264、D312「抽樣通過不是依據的種類」）。
- **檢查標示**新增一種來源（推得：D265）：例子表的每一列在公式、決策表和 Lifecycle 上都一致時，標在這個 Scenario `demonstrates` 的 Rule 的 Scenario 格，寫「例子表 N 列在公式、決策表和 Lifecycle 上求值一致」。

### 3.11 預算（O16、O17）

數值是實作細節，實作時量測後調整；行為是推得。

| 項目 | 建議的數值 | 超過時 |
| --- | --- | --- |
| 一次編譯的定義 | `bedrock/expression` 的預設（節點 10,000、深度 64、位數 1,000） | `expression.limit`（檢查沒有完成）；編譯之前就用完時拒絕寫入（比照 11 §7.2〔推得：D250〕） |
| 例子表 | 每個 Scenario 最多 200 列；每一列求值 100,000 work | 寫入拒絕；求值超過是 `example.evaluation_incomplete` |
| validate 的求值總量 | 一次 validate 共用 20,000,000 work | 沒算到的部分是檢查沒有完成 |
| PBT | 每個性質 200 個樣本、縮小 500 步，共用上面的總量 | `formula.sampling_incomplete` |
| 證明 | 每個性質的分支定界節點 10,000、情況拆分 1,024 | `formula.proof_incomplete`，附原因 |
| 方塊代數 | 工作集最多 100,000 個方塊 | 改用 solver 判斷有沒有缺口、矛盾，附一個見證（D326「solver 只當交叉驗證和後援」）；solver 也超過預算時 `decision_table.check_incomplete`，已經得到的區域照列、標明不完整（D312） |
| 決策表的大小 | 欄、輸出、guard 各 64，規則、不可能的組合各 1,000 | 寫入拒絕 |
| 規格 mutation | 每條 Rule 200 個 mutant | 標「沒有跑完」（資訊） |

## 4. 引用、Impact、交接

### 4.1 結構性引用表（O22）

21 §2 的「F 之後的結構性引用」加上這些列（推得：D324、D333、D95；解析的一般規則是 D110）：

| 來源 → 目標 | 存放位置 | 解析 |
| --- | --- | --- |
| 運算式的 `noun`、`formula`、`predicate`、`sum.list` → 名詞、公式、Predicate | Rule | 一般規則；種類不對（把公式當名詞）是 error |
| 運算式的 `field`、enum 字面值 → 名詞的欄位、enum 值 | Rule | 兩層：名詞，加上裡面的元素 |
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

- 帶 ID 的內嵌元素（公式、Predicate、決策表、決策表的輸出、名詞的欄位和 enum 值、例子表的欄和列）都是衍生索引的節點，記下所在的資源（21 §2〔推得：D110、D323〕）。

### 4.2 依賴圖和 Impact（O23）

- **依賴圖**（推得：D330）：節點是名詞（含欄位、enum 值）、公式、Predicate、決策表、例子列；邊來自編譯後的 `getExpressionDependencies`、決策表輸入欄的來源和輸出的名詞型別、例子表的欄、invariant 錨點的 Predicate、性質的引用。整個 Workspace 一張圖，從衍生索引算，可以重建。
- **值的語意改變**：名詞的 `type`；公式或 Predicate 的運算式和型別；決策表的欄、輸出、規則、不可能的組合、hit policy、guard。依賴它的定義、例子列和持有它們的節點都受影響（D330）。只改 `key`、`title`、statement、`infeasible[].why` 是說明文字，照 D147 只讓直接引用的一方受影響；只改 `notes`、順序、`derivedFrom` 不算（D254、D271）。
- **例子列是單位**（推得：D247 的節點粒度原則、D321 第 3 點「列是 Scenario 的內嵌節點」、D330 把例子列列為受影響的一方）：Impact 列出受影響的列和它的 Scenario；D149「這個變更集也改到它」和 D152「上游又被修改」以列判斷；交接的 `pinned.resources` 每一列一筆 digest；Review 可以錨定 `{ node: <列 ID> }`。
  - 列的 digest 是列的全部內容（列沒有 `notes`）；Scenario 本身的 digest 不含 `examples.rows`，含欄的清單（比照 D247 時 Feature 的 digest 不含內嵌的 Rule）。只改列的順序不算修改（D254 的比照）。
- 決策表的修改另外附 `compareDecisionTables` 的行為差異，只是附加資訊，不縮小範圍（比照 D243 對 Lifecycle 的處理）。

### 4.3 多節點豁免的綁定（O14、O30）

D329 定了內容（每個牽涉節點的 digest 加上矛盾的識別）；形狀照現有的歸檔格式推得（`src/platform/reviews/archive-format.ts` 的 Decision 帶 `seen.anchor`、`seen.digest`）：

```json
"decision": {
  "kind": "waiver",
  "binds": [
    { "node": "<Scenario ID>", "row": "<列 ID>", "digest": "sha256:…" },
    { "node": "<Rule ID：shipping>", "digest": "sha256:…" }
  ],
  "finding": { "code": "example.mismatch", "node": "<Scenario ID>", "path": "/examples/rows/<列 ID>/expect/<欄 ID：shipping>" },
  "author": { … }, "body": "…", "recordedAt": "…", "seen": { … }
}
```

- `kind`：`waiver`（豁免）或 `acceptedEvidence`（接受為驗證依據），D278 的兩種。
- `binds`：每個牽涉的節點一筆；例子列寫 `node`（Scenario）加 `row`，其他寫 `node`。Lifecycle 用行為投影的 digest（D323、D339）。
- `finding`：診斷碼和位置；位置用 validate 那一層的元素 ID 位置，改 `key` 不改變（D353 的分界）。
- 任何一個 digest 改變，或那個 `finding` 不再出現，豁免就失效（D329）。只牽涉一個節點的豁免是 `binds` 只有一筆，不另外有一種寫法。
- 這是永久格式（D329）；歸檔的 `ARCHIVE_FORMAT` 照現在的規則處理（發佈前維持 1）。

### 4.4 交接（O19、O20）

- **`constrains` 加進來的 Rule**（O19；推得：D336、18 §2.1）：D336 把「`constrains` 指向它或它的 Rule 的 Rule」放進展開規則第 1 步，它們就是範圍內的項目，和範圍內的其他 Rule 一樣沿結構性引用展開（錨點的 Lifecycle、定義）；它所屬的 Feature 不在範圍內，只列參照，不展開那個 Feature 的其他 Rule（F-00 的建議）。
- **定義沿依賴遞移展開**（O20；推得：18 §1「精確、完整」、D330）：範圍內的 Rule、Scenario 引用到的定義，加上它們依賴的全部定義（依賴閉包）。公式少了依賴就算不出來，Developer Agent 不該自己去找。只展開定義本身和持有它的 Rule 的參照，不展開那條 Rule 的其他內容或它所在的 Feature。18 §2.1「再走一步，不遞迴」是第 1 階段的結構性引用（Lifecycle）的規則，不改。
- **新欄位**（草擬）：

  ```text
  nouns[]: { ref, key, title, definition, type?, jsonSchema? }          # digest 列進 pinned
  definitions[]: { ref, kind, key, title?, holder, text, dependencies[], analysis? }
                                                                          # kind 是 formula、predicate、decisionTable；text 是由結構產生的文字（D306）；
                                                                          # analysis 是值域、證明結果、決策表的區域
  items[] 的 Scenario: + examples: { columns[], rows[{ ref, title, source, values, expect, results, position }] }
                                                                          # 列的 digest 列進 pinned
  items[] 的 Rule: + evidence[]: { kind, level, claim, assumptions }
  readiness.blocking[]、advisory[]: + finding { code, node, path }, waiver?
  ```

- **假設說明**加上三條：決策表的欄各自獨立取值；「抽樣通過」不是證明；例子的值在整條事件序列上視為不變（推得：D263 的寫法、D312、§3.2）。
- **結構化內容是權威**（D261）的說明擴大到公式、Predicate、決策表和例子表（推得：D261、D312）。
- **Rule 搬進搬出範圍**（18 §2.1〔推得：D281、D254、D321〕）：`pinned` 另外記展開後的節點清單，讀取時節點清單不同也標成過期。
- 狀態欄（Q1 (a)）引用的 Lifecycle 和 `eventPath` 一樣加進 `lifecycles[]`。

## 5. MCP 和 HTTP（O24）

工具名稱照 24 §1 在實作時決定；能力是推得。

- **批次寫入**（`write_semantic_nodes`）：名詞的 `type`；Rule 的 `expression`（含 `properties`）、`decisionTable`（含 `guards`）；錨點的 `predicate`；Scenario 的 `examples`；步驟的 `{{value:}}`。key 檢視的規則照 D342（元素依 `id`，沒有 `id` 依同範圍的 `key`；例子列沒有 `key`，沒有 `id` 就是新的列）和 D352（認得格式正確的 UUIDv7）。範例資料的 `noun` 走範例資料的工具。
- **查名稱**（`list_names`，推得：D324 的全域名稱空間需要它）：依前綴或種類列出名稱、種類、型別摘要、持有它的節點、被引用的次數；只列沒刪除的定義（D341）。
- **試算**（`evaluate_expressions`，D328 第 3 點）：在變更集上對給定的輸入（名詞的值、範例資料、狀態）算公式、Predicate 和決策表，不寫入；工具說明寫明預期值要從需求寫。
- **讀取**：`get_semantic_node` 對 Rule 附上編譯後的依賴、由結構產生的文字（D306）、值域、證明和抽樣的結果、決策表的區域；對 Scenario 附上每一列的求值結果、位置、邊界、建議的例子列；名詞附上 JSON Schema 和被誰引用。`validate_change_set`、`get_impact`（含遞移的原因、決策表的行為差異）、`get_changes`。
- **Gherkin 匯出**（HTTP，D59）：例子表每一列一個 Scenario（§2.4、§2.5）。
- **權限**（D130、D243）：結構化內文都屬於 `semantic`；範例資料仍是 `fixture`。

## 6. bedrock 和 specdesk 的分工

### 6.1 編譯器的位置（O15）

- **決策表和 expression 的編譯器都放在 specdesk**（推得：D343、D344、11 §7.2〔推得：D325、D337〕的先例）。編譯器讀的是 SpecDesk 的格式：節點和定義的 ID、Lifecycle 元素、理由文字、guard，這些照 D344 第 2 點不能進 bedrock；它的工作是解析 SpecDesk 的引用，用 SpecDesk 的詞彙才說得清楚（D344 第 3 點的判準）。
- 編譯的結果是完全具體的 bedrock 輸入（W1）：名詞型別內嵌、Predicate 欄是 boolean、公式欄是公式宣告的型別、Lifecycle 欄是以狀態的 ID 衍生名稱為值的 enum、名稱一律是 ID 衍生的名稱。所以 bedrock 的決策表格式不需要第二版 §6 的 `external` 值域。

### 6.2 bedrock 的新 API（O27）

草擬，實作時可以調整；公開 API 和文件都不提 SpecDesk（D344）：

- **core（內部）**：純量型別（含 enum、list 的欄位）、格點和區間、精確有理數（D326 第 5 點、D311）。
- **`bedrock/expression`**：只檢查形狀的入口；格式版本；由型別產生 JSON Schema；列出比較的位置、求值時回傳比較兩邊的值；值域分析；`proveExpression`（證明、反例、沒有完成和原因）；`checkExpressionProperties`（PBT、縮小、撰寫的性質）；產生運算式的 mutant。
- **`bedrock/decision`**：decimal、money 的值域（D326 第 5 點，既有 `number`、`integer` 不變）；決策表的格式（輸入、輸出、hit policy、規則、不可能的組合，不帶理由，D344 第 4 點）和版本；`defineDecisionTable`；`matchDecisionTable`；`analyzeDecisionTable`（缺口、重疊、矛盾、到不了、不會生效、每條規則和每個輸出值的區域，接受額外排除的區域，給 P1-33）；`compareDecisionTables`；產生決策表的 mutant。guard 的判斷由 specdesk 用「輸出值的區域」組合。

### 6.3 verdifold、merifold 和 expression（O29）

推得：D305、D307、D326 第 5 點、26 §7.1。

- decision 不改用 expression 的運算式：分工維持「expression 算值、decision 選結果」；決策表的儲存格只做比對，數值的來源是 expression 算出來的值，由 specdesk 組合。把算術搬進 decision 會讓 solver 失去現在能證明的片段（26 §7.1「不放寬 Verdifold 現有的驗證契約」）。共用的是 core 的純量型別、十進位和格點（D326 第 5 點），Predicate 的形狀本來就相同。
- lifecycle 不依賴 expression：merifold 只用 ID 引用、不求值（D307）。
- 26 §8.2 的「還沒決定的部分」因此可以劃掉，附上這兩點。

## 7. 給 owner 的問題（True Decision）

每一題的第一個選項是建議。三題互相獨立。

### Q1 例子列的 Lifecycle 位置怎麼寫（D318、D327；O5、O6）

例子列要知道自己落在 Lifecycle 的哪裡，才能檢查 guard（決策產生的條件事件）和判斷 invariant 錨點的範圍（D327）。現在 Scenario 有選填的 `eventPath`（事件不能是空的，11 §7.5），列沒有自己的位置。

- **(a) Scenario 的 `eventPath`，加上 Lifecycle 的狀態欄**（建議）：同一個 Scenario 的列共用 `eventPath`；另外允許輸入欄指向 Lifecycle 的 member，列直接寫那個 member 的狀態。同一份 Lifecycle 在一個 Scenario 裡只能用其中一種。
- (b) 只用 Scenario 的 `eventPath`。
- (c) 每一列可以有自己的事件序列（第二版草案的 `lifecycle: { events, state }`），沒寫時用 Scenario 的 `eventPath`。

用三個例子看差別：

| 例子 | (a) | (b) | (c) |
| --- | --- | --- | --- |
| 訂單付款：有的列被接受、有的被拒絕 | 兩個 Scenario：「付款被接受」路徑 `submit, paymentAccepted`，「付款被拒絕」路徑 `submit, paymentRejected` | 同 (a) | 一個 Scenario，被拒絕的列寫 `"lifecycle": { "events": ["submit", "paymentRejected"] }` |
| 權限表（D262）：「已封存的專案不能 merge」 | 一個 Scenario，欄 `operation`、`setup`、`arch`，列 `{ "operation": "mergeChangeSet", "setup": "normal", "arch": "archived" }`，預期 `projectAccess.allowed = no` | 每一種狀態組合一個 Scenario，各寫一條走到那個狀態的事件路徑 | 每一列寫一條走到那個狀態的路徑 |
| t8：折價券超過小計，訂單停在購物車 | 狀態欄寫 `draft` | 沒辦法寫（路徑不能是空的），列沒有位置，只能靠 `demonstrates` 進 invariant 的範圍 | `"events": []`，要另外放寬「路徑不能是空的」 |

權限表的 (a) 寫法：

```json
"examples": {
  "inputs": ["operation", { "lifecycleId": "<Lifecycle ID：project>", "member": ["setup"] }, { "lifecycleId": "<Lifecycle ID：project>", "member": ["arch"] }],
  "expects": ["projectAccess.allowed"],
  "rows": [
    { "title": "已封存的專案不能 merge", "source": "requirement",
      "values": { "operation": "mergeChangeSet", "setup": "normal", "arch": "archived" },
      "expect": { "projectAccess.allowed": "no" } }
  ]
}
```

- 取捨：
  - (a) 多一種欄，換來權限表和「停在某個狀態」的例子寫得自然；specdesk 自己的規格最常見的結構化內容就是 D262 的權限表。同一份 Lifecycle 只能用一種寫法，語意不會有「這個狀態是路徑上的哪一刻」的歧義。代價是 D318 的「一列是一組綁到名詞的值」要擴充成「名詞或 Lifecycle 狀態的值」。
  - (b) 最簡單，照 D318 的字面；權限表的例子要為每一種狀態寫路徑，t8 這種停在初始狀態的例子沒有位置。
  - (c) 最有彈性；但列的事件序列和步驟敘述的路徑可能不同（匯出的 Gherkin 步驟寫「付款被接受」，某一列卻走拒絕的路徑），列的條件事件和決策結果重複寫了一次，空的路徑要另開例外。權限表仍然要寫路徑。
- 會推翻建議的證據：dogfood 時常常需要同一張表的列走不同的路徑，而拆成多個 Scenario 讓人讀不懂。之後加上 (c) 的每一列路徑是相容的擴充（新的選填欄位）。
- 選 (a) 要記成新的決定（擴充 D318）；選 (b) 不用改決定；選 (c) 要修訂 11 §7.5 的「`events` 不能是空的」對例子列的適用。

### Q2 名詞型別的「單位」（D306、D321 第 2 點；O1）

D321 第 2 點寫名詞「可以帶型別（D306 的欄位、型別、單位、範圍、精度、列舉）」，11:40 又寫「寫法照 `bedrock/expression` 的型別」，而 `bedrock/expression` 只有 money 的幣別，沒有一般的單位。兩句要選一個方向。

- **(a) W-03 只支援 money 的幣別，一般的單位之後再加**（建議）。
- (b) integer、decimal 可以帶不透明的單位標籤，規則和幣別相同。
- (c) 量綱分析：integer、decimal、money 帶單位的次方表，乘除時合成。

用運費依重量計算的例子：`parcelWeight`（公斤）、`packagingWeight`（公克）、`feePerKg`（每公斤的運費）。

| 寫法 | `parcelWeight + packagingWeight`（公斤加公克，寫錯了） | `parcelWeight × feePerKg`（應該合法） |
| --- | --- | --- |
| (a) `{ "type": "decimal", "scale": 3, "min": "0" }`，單位寫在 `definition` | 型別檢查通過；要靠照需求寫的例子才抓得到 | 合法（decimal × money） |
| (b) `{ "type": "decimal", "scale": 3, "unit": "kg" }`、`"unit": "g"` | `UNIT_MISMATCH` | 帶單位乘帶單位要嘛是型別錯誤（比照「金額乘金額」），要嘛另訂一條任意的規則；作者為了寫得出來只好拿掉一邊的單位，檢查跟著消失 |
| (c) `"unit": { "kg": 1 }`、`"unit": { "g": 1 }`、`feePerKg` 是 `{ "type": "money", "currency": "TWD", "scale": 0, "unit": { "kg": -1 } }` | `UNIT_MISMATCH`；換算要寫帶單位的字面值 `{ "kg": 1, "g": -1 }` 的 0.001 | 合法，結果是 TWD |

- 取捨：
  - (a) 沒有新的型別規則；之後加上選填的 `unit` 是相容的擴充，既有的名詞照樣有效（沒有單位）。代價是 D306 列的「單位」暫時只涵蓋幣別。
  - (b) 便宜，抓得到「公斤加公克」；但擋住費率乘數量這類合法的計算，是半套的做法，不建議。
  - (c) 是有單位時正確的終態；bedrock 的型別檢查要加單位的代數、帶單位的字面值、JSON Schema 的 `x-bedrock-unit`、MCP 的單位字串（例如 `TWD/kg`）解析；換算和單位的命名（`kg` 還是 `kilogram`）要另外約定。
- 建議 (a)：訂單付款和 specdesk 自己的規格（大小上限、次數、天數多半只做比較，不跨單位計算）目前沒有用例，(c) 的設計面（字面值、換算、命名）應該由實際的案例決定；延後不會讓之後的資料要轉換。owner 要在 W-03 就有單位時，建議 (c)，不建議 (b)。
- 會推翻建議的證據：dogfood 的規格裡出現跨單位的計算（費率、時長換算、重量），或例子常常抓到單位寫錯。
- 選 (a) 要記成新的決定（D321 第 2 點的「單位」在 W-03 只指幣別，一般單位列進 backlog §11）；選 (c) 要記成決定並把單位的規格寫進 11 §2。

### Q3 作者撰寫的性質用什麼格式（D347 第 2 點；O10、O26、O31）

D347 第 2 點要「一級的性質撰寫，包括關係型性質……Expression 要能綁兩組輸入」，格式由 W-03 定。

- **(a) 由來源輸入改出第二組輸入**（建議）：`assume`（來源要滿足的條件）、`followUp`（第二組輸入＝來源加上修改）、`holds`（要成立的 Predicate，可以讀兩組的值）。§2.8 的兩個例子。
- (b) 兩組獨立的輸入加前提：`runs: ["a", "b"]`，`assume` 寫兩組之間的關係，`holds` 寫結論。
- (c) W-03 只做單一輸入的性質（`assume` 加 `holds`），關係型延後。

用「折價券多 1 元，總額不會變多」比較：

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

- 取捨：
  - (a) 「其他條件相同」是預設（沒列的名詞照抄），list 用 `map` 改每一筆；產生器先產生來源，再算出第二組，每個樣本都可用。第二組超出名詞的範圍時捨棄那個樣本並計數，全部捨棄時回報沒有完成。這是 metamorphic testing 的標準寫法（來源輸入、轉換、輸出關係）。
  - (b) 表達力最高；但「其他條件相同」要逐一寫，漏寫一個名詞性質就錯了；`items` 這種 list 要寫「每一筆相同」需要量詞，D313 決定現在不加 `forall`，所以寫不出來；隨機產生的兩組輸入幾乎不會滿足等式，產生器得先解出前提，等於回到 (a)。
  - (c) 最小；但 D347 第 2 點明寫包括關係型，選 (c) 要修訂 D347，而上面的反例（多用折價券反而多付錢）正是只有關係型性質抓得到的需求問題。
- 會推翻建議的證據：dogfood 時常需要「第二組輸入不是由第一組改出來」的關係（例如兩張獨立的訂單互相比較），這時再加 (b) 的寫法，和 (a) 並存。
- 選 (a) 要記成新的決定（補充 D347 第 2 點的格式）。

## 8. 推得的清單（確認後要寫進 RFC 的修訂）

owner 確認 Q1–Q3 之後，照下表把〔待討論〕改寫成〔推得〕或依決定標〔共識〕（確認紀錄的文件 PR，§10 的 W-03r）。

| 位置 | 改成 | 依據 |
| --- | --- | --- |
| 11:40 | 名詞的 `type` 照 §2.1；單位照 Q2 | 推得：D324、D340、D326；Q2 |
| 11:63、11:61 的「各自的欄位形狀由 W-03 定」 | §2.2 | 推得：D324、D343 |
| 11:75、11:487 | 決策表寫入時拒絕的清單照 §2.3 | 推得：D250 |
| 11:125 | §2.5（指向例子表的欄） | 推得：D250、D328 |
| 11:146 | §2.4；Lifecycle 位置照 Q1 | 推得：D318、D321、D324、D345、D352；Q1 |
| 11:205 | §3.2 | 推得：D263、D307、D327；Q1 |
| 11:210 | §3.5，標成實作的定義（資訊） | D328 |
| 11:211 | §3.6 | 推得：D328、D345 |
| 11:212 | `source` 必填，§2.4、§3.7 | 推得：D345、D323 |
| 11:218、11:382、26:199、decisions:432 | §2.8、§3.4、§3.7 | 推得：D347、D328、D337；Q3 |
| 11:323 | §2.6 | 推得：D312、D324 |
| 11:385 | §3.9 | 推得：D276、D312、D314、D327、D328 |
| 11:400、27:86 | §4.3 | 推得：D329、D353 |
| 11:455 | §6.1 | 推得：D343、D344 |
| 11:461、11:485、11:497 | §2.3、§3.11 | 推得：D306、D313、D326、D343 |
| 18:20 | §4.4 第一點 | 推得：D336 |
| 18:77 | §4.4 | 推得：D330、D261、D265、D312 |
| 19:43 | §2.7 | 推得：D333 |
| 21:51 | §4.1 的表 | 推得：D324、D333 |
| 21:140 | §4.2 | 推得：D330、D247、D321 |
| 24:65 | §5 的能力；名稱照 24 §1 在實作時決定 | 推得：D324、D328 |
| 26:150 | 維持〔待討論〕，註明不屬於 W-03（backlog §11） | owner 2026-12-07 的決定（plan「這一輪不處理的缺口」） |
| 26:201 | §3.3、§6.2 | 推得：D311、D345 |
| 26:205 | 由 §2 各節回答，劃掉 | 推得 |
| 26:228 | §6.3 | 推得：D305、D307、D326 |
| D332 的「每個 `schemaVersion` 對應哪一版 bedrock 格式」 | §2.9：對應 SpecDesk 的格式，bedrock 的版本是編譯器的目標 | 推得：D332、D343 |

另外要記進 decisions.md 的新決定：Q1、Q2、Q3 的結果。第二版 §6 的 `external` 值域、`nouns` 選填不再需要（§6.1），不需要決定，只在第二版的狀態列註明。

## 9. 實作細節

照建議做，實作時可以調整，不需要 owner 決定：

- 診斷碼的名稱（§3.9）、工具名稱和參數（§5）、預算的數值（§3.11）。
- 邊界的切換點慣例、值域端點另外計數（§3.5）。
- 證明的演算法（simplex 加分支定界或 Omega test）、PBT 的產生器分布和縮小的順序（§3.3、§3.4）。
- 規格 mutation 按需計算、不放 validate（§3.6）。
- 公式、Predicate、決策表、輸出、性質的 `title` 選填；公式和輸出的型別可以寫 `{ noun }`；`infeasible[].why` 用片段陣列（§2.2、§2.3）。
- 值的佔位匯出的格式、`{{value:}}` 的字串寫法（§2.5）。
- 決策表欄的顯示名稱撞名時拒絕（§2.3）。

## 10. W-03b～j 的拆分、範圍和驗收草稿

### 10.1 為什麼要再拆

- 第二版的 W-03b 只有型別和 expression 的基本能力（估 L）；之後 D345 加了證明層三項、D347 加了 PBT，同一個 PR 會變成兩到三個 L。三塊內容獨立、各自要有 oracle 測試，拆開比較好審。
- W-03c（方塊代數）、W-03g（證據、PBT、mutation 的 specdesk 部分）、W-03h（P1-16 和 P1-25 的全部）、W-03i（P1-26 的全部，現在沒有任何語意規格的畫面）各自超過 XL，照 F-04 的做法各拆成兩個。
- 規模的校正：F 的估計和實際插入行數相比，F-06 是上限的 0.4 倍、F-05 是 3.3 倍，其餘在 0.6–1.3 倍（插入行數含文件）；F 的 8 個 PR 在 2026-12-08 一天內 merge。下面的估計同樣沒有量測，誤差可能到一倍以上。

### 10.2 範圍的界線

- **W-03h 做完 P1-16 和 P1-25 的全部，W-03i 做完 P1-26 的全部**（推得：D320 把它們「和結構化內文有關的部分」拉進 W-03；交接和畫面的核心本身就是結構化內文的容器，沒有核心就放不進結構化內文，第二版 Q12 (a) 的 W-03h 也寫了「P1-16 的核心」）。P1-16 的正式交付閘門照舊在第 6 階段。這是範圍的判斷，請 owner 一併確認。
- **W-03j 只做 P1-29 裡結構化內文的部分**：名詞、公式、Predicate、決策表、例子表、性質、invariant 錨點連到 Predicate、證據層級；Lifecycle、主題、留言串、Impact 的撰寫指引留在 P1-29。
- **多節點豁免從 W-03g 移到 W-03h1**：Decision 的種類（D278）原本就隨 P1-16 加上（`coverage.ts` 的註解），豁免在 `readiness` 生效；W-03g 只產生矛盾的識別（`finding`）。
- **範例資料以名詞當型別從 W-03f 移到 W-03d**：它只需要名詞的型別和 validate，和名詞的 `type` 放在同一個 PR 內聚。
- 恢復第 1 階段時剩下的項目因此變成：P1-02、P1-24、P1-27、P1-28、P1-29（結構化內文以外的部分）、P1-31、P1-33。

### 10.3 拆分和順序

順序照相依和風險：先做 bedrock 的型別和決策表引擎（方塊代數的碎片化是最大的技術風險），再接 specdesk 的格式，讓證明和 PBT 的 API 在格式被實際用過之後才定。

| 編號 | 內容 | 相依 | 規模（含測試） |
| --- | --- | --- | --- |
| W-03r | 確認紀錄（文件）：Q1–Q3 記進 decisions.md，§8 的修訂寫進各章，這張表的驗收 | owner 確認 | M（文件） |
| W-03b1 | core 的純量型別、格點和區間；decision 原生 decimal、money；expression 的格式版本、形狀檢查、JSON Schema、比較位置和比較的值；expression 加進 mutation target | W-03r | L：2,000–3,500 |
| W-03c1 | decision 的決策表格式、define、match、三種 hit policy；暴力 oracle | W-03b1 | L：2,000–3,000 |
| W-03c2 | 方塊代數的分析、輸出值的區域、排除區域、預算和 solver 後援、行為比較、benchmark | W-03c1 | L：2,500–3,500 |
| W-03d | specdesk 的公式和 Predicate、名詞的 `type`、名稱空間、編譯器、validate、遞移的 Impact、`list_names`、試算、範例資料的 `noun` | W-03b1 | L：3,000–4,500 |
| W-03e | specdesk 的決策表改用 bedrock | W-03c2、W-03d | L：2,500–3,500 |
| W-03f | 例子表、值的佔位、一致性檢查、Gherkin、列的 Impact | W-03e | L：3,000–4,500 |
| W-03b2 | 證明層：區間分析、線性整數算術、有上限的展開 | W-03b1 | L：2,000–3,500 |
| W-03b3 | PBT、自動性質、縮小、撰寫的性質、mutant 產生；expression 轉正 | W-03b2、W-03c2 | L：2,500–3,500 |
| W-03g1 | invariant 錨點連到 Predicate、D327 的範圍、邊界覆蓋、證據層級和檢查標示進覆蓋 | W-03f | L：2,000–3,000 |
| W-03g2 | specdesk 的 PBT、性質、規格 mutation、建議的例子列 | W-03g1、W-03b3 | L：2,500–3,500 |
| W-03h1 | 交接的核心（P1-16）、Decision 的種類和多節點豁免 | W-03g2 | XL：3,500–5,000 |
| W-03h2 | 交接的 Lifecycle 內容（P1-25）和結構化內文 | W-03h1 | L：2,500–3,500 |
| W-03i1 | Workbench：大綱樹、節點檢視、追溯矩陣、局部關聯圖 | W-03h2 | L：3,000–4,000 |
| W-03i2 | Workbench：Lifecycle 檢視、決策表、名詞和公式、例子表、邊界 | W-03i1 | L：3,000–4,000 |
| W-03j | skill | W-03i2 | M：800–1,500 |

- 總量：15 個程式 PR 加一個文件 PR，含測試約 38,000–56,000 行（第二版是 30,000–45,000 行，差距來自 D345、D347 和把 P1-16、P1-26 全部算進來）。
- 最大的不確定處：方塊代數在實際的表上的碎片化、線性整數算術的效能、Workbench 和交接沒有前例。
- 可以調換的地方：W-03d 只依賴 W-03b1，可以排在 W-03c1 之前；W-03b2 只依賴 W-03b1，owner 想先處理證明的風險時可以提前。

### 10.4 驗收草稿

每條標依據；「依 Qn」的要等那一題確認。

- **W-03b1**：(1) 既有 decision 的測試不改內容照樣通過；改前改後的建置對既有 fixture 和測試產生的定義，求值、分析、比較的結果逐項相同（D310）。(2) decision 的輸入、輸出值域接受 decimal 和 money，在格點上推理，solver 不會找到格點之間的值；不同幣別在定義時拒絕；和 BigInt 的整數單位 oracle 比較（D326 第 5 點）。(3) 純量型別只有一套，在內部的 core，不公開 `bedrock/core`（D311、D326）。(4) expression 匯出格式版本和 wire format 文件（D332）。(5) 只檢查形狀的入口不讀引用和型別。(6) 由型別產生的 JSON Schema 接受合法的值、擋下不合法的值（list、數值的 pattern、`x-bedrock-*`、enum）（D313、D317、D333）。(7) 列出比較的位置，求值回傳每個比較兩邊的值（§3.5）。(8) expression 加進 mutation target，不算 timeout ≥ 90%，每個模組 coverage ≥ 90%（D325）；之後每個 W-03b PR 都維持。(9) 公開 API 和文件不提 SpecDesk（D344）。(10) 單位依 Q2。
- **W-03c1**：(1) 決策表格式：輸入和輸出是 core 的純量型別、三種 hit policy、規則、不可能的組合不帶理由；格式版本和文件（D326、D344 第 4 點、D332）。(2) 有缺口、矛盾的表照樣 define 得過（D241）。(3) match 回傳命中的規則、狀態（決定、缺口、矛盾）和輸出；三種 hit policy 的語意照 11 §8〔推得：D235〕（D326 第 3 點）。(4) 小的有限值域上和暴力 oracle 比較 match 的全部結果。(5) 既有的 First Match 圖不變（D305、D310）。(6) decision 的 mutation 含新程式不算 timeout ≥ 90%（D315）。(7) 不提 SpecDesk（D344）。
- **W-03c2**：(1) 分析回傳缺口、重疊、矛盾、到不了和不會生效的規則、每條規則和每個輸出值的區域，結果是區域、完整列出（D326 第 2 點）。(2) 格點上精確：scale 0 的 `lt 1000` 和 `gte 1000` 沒有缺口，scale 2 的 `lte 999` 和 `gte 1000` 有缺口。(3) 接受額外排除的區域。(4) 方塊數超過預算時改用 solver 判斷有沒有缺口和矛盾並給見證；solver 也超過時回報不完整，已得到的區域照列（D326、D312）。(5) 交叉驗證：小值域對暴力 oracle 全部結果相同；隨機表的性質測試（缺口和各規則決定的區域互斥、聯集等於可能的值域）；轉成 First Match 圖，既有 solver 判斷缺口和矛盾的存在一致。(6) 行為比較回傳輸出改變、新增或失去覆蓋的區域。(7) benchmark：結束條件 3 的兩張表和合成的大表，記下方塊數和時間。(8) mutation 同 W-03c1。
- **W-03d**：(1) 名詞的 `type` 照 §2.1，寫入時檢查形狀；欄位和 enum 值是帶 ID 的元素；`semantic.noun_type_not_supported` 拿掉（D321、D340、D324）。(2) Rule 的 `expression.formulas`、`predicates` 照 §2.2，引用存 ID，MCP 用名稱（D324、D343）。(3) 公式和 Predicate 的 `key` 進名稱空間，D341 的撞名、復原規則；Feature 的復原和 Rule 從已刪除的 Feature 搬出來兩條路徑經過撞名檢查（plan 既有的驗收）。(4) §2.2 的寫入時拒絕。(5) validate：引用不存在擋 merge、已刪除只警告（D110）；跨資源組合的錯誤擋 merge（21 §4）；同一個元素 ID 在兩個檔案擋 merge（11 §2）。(6) 編譯器在 specdesk，名稱用 ID 衍生的名稱，診斷對回 ID；任意改 `key` 不改變任何分析結果（D337、D343）。(7) Impact 照 §4.2：值的語意改變遞移，只改說明只算直接引用（D330、D147）。(8) `list_names`、試算工具、讀取附上依賴和由結構產生的文字（D324、D328、D306）。(9) 範例資料的 `noun`：值不符合擋 merge；名詞改型別時以它當型別的範例資料受影響（D333、D147）。(10) 單位依 Q2。
- **W-03e**：(1) SpecDesk 的決策表格式照 §2.3，取代 P1-20 的格式；§2.3 的寫入時拒絕和 validate 清單（D343、D250、D110）。(2) 編譯成完全具體的 bedrock 決策表，名稱用 ID 衍生的名稱，改 `key` 不改變結果（D343、D337）。(3) 檢查改用 bedrock，`decision-table-check.ts` 的笛卡兒積檢查和組合數上限刪除（D326）。(4) 結束條件 3 的兩張表轉成新格式（`op`、`gitOp`、`signal` 改成名詞，規則的 `key` 改成識別名稱）後，缺口、矛盾、到不了的規則、guard 的結果和改寫前一致（涵蓋的組合相同）。(5) guard：每個條件事件至少一個區域產生、一個區域不產生（D235、D232）。(6) 決策表的 `key` 進名稱空間（D324 第 4 點）。(7) 覆蓋的「通過檢查器」改用 bedrock 的結果，條件照 11 §6（D264）。(8) Impact 附上行為差異，不縮小範圍（§4.2）。
- **W-03f**：(1) 例子表照 §2.4：欄和列帶 ID，整份取代時依 ID 保留，拿掉的列就是刪除，帶回格式正確的 ID 時照用（D321、D352 的理由）。(2) §2.4 的寫入時拒絕；值的佔位照 §2.5，`semantic.step_value_not_supported` 拿掉。(3) validate：欄的來源、值的型別和範圍、範例資料的引用（D318、D314、D333、D110）。(4) 一致性檢查照 §3.1：預期不同是已知矛盾（四個 layer）、結果超出範圍是已知矛盾、求不出值和決策缺口是未完成、超過預算是檢查沒有完成（D312、D314）。(5) Lifecycle 位置依 Q1。(6) `source` 必填，矛盾附上比較可信的一邊的提示（D345 第 5 點）。(7) Gherkin：每一列一個 Scenario，標題照 §2.4，`@spec:id:<列 ID>`、`@spec:examples:<Scenario ID>`、`@spec:demonstrates:`，佔位換成值，能被 `@cucumber/gherkin` 解析（D321、D250）。(8) Impact、pin、D149 以列為單位，Scenario 的 digest 不含列（§4.2）。(9) 結束條件 3 的 fixture 照舊通過。
- **W-03b2**：(1) 區間分析 sound：隨機定義上抽樣的值都落在算出的區間裡。(2) 線性整數算術：片段內判斷全稱性質成立或給反例；反例是格點上的合法輸入；小值域上和暴力列舉比較，在預算內結果相同（D345 第 2 點）。(3) list 有 `maxItems` 時展開；非線性和沒有上限的 list 回報沒有完成並寫原因（D345 第 3 點）。(4) `proveExpression` 回傳證明、反例或沒有完成（原因、方法）。(5) mutation 和 coverage 同 W-03b1；不提 SpecDesk。
- **W-03b3**：(1) 產生器依型別、範圍、精度、幣別產生合法輸入，偏向端點和門檻兩側；同一個 seed 同樣的結果（D347 第 1 點 (a)、D328）。(2) 自動性質照 §3.4 的四種（D347 第 1 點 (b)）。(3) 反例縮到局部最小，決定性（D347 第 1 點 (c)）。(4) 撰寫的性質依 Q3：`assume`、`followUp`、`holds`，第二組超出範圍的樣本捨棄並計數。(5) 證得出的升級成證明（D347 第 4 點）。(6) mutant：常數 ±格點、比較子互換、決策表端點和開閉；區間分析排除等價的 mutant（D345 第 4 點）。(7) expression 轉正：拿掉「實驗性」字樣，wire format 文件定稿（D325）。(8) mutation、coverage 同 W-03b1。
- **W-03g1**：(1) invariant 錨點的 `predicate` 照 §2.6：只有 invariant 能寫，不存在或種類不對擋 merge（D312 第 4 點、D110）。(2) 「例子表都成立」照 §3.2 和 Q1；列落在錨定處、Predicate 不成立是已知矛盾（D327）。(3) invariant 錨點連到 Predicate 時依據的條件照 D312 第 4 點。(4) 邊界覆蓋照 §3.5，只列成資訊，不改變覆蓋和 `readiness`（D328）。(5) 證據帶 kind、level、claim、assumptions；「抽樣通過」不是依據的種類（D265、D312）。(6) 檢查標示新增例子表一致的來源（§3.10）。
- **W-03g2**：(1) PBT 放進 validate，seed 是編譯後定義的 digest，改 `key` 不改變結果（D328、D337）。(2) 反例的歸屬照 §3.9（D314、D312、D276 的比照）。(3) 撰寫的性質存在 `expression.properties`，反例是已知矛盾（依 Q3）。(4) 建議的例子列：來自反例、沒涵蓋的邊界、存活的 mutant；預期留空；不儲存（D347 第 3 點）。(5) 規格 mutation：存活的 mutant 列成「例子太弱」的資訊（D345 第 4 點）。(6) 證明升級的顯示（D347 第 4 點）。
- **W-03h1**：(1) P1-16 原本的驗收全部，展開規則第 1 步照 D336，`constrains` 加進來的 Rule 照 §4.4 展開。(2) Decision 的種類（豁免、接受為驗證依據，D278）和多節點綁定照 §4.3：任何一個 digest 改變、或 `finding` 不再出現，豁免失效（D329）。(3) 展開的節點清單不同也標成過期（18 §2.1〔推得：D281、D254、D321〕）。(4) 讀取交接的專案狀態規則（29 §8、P1-32 第 5 點）。
- **W-03h2**：(1) P1-25 原本的驗收全部。(2) 結構化內文照 §4.4：名詞、定義的遞移閉包、例子列（每一列的結果和 digest）、決策表的區域、證據和假設說明（D330、D261、D265、D312）。(3) 狀態欄引用的 Lifecycle 加進 `lifecycles[]`（依 Q1）。
- **W-03i1**：P1-26 的大綱樹、追溯矩陣（依據的種類和證據層級分開顯示，沒有籠統的「經過檢查」字樣，D264、D265、D312）、局部關聯圖；名詞出現在大綱；瀏覽器測試。
- **W-03i2**：P1-26 的 Lifecycle 狀態圖、折疊圖、可用事件表；決策表和區域；名詞（型別、JSON Schema、被誰引用）；公式（由結構產生的文字和 statement 並排、依賴、在例子上的值，D306）；例子表（每一格一致或矛盾、算出的值、位置、邊界、建議的例子列）；瀏覽器測試。
- **W-03j**：撰寫方法和審查準則裡結構化內文的部分（D266）；寫明預期值從需求寫、`source` 的意思、粒度、名稱的命名紀律、什麼時候用決策表或公式、性質的寫法（D328、D345、D347）；skill 提到的工具名稱都存在（測試檢查）。

## 11. 風險和不確定處

- **方塊代數的碎片化**（第二版就有）：規則多、數值欄多的表可能超過預算；W-03c2 的 benchmark 是第一次量測。會推翻的證據：常見的表超過預算，這時 solver 後援成為常態，要重新評估。
- **線性整數算術**：完整的判定程序在最壞情況是指數時間；有理數鬆弛找到的反例可能不在格點上，要靠分支定界。實際的公式大多含變數相乘（`unitPrice × quantity`），所以證明層對訂單付款的主要貢獻是區間分析，線性算術用得到的地方可能比預期少。
- **「證不出就是檢查沒有完成」的讀法**（§3.3）：照 D312 第 5 點和 D345 的字面，作者宣告的主張證不出來時進 `advisory`。訂單付款的範圍主張都由區間分析證得出來，估計數量不多；如果 dogfood 時這類診斷很多、蓋過有用的訊號，要請 owner 決定改成只顯示層級。
- **invariant 範圍裡求不出值的列**（§3.2）：「依位置進來的排除、依 `demonstrates` 進來的算未完成」是我對 D312 和 D327 的讀法。另一種讀法是兩者都算未完成，那樣會讓每個經過錨定狀態的例子都要綁 Predicate 的名詞。會推翻的證據：owner 認為 D327 的全稱範圍本來就要求這一點。
- **enum 值和 list 欄位帶 ID**（§2.1）：格式比第二版重，MCP 的 key 檢視要多轉換一層。依據是 D324 第 2 點和 Lifecycle 狀態的先例；如果 dogfood 發現撰寫成本明顯變高，可以檢討，但改回存名稱會讓 enum 改名又要逐一改寫引用。
- **決策表的輸入欄一律指向定義**（§2.3）：結束條件 3 的兩張表要新增名詞。依據是 D306、D313 的字面和例子求值的需要；如果 owner 認為權限表的「操作」不值得成為名詞，要另外決定允許表格自己寫 domain，代價是那些欄不能被例子餵值。
- **範圍變大**：W-03 從第二版的 10 個 PR 變成 15 個，期間第 1 階段的其他項目都暫停。
- **沒有驗證的假設**：這一版沒有寫程式，也沒有新的實驗；§2.10 的預期結果是推論。F 的實際規模顯示估計可能差到 3 倍。

## 附錄 A：和第二版的差異

| 主題 | 第二版 | 第三版 | 原因 |
| --- | --- | --- | --- |
| 名詞 | 詞彙表的條目 | 名詞檔案（F-02），型別寫在 `type` | D321、D340 |
| 引用 | 裸名稱 | 存 ID，MCP 用名稱 | D324 |
| 原子改名 | 名稱是契約 | 不需要，改 `key` 只改一個檔案 | D324 |
| list 欄位、enum 值 | 字串 | 帶 ID 的元素 | D324 第 2 點、P2 |
| 決策表 | 存 bedrock 的 wire，`external` 值域，欄有本地名稱 | 存 SpecDesk 格式，欄一律指向定義，編譯成完全具體的 bedrock 輸入 | D343、D344 |
| 決策表的規則 | 作者給的 `id` | 工具配發的 ID 加 `key` | D343 |
| guard | Rule 上的 `guards` | 留在決策表裡（現況） | 11 §8、D343 |
| 例子表的欄 | 名稱的陣列 | 帶 ID 的欄元素 | D324、P3 |
| 例子列 | `label`、`note`、每一列的 `lifecycle` | `title`、必填的 `source`；位置照 Q1 | D345、Q1 |
| 值的佔位 | 步驟文字裡的 `<名稱>` | `{ value: <欄 ID> }` 片段 | D324、D331 |
| 豁免 | `binds` 草擬 | `kind`、`binds`、`finding` 的完整形狀 | D329、D353 |
| 證明 | 一律不支援 | 區間分析、線性整數算術、有上限的展開 | D345 |
| 抽樣 | 固定 seed 的隨機抽樣 | PBT：偏向門檻、自動性質、縮小、撰寫的性質 | D347 |
| 例子的強度 | 只有邊界覆蓋 | 邊界覆蓋、規格 mutation、建議的例子列 | D345 |
| 格式版本 | Workspace 的 `schemaVersion` 對應 bedrock 的格式 | 對應 SpecDesk 的格式，bedrock 的版本是編譯器的目標 | D343 |
| 拆分 | 10 個 PR | 15 個 PR 加確認紀錄 | D345、D347、P1-16 和 P1-26 的全部 |
