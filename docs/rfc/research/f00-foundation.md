# F-00 基礎重構的設計提案

[← 索引](../README.md)

- 狀態：**〔草案〕，全部是提案**。owner 確認、記進 [decisions.md](../decisions.md) 之後才算數，再寫進各章並標成〔共識〕，之後才實作（[plan/phase-1](../../plan/phase-1.md)「F：基礎重構」，D320）。這份文件不改 RFC 正文和 decisions.md。
  - **owner 2026-12-08 已確認 Q1–Q3 和 digest 的範圍，見 D336–D339；review 之後另外確認名詞的欄位、名稱空間的兩條規則、MCP 輸入的兩條規則，見 D340–D342**；標「推得」的修訂已經寫進各章（標成〔推得〕）。之後以 RFC 和 [plan/phase-1](../../plan/phase-1.md) 為準，本文仍是研究紀錄。
  - 和本文不同的一處：§1.5 建議 `parent` 在寫入時檢查，理由是要靠 `parent` 判斷種類、檢查 Clause 專屬的欄位。Q1 選了合併之後只剩 Rule，欄位不依賴容器的種類，這個理由不再成立，所以 RFC 照 D110 寫成推得（寫入時不檢查，不存在或種類不對擋 merge），見 11 §2。owner 仍要寫入時拒絕的話，需要一條新的決定（它是 D110 的例外）。
- 範圍：D320 的基礎重構設計（F-00），加上 Rule 和 Clause 要不要合併的小型對照（F-B6，D322）。
- 依據：D320–D335 和它們修訂的舊決定；[決定審查](decision-audit-2026-12-07.md)的 A1、A2、A3、B1、B2、B5、B6；[W-03 設計第二版](w03-structured-content.md)；11、18、20、21、24、26、27 章；既有實作（P1-01 到 P1-23 已 merge 的程式，只當現況參考）。
- 證據：[F-B6 的對照](../../research/2026-12-08-rule-clause-comparison/README.md)（uiux dogfood 規格的統計和 Git 歷史，加上兩個模型的手寫對照）、[Lifecycle 編譯名稱的實驗](../../research/2026-12-08-f00-lifecycle-naming/README.md)。
- 讀法：每一項建議標出性質。「推得：Dxxx」是從既有決定直接推出來的；「Qn」是 §11 列給 owner 的真正選擇；沒有標的是實作細節（內部格式，D54），照建議做，實作時可以調整。

## 0. 摘要

| 節 | 建議 | 性質 |
| --- | --- | --- |
| §1 檔案格式 | Rule 檔帶 `parent`、`rank`、片段陣列的 `statement`；Feature、Contract 只放自己的欄位；`rank` 是工具配發的分數排序鍵，同值依 ID；呼叫端只說放在哪裡 | 推得：D321 |
| §1.10 修改的判斷 | 只改 `rank`、同種類換 `parent`（搬移）都不算修改；Rule 和 Clause 互轉算修改 | 推得：D321、D254、21 §5 |
| §2 名詞 | `semantic/nouns/<id>.json`：`key`、`title`、`definition`（片段陣列）、選填的 `type`（W-03 定型別）；不分組；名稱空間不分大小寫比對，已刪除的不佔名稱 | 推得：D321、D324 |
| §3 引用 | 所有引用存內部 ID；statement 的引用目標是 Rule、Clause、名詞；MCP 字串用 `{{ref:<ID、tmp 代號或名詞 key>}}`，只在輸入邊界解析；內嵌元素的 ID 只在同一個持有資源裡保留 | 推得：D324、D280、D321 |
| §4 Lifecycle | 元素格式：`machines` 攤平、每個元素有 ID 和 `key`；member 路徑是 member ID 的陣列；編譯器放在 specdesk；編譯時用 ID 衍生的名稱，讓分析只看 digest 涵蓋的內容 | 推得：D323、D325；編譯名稱是 **Q2** |
| §4.10 `@spec:path:` | 事件 ID 路徑的摘要 | **Q3** |
| §5 Scenario | 步驟分成 `given`、`when`、`then` 三段，結構上就是合法的順序；步驟文字是片段陣列（文字、名詞引用；W-03 加上值的佔位） | 推得：D331 |
| §6 bedrock | 折疊、限定事件的可完成性、空狀態機、事件序列重放、限定可發生事件的可達投影、可用事件表搬進 `bedrock/lifecycle`；用語、過渡步驟、錨點、覆蓋、診斷種類留在 specdesk | 推得：D325 |
| §7 F-B6 | 建議合併成一種節點（只留 Feature 和 Rule，Rule 可以帶 `constrains`） | **Q1** |
| §8 schema | `schemaVersion` 維持 1，不寫升級程式；fixture 用匯入器轉換 | 推得：D112、D162、D332 |
| §10 拆分 | 確認紀錄（文件）→ F-01 → F-02 → F-03 → F-04a → F-04b → F-05 → F-06，約 1.1 萬到 1.8 萬行、單線 3–5 週 | — |

## 原則

owner 在 2026-12-07 定的原則照舊：排序依據是終態的品質（正確性、單一事實來源、清楚、可驗證、撰寫成本、長期維護），既有實作的重寫成本只列成資訊（§9）。這份設計另外用到下面幾條，各節引用時寫成 P1–P6：

- **P1 單一事實來源**：每一項事實只寫在一個地方，種類這種能推出來的資訊不另外存（D321「節點的種類由 parent 決定」）。
- **P2 身分是內部 ID，名稱只是標籤**：所有引用都存內部 ID；`key` 和名稱只在 MCP 的輸入輸出和顯示（D57、D323、D324）。
- **P3 內嵌元素的 ID 只在同一個持有資源裡保留**：Lifecycle 的元素、公式、Predicate、決策表、例子列都由工具配發 UUIDv7；同一個資源改寫時照 ID 保留，換到另一個資源就是新的 ID。所以「同一個 ID 出現在兩個檔案」只可能是繞過服務的修改，由 validate 報 error，不需要 D255 那種寫入和修復規則。
- **P4 分析只看 digest 涵蓋的內容**：交接是否過期、豁免是否失效都以 digest 判斷（D281、D278、D329），所以交給 bedrock 的輸入不能含 digest 以外的東西（例如 `key`），否則改名不改 digest、卻改了分析結果（§4.8，Q2）。
- **P5 不合法的狀態在結構上寫不出來**：能用結構表達的限制不靠寫入檢查，例如 FSM 的初始狀態寫在 FSM 上（只有一個）、Scenario 的步驟分三段。
- **P6 集合語意的陣列在寫入時正規化**：順序沒有意義的陣列（關係目標、`dispatch`、`routes`、`finalMembers`、錨點）寫入時排序，同樣的內容寫出同樣的位元組。

## 1. 語意節點的檔案格式（D321）

### 1.1 共通的規則

- 每個資源一個檔案，pretty-printed JSON、key 固定排序（D59、20 §1）。`id` 和 `deleted` 由儲存引擎管理，檔名就是 `id`（現況照舊）。
- 每種資源都可以帶 `notes`（不屬於規格，D69）和 `derivedFrom`（指向主題，21 §3）。Rule 不再例外：D321 之後它是自己的資源，沒有理由不帶來源（推得：D321、21 §3；回答 11 §7.3 的〔待討論〕）。
- 軟刪除一律照 D58，在自己的檔案裡帶 `deleted: true`。
- 寫進檔案的引用一律是內部 ID（P2）；批次寫入的 `tmp:` 代號在交易裡換成 ID（24 §1）。
- 節點的 digest（交接的 pin、豁免的綁定）是內容去掉下表的欄位之後的 canonical JSON 的 SHA-256：

  | 種類 | digest 不含 | 依據 |
  | --- | --- | --- |
  | Story、Feature、Contract、Scenario、名詞 | `notes`、`derivedFrom` | D281、D271 |
  | Rule、Clause | `notes`、`derivedFrom`、`rank`、`parent`；另外加上由 `parent` 推出的種類（`rule` 或 `clause`），所以互轉會改變 digest | D281、D254、D321；§1.10 |
  | Lifecycle | 行為投影，見 §4.9 | D323 |

### 1.2 Story（`semantic/stories/<id>.json`）

欄位和現況相同：`title`、`actor`、`goal`、`value`、`motivates`（Feature，至少一個）。

```json
{
  "title": "顧客結帳付款",
  "actor": "顧客",
  "goal": "用信用卡或貨到付款完成訂單",
  "value": "付款金額和總額一致，不會多付或少付",
  "motivates": ["0193f1a0-0000-7000-8000-000000000101"]
}
```

### 1.3 Feature（`semantic/features/<id>.json`）

只放自己的欄位：`title`（一行，D253）、`summary`。不再有 `rules`；Feature 的 Rule 由衍生索引照 `parent` 收集，依 `rank` 再依 ID 排序（推得：D321）。

```json
{
  "title": "結帳和付款",
  "summary": "總額只定義一次，付款檢查引用同一個總額。"
}
```

### 1.4 Contract（`semantic/contracts/<id>.json`，只在模型 S）

`title`（一行）、`summary`、`constrains`（Feature，至少一個）。不再有 `clauses`。§7 建議合併時，這個集合拿掉（Q1）。

```json
{
  "title": "commit trailer 格式",
  "summary": "服務寫進 Git 的 trailer。",
  "constrains": ["0193f1a0-0000-7000-8000-000000000102", "0193f1a0-0000-7000-8000-000000000103"]
}
```

### 1.5 Rule 和 Clause（`semantic/rules/<id>.json`）

| 欄位 | 內容 | 依據 |
| --- | --- | --- |
| `parent` | 所屬 Feature（Rule）或 Contract（Clause）的內部 ID；必填 | D321 |
| `rank` | 只在同一個 `parent` 底下比較的排序鍵，由工具配發 | D321；見下方 |
| `statement` | 片段陣列（§3.2），至少要有一段非空白的文字 | D324 |
| `constrains` | 只有 Clause（模型 S）；Feature 或 Rule，有寫就完整取代 Contract 的範圍、不能是空的 | 11 §2 |
| `uiNotNeeded` | 只有 Rule（模型 S），只存 `true` | D84；多 Partition 的寫法照 D334 在第 2 階段前設計 |
| `anchors` | 錨點（§4.5） | 11 §7.3、D323 |
| `decisionTable`、`guards` | 決策表和 guard，格式由 W-03 定（§3.5 是引用的寫法） | D326 |
| `expression` | 公式和 Predicate，W-03 加上 | D324(5) |
| `notes`、`derivedFrom` | §1.1 | D69、21 §3 |

- **種類由 `parent` 決定**（P1）：檔案裡沒有 `kind`。讀取工具的回應另外帶算出來的 `kind`。
- （2026-12-08 註：D336 合併之後以 RFC 為準，11 §2 照 D110 處理 `parent`：寫入時不檢查；在已軟刪除的 Feature 底下建立或復原 Rule，寫入成功、Rule 實際上算已刪除、merge 只警告。下面這一條是合併之前的建議。）
- **`parent` 在寫入時檢查**：要存在、沒有軟刪除，而且是 Feature 或 Contract，否則拒絕寫入（`semantic.parent_missing`、`semantic.parent_deleted`、`semantic.parent_kind`）。這和 D110「牽涉其他資源只產生診斷」不同，理由是：種類要從 `parent` 推出來，欄位（例如 `constrains`、`uiNotNeeded`）才檢查得了；容器的種類由 ID 固定、不會改變（D134），已經存在的 Feature 不會變成 Contract；之後才發生的並行刪除是軟刪除，照下一條處理，不會留下解析不到的 `parent`（推得：D321、D134、D58）。
- **實際上已刪除**：`parent` 軟刪除時，它的 Rule 也算已刪除（指向它們的引用照 D110 只警告，讀取和交接預設排除），Rule 的檔案不動；復原 Feature 時，沒有自己帶 `deleted` 的 Rule 跟著回來。在已刪除的 Feature 底下建立或復原 Rule 時拒絕，要先復原 Feature。這延續內嵌時「所在的資源已軟刪除就算已刪除」的規則（推得：D58、D321）。`parent` 整個不見（繞過服務）是 validate 的 error，擋 merge（21 §4）。
- **`rank` 的寫法**：
  - 字元是 `0-9A-Za-z`，依 code unit 比較（數字 < 大寫 < 小寫），長度 1–128，最後一個字元不能是 `0`。最後一條規則讓任兩個不同的鍵之間一定插得進另一個鍵（分數索引的一般做法，例如 rocicorp 的 fractional-indexing）。
  - 同一個 `parent` 底下同值時依 ID 排序。UUIDv7 依建立時間遞增，所以同值的兩條依建立的先後排。
  - 呼叫端不寫 `rank`：建立和搬移時用 `place` 說位置（`{ "first": true }`、`{ "last": true }`、`{ "before": <ID> }`、`{ "after": <ID> }`，預設是最後），工具算出夾在兩個鄰居之間的鍵。批次裡連續新增的幾條拿到等距的鍵。
  - **並行插入不衝突**：兩個變更集在同一個位置各插一條 Rule，各自只寫新 Rule 的檔案，同步後可能同值，依 ID 決定先後，兩邊結果相同（D176 的資源粒度）。兩個變更集重排同一條 Rule，改的是同一個檔案，照 D176 是衝突，這是真的衝突。
  - 鍵超過 128 個字元時（同一個位置反覆插入才會發生），工具在同一個交易裡把那個 `parent` 底下的 Rule 重新配發等距的鍵。這只改 `rank`，不算修改（§1.10）。
- 讀取 Feature 時一起回傳它的 Rule（依序），不需要另外查。

模型 S 的 Rule：

```json
{
  "parent": "0193f1a0-0000-7000-8000-000000000101",
  "rank": "a2",
  "statement": [
    { "text": "折扣後金額達 1000 元免運，否則運費 80 元；" },
    { "ref": "0193f1a0-0000-7000-8000-000000000301" },
    { "text": " 先從小計扣掉。" }
  ],
  "derivedFrom": ["0193f1a0-0000-7000-8000-000000000901"]
}
```

模型 S 的 Clause（`parent` 是 Contract）：

```json
{
  "parent": "0193f1a0-0000-7000-8000-000000000111",
  "rank": "a0",
  "statement": [{ "text": "服務寫的 commit 帶 Specdesk-Format: 1 和 Specdesk-Kind trailer（D128）。" }],
  "constrains": ["0193f1a0-0000-7000-8000-000000000102"]
}
```

模型 M（§7 建議的合併）只有 Rule，`parent` 一律是 Feature，`constrains` 是所有 Rule 都能帶的選填欄位：

```json
{
  "parent": "0193f1a0-0000-7000-8000-000000000108",
  "rank": "a0",
  "statement": [{ "text": "各專案狀態沒有列出的介面一律關閉（D236）。" }],
  "constrains": ["0193f1a0-0000-7000-8000-000000000103", "0193f1a0-0000-7000-8000-000000000109"]
}
```

### 1.6 Scenario（`semantic/scenarios/<id>.json`）

內部模型見 §5：`title`、`given`、`when`、`then`、`demonstrates`、選填的 `eventPath`、`fixtures`，W-03 加上 `examples`。

### 1.7 名詞、Lifecycle、決策表

- 名詞是自己的資源，見 §2。
- Lifecycle 見 §4。
- 決策表不是獨立的節點：Rule 的決策內容是一張表（D326 第 4 點），存在 Rule 的 `decisionTable`。它有自己的內部 ID 和名稱（D324 第 4 點、P3），格式由 W-03 定，引用的寫法見 §3.5。

### 1.8 MCP 的寫入操作

批次寫入（`write_semantic_nodes`，D67）的操作照資源粒度改寫：

- `create { kind, alias?, data, place? }`：Rule 的 `data` 帶 `parent`（可以是同一批的 `tmp:` 代號）。Feature 的 `data` 不再帶 `rules`；要一次建立 Feature 和它的 Rule，就在同一批裡建立 Feature 和幾條 Rule，用代號連起來（推得：D321、24 §1）。
- `update { id, data }`：整份取代這個資源。Rule 的 `update` 不能改 `parent`、`rank`（用 `move`）。
- `move { id, parent?, place? }`：換 `parent`、換位置，或兩者都換；ID 不變。模型 S 換到另一種容器就是互轉：Rule 變成 Clause 時可以同時帶 `constrains`，Clause 變成 Rule 時 `constrains` 一定拿掉（現況的 `dropConstrains` 確認旗標拿掉，因為意思已經由 `parent` 決定，回應寫明拿掉了什麼）。模型 M 沒有互轉。
- `delete`、`restore`、`relate` 照舊，不再有 `owner` 參數。
- `expectedRevisions` 以資源為單位，Rule 用自己的 revision（D230 照舊）。

### 1.9 讀取

- 讀單一節點、大綱、搜尋照舊，Rule 是自己的資源。大綱是 Story → Feature → Rule（模型 S 另外是 Contract → Clause），Rule 依 `rank` 排。
- statement 的顯示和比對見 §3.4。

### 1.10 什麼算修改

回答 21 §5 的〔待討論〕：搬移算不算修改。

| 修改 | Impact 的引用方（D147） | 這個變更集也改到它（D149） | 影響確認的「又被修改」（D152、D275） | 交接過期（D281） |
| --- | --- | --- | --- | --- |
| 只改 `notes`、`derivedFrom` | 不受影響 | 算（檔案改了，要核准） | 不重開 | 不過期 |
| 只改 `rank` | 不受影響（D321） | 算 | 不重開 | 不過期 |
| 同種類換 `parent`（搬到另一個 Feature） | 不受影響 | 算 | 不重開 | 節點的 digest 不變 |
| 模型 S 的 Rule 和 Clause 互轉 | 受影響（種類變了） | 算 | 重開 | 過期 |
| 其他任何修改 | 受影響 | 算 | 重開 | 過期 |

- 同種類的搬移不算修改：Rule 的內容和意思沒有變，引用它的 Scenario、View 不需要重新確認。這延續內嵌時已經〔推得〕的「Rule 搬到另一個 Feature、內容不變時不算修改」（21 §5），D321 只是讓搬移變成改一個欄位（推得：D147、D247、D321）。
- 交接的範圍成員會因為搬移而改變（Rule 離開或加入某個 Feature）。這不是節點本身的修改，交接要另外比對展開的結果（`pinned` 的節點清單）才看得出來；這是交接的設計（W-03h、P1-16）要處理的，這裡只列成需求。
- Feature 本身不因為 Rule 的新增、刪除、搬移而算修改（21 §5 照舊）。

## 2. 名詞節點（D321 第 2 點）

### 2.1 檔案和欄位

`semantic/nouns/<id>.json`，分類 `semantic`（推得：D243 對 Lifecycle 的處理；回答 20 §2 的資料夾名稱）。

| 欄位 | 內容 |
| --- | --- |
| `key` | 英文識別名稱，小寫開頭的 camelCase（`^[a-z][A-Za-z0-9]*$`，最長 64 字元），在名稱空間裡唯一（§2.3）；MCP 和公式、決策表的顯示用它 |
| `title` | 一行，給人看的詞（例如「折價券金額」）；statement 和步驟裡的引用顯示它 |
| `definition` | 文字定義，片段陣列（§3.2），可以引用其他名詞或 Rule；必填 |
| `type` | 選填；有寫就是有型別的名詞（D306 的欄位、型別、單位、範圍、精度、列舉）。寫法照 `bedrock/expression` 的型別，由 W-03 定案；F-02 先不接受這個欄位，W-03d 加上 |
| `notes`、`derivedFrom` | §1.1 |

- 欄位名稱用 `key`，和 Lifecycle 元素的 `key` 一致：兩者都是「只用在邊界和顯示的英文識別名稱」（P2）。11 §2 的表格寫「名稱」，指的就是這個欄位。公式、Predicate、決策表在 W-03 也用 `key`。
- `title` 是 11 §2 表格之外加的欄位：statement 引用名詞時，中文的句子裡顯示英文的 `key` 不好讀，用定義的第一行又太長。這是提案，owner 可以拿掉，拿掉時顯示退回 `key`。
- `definition` 用片段陣列，和 statement 同一種寫法：領域定義常常要引用別的詞（例如「退款金額：不超過〔付款金額〕」），引用方受 Impact 照顧（D147）。

只有文字定義的名詞（取代 D267、D280 的定義類 Rule）：

```json
{
  "key": "coupon",
  "title": "折價券金額",
  "definition": [{ "text": "顧客結帳時使用的折價券面額，以新台幣元計。" }]
}
```

引用另一個名詞的定義（為了說明寫法而構造的例子）：

```json
{
  "key": "refundAmount",
  "title": "退款金額",
  "definition": [
    { "text": "退回給顧客的金額，不超過" },
    { "ref": "0193f1a0-0000-7000-8000-000000000303" },
    { "text": "。" }
  ]
}
```

W-03d 之後有型別的名詞：

```json
{
  "key": "paymentMethod",
  "title": "付款方式",
  "definition": [{ "text": "顧客選的付款方式：信用卡或貨到付款。" }],
  "type": { "type": "enum", "values": ["card", "cashOnDelivery"] }
}
```

### 2.2 要不要分組

回答 11 §2 的〔待討論〕。建議**不分組**：名詞檔案沒有 `parent` 或群組欄位。

- 理由：名稱空間是整個 Workspace（D324），名詞本來就跨 Feature 共用（ubiquitous language）。掛在一個 Feature 底下是很弱、而且會過時的關聯：被第二個 Feature 用到時，分組就不再代表什麼。搬群組只改檔案、不改意思，卻要核准（D149）。
- 交接不需要分組：範圍內的 Rule、Scenario 引用到的名詞由衍生索引找出來（W-03h）。
- 瀏覽：Workbench 依使用處分組（「被這個 Feature 的 Rule 引用的名詞」，從索引算），加上 `key` 和 `title` 的搜尋。
- 代價：大的 Workspace 裡，沒被引用的名詞只能靠搜尋找到。之後真的需要時，加一個選填的分組欄位是相容的擴充，不改既有資料的意思。
- 會推翻的證據：dogfood 時名詞多到靠使用處和搜尋找不到，或審查時常常需要「這個子領域的全部名詞」而它們沒有共同的使用處。

### 2.3 名稱空間（D324 第 3、4 點）

- **範圍**：名詞、公式、Predicate、決策表的 `key` 共用一個名稱空間，整個 Workspace 一個（D324）。Lifecycle 元素的 `key` 不在裡面，它們的範圍在 Lifecycle 之內（§4.3）；Feature 的 title 也不在裡面。F-02 只有名詞，W-03d 加上另外三種。
- **比對不分大小寫**：`key` 本身區分大小寫地存，重複的判斷用 ASCII 小寫比較，所以 `orderId` 和 `orderID` 不能同時存在。這避免只差大小寫、讀起來一樣的兩個名稱（比照 D238 對 Partition 名稱的做法）。
- **已軟刪除的定義不佔名稱**：引用存的是 ID（P2），已刪除的名詞和新的同名名詞不會混淆，讀取時已刪除的那個加上標示。復原一個已刪除的名詞時，如果名稱已經被沒刪除的定義用了，拒絕復原，要先改名。MCP 用名稱解析時只看沒刪除的定義（回答 11 §2 留給 W-03 的「已軟刪除的定義佔不佔名稱」裡名詞的部分；公式等三種照同一條，推得：D324）。
- **寫入時拒絕**（`semantic.name_duplicate`）：這次寫入新加進來的名稱（新建，或改了 `key`）和變更集裡另一個沒刪除的定義重複。變更集裡已經存在的重複（例如同步帶進來的）不擋其他寫入，也不擋只改其他欄位的寫入，只擋「再加一個」（比照 D255 的模式）。
- **validate 的 error**（`name.duplicate`，擋 merge）：merge 結果裡兩個沒刪除的定義同名。兩個變更集各自新增同一個名稱時，各自寫入都成功（各在自己的變更集裡唯一），先 merge 的那個進去之後，後一個同步，validate 報出重複，改名之後才能 merge（D324）。兩個檔案沒有 Git 衝突，所以只能靠 validate 抓。
- **Impact**：名詞的任何修改（包括 `key`、`title`、`definition`）讓直接引用它的一方受影響（D147）；`type` 的修改沿依賴遞移（D330，W-03）。名詞的 digest 包括 `key`：由名詞產生的 JSON Schema 和 OpenAPI component（D333）會用到名稱，改名對產品有影響。
- **覆蓋**：名詞不是需求，不進測試依據覆蓋和 UI 需求覆蓋（D321），不需要排除的標示；Rule 的 `definition` 欄位和覆蓋的排除程式拿掉。

## 3. 引用和 ID（D324）

### 3.1 原則

- 檔案裡的引用一律存內部 ID（P2）。名稱和 `key` 只出現在 MCP 的輸入輸出和顯示；改名稱只改定義的那個檔案，引用方不動（D323、D324 第 2 點）。
- 內嵌元素（Lifecycle 元素、公式、Predicate、決策表、例子列）的 ID 照 P3：工具配發 UUIDv7，同一個資源改寫時照 ID 保留，搬到另一個資源就換新的 ID。這讓 D321 拿掉的「同一個 ID 在兩個檔案」不會在內嵌元素上重新出現；W-03 的例子列照同一條。
- 引用其他資源裡的內嵌定義（公式、Predicate、決策表）只存定義的 ID，由索引找出它在哪個資源裡；引用 Lifecycle 的內部元素則照 D250 的兩層解析，存 `lifecycleId` 加上元素 ID，因為 Lifecycle 是自成一體的模型，解析、編譯和顯示都需要知道是哪一份。

### 3.2 statement 的片段陣列

- 形狀：每個片段是只有一個欄位的物件，`{ "text": <字串> }` 或 `{ "ref": <內部 ID> }`。
- 寫入時正規化：相鄰的文字片段合併、空字串的文字片段拿掉；至少要有一段去掉空白後不是空的文字（文字欄位必填的原則，11 §2）。同一個目標可以出現多次，順序就是句子的順序。
- **引用目標的種類**：Rule、Clause、名詞。
  - 名詞要能引用：D280 讓定義類 Rule「照常可以被 `{{ref}}` 引用，也照常進 Impact」，D321 把定義移到名詞之後，不允許引用名詞就失去這個能力（推得：D280、D321、D324；回答 21 §2 的〔待討論〕）。
  - 不開放 Feature、Contract、Lifecycle 元素、公式：Feature 和 Contract 是容器；Lifecycle 的關係由錨點表達；公式在 Rule 裡，引用那條 Rule 即可，結構化內容才是權威（D261）。之後要開放時片段的形狀不用改。
  - 種類不對、目標不存在、已軟刪除照 21 §4（種類不對和不存在擋 merge，已刪除只警告；來源已刪除時照 D257 只警告）。
- **上限**：一段 statement 最多 100 個不同的引用（沿用現在的實作上限）。
- **顯示**（D258）：引用換成目標的顯示文字。Rule、Clause 用目標 statement 顯示字串的第一行，截短，裡面的 Rule、Clause 引用不再展開（顯示成「…」），名詞引用照樣顯示 `title`；名詞用 `title`。目標已軟刪除時照樣顯示並標成 `deleted`，不存在時顯示 ID 並標成 `missing`（D258〔推得〕）。
- **像 ID 的文字**：文字片段裡出現像 UUID 的字串時，寫入的回應和 validate 帶一則提示（`semantic.text_looks_like_id`，不屬於 D276 的四種，不擋寫入），提醒改成引用（D324）。

### 3.3 MCP 的輸入和輸出

- **輸入兩種都接受**：片段陣列，或一個字串。字串裡的 `{{ref:<X>}}` 換成引用片段，其他是文字。`<X>` 可以是內部 ID、同一批的 `tmp:` 代號，或名詞的 `key`（只解析沒刪除的名詞；寫的是公式等其他名稱時拒絕，提示改引用定義它的 Rule）。三種寫法的語法互不重疊（UUID、`tmp:` 開頭、camelCase），不會有歧義。
- **字串沒有跳脫**：要在文字裡寫字面的 `{{ref:`，就送片段陣列。拿掉 D259、D273 的跳脫和近似標記規則（D324）。字串裡看起來像標記、但不完全符合的寫法（大小寫不同、多了空白、全形符號）照文字存，另外帶一則提示（`semantic.text_looks_like_ref`），不拒絕；打錯的 ID 由上一節「像 ID 的文字」的提示抓到。
- 解析只在輸入邊界，儲存的格式裡沒有任何標記（D324）。
- **輸出**：讀取單一節點時回傳 `statement`（片段陣列）和 `statementText`（顯示字串，D258）。引用片段在輸出時另外帶 `kind`、`key`（名詞）、`display`、`status`（`missing`、`deleted`）；把讀到的片段原樣送回時，這些輸出用的欄位被忽略。

### 3.4 大綱和搜尋

- 大綱和搜尋回傳 `statementText`（顯示字串），不回傳片段陣列。D272 當時回傳原文是因為換成顯示文字要另外讀目標；現在顯示文字從記憶體裡的衍生索引算，成本很低，而且沒有標記可以回傳了（D324 修訂 D272）。
- 搜尋比對文字片段，也比對引用目標的顯示文字，不分大小寫。搜「折價券」會找到引用名詞 `coupon`（title「折價券金額」）的 Rule。

### 3.5 結構化內容的 ID 引用（和 W-03 一致）

W-03 的格式由 W-03 的設計定案，這裡定下引用的寫法，讓兩邊一致（回答 21 §2「決策表引用名詞、公式時是否同樣存內部 ID」：是）：

| 地方 | 儲存 | MCP 輸入輸出 |
| --- | --- | --- |
| 運算式裡的名詞、公式、Predicate | `{ "noun": <名詞 ID> }`、`{ "formula": <公式 ID> }`、`{ "predicate": <Predicate ID> }` | 同樣的欄位寫名稱 |
| 公式、Predicate、決策表本身 | 各帶工具配發的 `id`（P3）和 `key`；W-03 草案的「以名稱為 key 的物件」改成以 ID 為 key，`key` 放在裡面 | 以 `key` 為 key，`id` 放在裡面（和 §4.6 的 Lifecycle 相同） |
| 決策表引用名詞或公式的欄 | `{ "type": "external", "ref": { "noun" \| "formula" \| "predicate": <ID> } }` | `ref` 寫名稱 |
| 決策表引用 Lifecycle 的欄 | `{ "type": "external", "ref": { "lifecycleId": <ID>, "member": [<member ID>…] } }`，單一 FSM 省略 `member` | `member` 寫 member 的 `key` 路徑 |
| guard 的事件 | `{ "event": <事件元素 ID>, "output", "values" }` | `event` 寫事件的 `key` |
| 例子表的欄和值 | `inputs`、`expects` 是定義的 ID；`values`、`expect` 以定義 ID 為 key | 寫名稱 |
| 例子列的 Lifecycle 位置 | 事件是事件元素 ID；預期狀態是 `{ "member"?: [<member ID>…], "state": <狀態元素 ID> }` | 寫 `key` |
| invariant 錨點連到 Predicate | `"predicate": <Predicate ID>` | 寫名稱 |
| 範例資料的型別 | `"noun": <名詞 ID>` | 寫名稱 |
| 步驟裡值的佔位 | 片段 `{ "value": <定義 ID>, "output"?: <輸出的 key> }`（§5） | 字串寫法由 W-03 定；建議 `{{value:<名稱>}}` 和 `{{value:<決策表>.<輸出>}}`，和 `{{ref:}}` 一致，也不和文字裡的 `<` 衝突 |

- MCP 的輸入用名稱時，在寫入的交易裡、套用這一批的建立和改名之後，用變更集的名稱索引換成 ID；解析不到時整批拒絕並回傳診斷。輸入也可以直接寫 ID。
- 交給 `bedrock/expression`、`bedrock/decision` 的定義，名稱一律用 ID 衍生的名稱（`x` 加上 ID 的 32 位十六進位，符合 bedrock 的 camelCase 規則），回傳的診斷和結果再換回 `key` 顯示（P4，和 §4.8 的 Lifecycle 相同）。這讓 D328「抽樣的 seed 由內容決定」不受改名影響。

### 3.6 衍生索引

- **節點**：資源本身，加上每一個帶 ID 的內嵌元素（Lifecycle 的機器、member、狀態、事件、signal、observable、assertion；W-03 的公式、Predicate、決策表、例子列），記下所在的資源。D110 的「目標不存在、已軟刪除」對內嵌元素也用一般規則判斷：元素不在了就是不存在，所在的資源軟刪除了就是已刪除。
- **名稱索引**：沒刪除的定義的 `key`（小寫）→ 定義的 ID；重複時是 `name.duplicate`（§2.3）。
- **結構性引用**（D95；F 之後的完整清單，W-03 的列由 W-03 確認）：

  | 來源 → 目標 | 存放位置 | 解析 |
  | --- | --- | --- |
  | Rule 的 `parent` → Feature（模型 S 另有 Contract） | Rule | 寫入時檢查（§1.5），validate 再檢查 |
  | statement 的引用 → Rule、Clause、名詞 | Rule、Clause | 一般規則（D110） |
  | 名詞 `definition` 的引用 → Rule、Clause、名詞 | 名詞 | 一般規則 |
  | 步驟的名詞引用 → 名詞 | Scenario | 一般規則 |
  | `anchors` → Lifecycle 和裡面的事件或狀態 | Rule、Clause | 兩層解析（contributor）：Lifecycle 不存在、元素不存在是 error；事件不是公開事件、condition 錨點的事件不是條件事件、member 路徑不對是種類不對的 error（21 §4） |
  | 決策表的 Lifecycle 欄 → Lifecycle 和 member | Rule、Clause | 兩層解析 |
  | `guards[].event` → 事件元素 | Rule、Clause | 寫入時檢查要是同一條 Rule 的 condition 錨點的事件（11 §7.3〔推得〕照舊；D274 的同名歧義不再存在） |
  | `eventPath` → Lifecycle 和事件 | Scenario | 兩層解析 |
  | Scenario 的 `fixtures` → 範例資料 | Scenario | 一般規則（現況） |
  | W-03：運算式、決策表的欄、例子表、invariant 錨點的 `predicate`、範例資料的 `noun` → 定義 | 各自的來源 | 一般規則，目標是定義的 ID；種類不對（例如把公式當名詞）是 error |

- 刪掉索引重建的結果相同（現況的要求照舊）。

## 4. Lifecycle 的元素格式和編譯器（D323、D325）

### 4.1 檔案結構

`semantic/lifecycles/<id>.json`：

| 欄位 | 內容 |
| --- | --- |
| `subject` | `{ title, summary }`，title 一行（D253） |
| `root` | 根機器的元素 ID |
| `machines` | 以元素 ID 為 key 的物件：每一個 FSM 或合成的宣告，全部攤平在這裡 |
| `fold` | 選填，`{ member?: [<member ID>…], merge: { <細狀態 ID>: <粗狀態 ID> } }`；`member` 是投影的目標，根是 FSM 時省略 |
| `notes`、`derivedFrom` | §1.1 |

- **攤平宣告**：Config 的 `defs` 只是詞法範圍，可以巢狀、內層遮蔽外層。元素用 ID 引用，不需要詞法範圍，所以所有機器都放在 `machines`，機器的 `key` 在整份 Lifecycle 裡唯一。編譯時全部放進根的 `defs`（Config 的查找是由內往外，放在根就到處都找得到）。試作的模型的 `defs` 都在根，攤平之後編譯出來的 Config 和原本相同。
- 以 ID 為 key 的物件：元素的 ID 在結構上就不重複，順序沒有意義（Config 也是物件），寫出來的位元組固定（P6）。

### 4.2 元素

| 元素 | 在哪裡 | 欄位 |
| --- | --- | --- |
| 機器（FSM） | `machines` | `key`、`kind: "fsm"`、`initial`（狀態元素 ID）、`states`、`events`、選填的 `signals`、`observables`、`assertions`、`title` |
| 機器（合成） | `machines` | `key`、`kind: "composition"`、`members`、`events`、選填的 `routes`、`signals`、`finalMembers`（member ID 陣列）、`observables`、`assertions`、`title` |
| member | 合成的 `members` | `key`、`machine`（被引用的機器 ID）、選填的 `title` |
| 狀態 | FSM 的 `states` | `key`、選填的 `on`（`{ <事件 ID>: <狀態 ID> }`，沒有轉換時省略）、`final: true`、`transient: true`（過渡步驟）、`narrative`（一行） |
| 事件（FSM） | FSM 的 `events` | `key`；根是 FSM 時另外有下一列的說明和旗標 |
| 事件（合成的公開事件） | 合成的 `events` | `key`、`dispatch`（`[{ member, event }]`，member ID 和那個 member 的機器裡的事件 ID）、選填的 `title`（一行）、`initiator`（`user`、`service`、`environment`）、`condition: true`、`interrupt: true`（D300） |
| signal（FSM） | FSM 的 `signals` | `key`、`select`（`{ source?, event?, target? }`，狀態和事件的 ID，至少一項） |
| signal（合成） | 合成的 `signals` | `key`、`forward`（`{ member, signal }` 或 `{ final: true }`） |
| route | 合成的 `routes` | `{ from: { member, signal }, to: [{ member, event, optional? }] }`；沒有自己的 ID，沒有人引用它 |
| observable | 機器的 `observables` | `key`、`predicate`、選填的 `title` |
| assertion | 機器的 `assertions` | `key`、`necessary`（`true` 或 `false`，必填，D323）、`kind`、`when?`、`assert`、`event?`（transition 種類）、`within?`、選填的 `title` |

- **說明和旗標只寫在根的公開事件**：`title`、`initiator`、`condition`、`interrupt` 只對根的公開事件有意義（錨點只能指向公開事件，衍生 Gherkin 只用公開事件的 title，11 §7.3、§7.5），寫在 member 內部的事件上時拒絕寫入。根是 FSM 時，它的事件就是公開事件。
- predicate（`when`、`assert`、observable）和 Config 的形狀相同，名稱換成元素 ID：`{ kind: "state", member?: <member ID>, is: <狀態 ID> }`、`{ kind: "enabled", member?, event: <事件 ID> }`、`{ kind: "observable", member?, name: <observable ID> }`、`{ kind: "signal", signal: <signal ID>, count? }`、`{ kind: "unchanged", member? }`，加上 `all`、`any`、`not`、`implies`。`member` 照 Config 只能是宣告它的合成的直接 member。
- 狀態的敘述寫在狀態元素上。同一台 FSM 被好幾個 member 使用時，敘述是共用的；衍生 Gherkin 和顯示在前面加上 member 的 `title`（沒有就用 `key`），例如「第二段：已完成」（§4.10）。這延續「每個元素只寫一次」（D323），不另外存每個 member 的敘述。

### 4.3 `key`

- 寫法：英文識別名稱，小寫開頭的 camelCase（11 §7.2），套用到所有元素，包括機器、signal、observable、assertion（推得：D250、D323）。
- 不重複的範圍：機器在整份 Lifecycle 內；member 在同一個合成內；狀態在同一台 FSM 內；事件、signal、observable、assertion 各自在同一台機器內。不同種類可以同名（11 §7.2 的「三種範圍可以同名」照舊，推得：D250、D323；回答 11 §7.2 的〔待討論〕）。
- 改 `key` 就是一般的寫入，只改這份 Lifecycle（D323）。

### 4.4 合成和重用 def 的引用路徑

- 一台 FSM 被兩個 member 使用時（例如 `first`、`second` 都是 `task`），「`second` 的 `done`」和「`first` 的 `done`」是不同的狀態，只靠狀態元素 ID 分不出來。所以指向合成裡的狀態時，另外寫 **member 路徑**：從根的合成往下、一路到那台 FSM 的 member ID 陣列，例如 `[<deploy 的 ID>, <second 的 ID>]`（audit A2：結構化的陣列，不是字串語法）。
- 根是 FSM 時沒有 member 路徑。根是合成時，指向狀態一定要寫路徑，即使那台 FSM 現在只被一個 member 使用：之後加上第二個 member 時，既有的引用不會變得有歧義。
- 顯示時照 D256 寫成 `deploy.second=done`（只在顯示）。
- 公開事件不需要路徑：錨點和 `eventPath` 只能指向根的公開事件（11 §7.3）。

### 4.5 其他資源的引用

| 引用 | 儲存 | MCP 的 key 寫法 |
| --- | --- | --- |
| 事件錨點 | `{ "lifecycleId", "event": <事件 ID>, "kind" }` | `"event": "submit"` |
| 狀態錨點 | `{ "lifecycleId", "state": <狀態 ID>, "member"?: [<member ID>…], "kind" }` | `"state": "unknown", "member": ["merge"]` |
| `eventPath` | `{ "lifecycleId", "events": [<事件 ID>…] }` | `"events": ["submit", "paymentAccepted"]` |
| 決策表的 Lifecycle 欄、guard、例子列 | §3.5 | §3.5 |
| `fold`（在 Lifecycle 自己裡面） | §4.1 | `member` 寫 key 路徑，`merge` 寫狀態 key |

- 輸入的每個位置可以寫 `key`（字串）、ID（字串）或讀取時拿到的 `{ id, key }` 物件；物件裡 `id` 優先，`key` 只是參考（讀回來、改了名再原樣送回時不會出錯）。key 在同一批寫入套用之後的 Lifecycle 裡解析。
- 輸出一律帶 `{ id, key }`，加上顯示用的路徑字串。
- 錨點寫入時的檢查照 11 §7.3：種類和目標的組合、重複的錨點（同一個 Lifecycle、目標、種類）在寫入時拒絕；名稱寫法的檢查（camelCase）不再需要，因為存的是 ID。

### 4.6 MCP 的 key 檢視和寫入

- 讀取 Lifecycle 時回傳 **key 檢視**：形狀和儲存相同，但每一層改成以 `key` 為 key、`id` 放在裡面，引用寫 `key`（例子見 §4.13）。要看原始的 Config 時另外選「Config」檢視（key 名稱模式編譯，§4.8）。
- 寫入是整份取代（D262：常見修改的巨集操作在 dogfood 之後評估），輸入是 key 檢視：
  - 元素帶 `id` 就是那個既有的元素（可以改 `key`，這就是改名）。
  - 沒帶 `id`、但同一種元素在同一個範圍裡有同樣 `key` 的既有元素時，沿用那個元素的 ID。所以不帶 ID、只用 key 改寫整份模型，也不會讓身分全部換掉。
  - 其他的是新元素，工具配發 ID。
  - 既有的元素沒出現就是移除。移除之後還被引用時照 11 §7.3「名稱被刪掉時」：寫入成功，validate 報目標不存在，擋 merge。
- 改名必須帶 `id`。只改 key、不帶 id 時，工具看到的是「刪掉一個、新增一個」，引用會斷，validate 會報出來；回應另外提示「看起來像改名，請帶 `id`」（同一範圍裡剛好一個移除、一個新增時）。

### 4.7 寫入時的檢查（同一個資源，11 §2）

- 格式：欄位、必填、值的種類；`key` 的寫法和不重複；說明和旗標只在根的公開事件；`necessary` 必填（D323）；敘述和 title 只能一行。
- 內部引用都解析得到：`root`、member 的 `machine`（不能形成循環）、`initial` 和 `on` 的目標在同一台 FSM、`on` 的事件屬於同一台 FSM、`dispatch` 和 `routes` 的 member 是直接 member、事件和 signal 屬於那個 member 的機器、predicate 的 member、狀態、事件、observable、signal 都在範圍內、`fold` 的 member 路徑指到 FSM、`merge` 的狀態屬於那台 FSM；根是 FSM 時 `machines` 只能有它自己（Config 的 FSM 沒有 `defs`）。
- 編譯成 Config 之後 `defineLifecycle()` 的 error 擋寫入，預算的規則照 11 §7.2（編譯完成之前就用完拒絕，探索時用完照樣寫入、回報檢查沒有完成）。
- `fold.merge` 的鏈和循環不擋寫入（D301）。

### 4.8 編譯器

- **位置：specdesk**（`src/platform/semantic/lifecycle-compile.ts`）。理由照 D325 的內聚準則：元素格式是 specdesk 自己的格式（D323），裡面有 specdesk 的概念（發動者、條件事件、過渡步驟、中斷、必要標示、敘述），編譯器和反向的對應（把 bedrock 的結果對回元素）都跟著這個格式；`bedrock/lifecycle` 繼續只認 Config，F-04 不需要改 bedrock（推得：D325、D307；回答 11 §7.2 的〔待討論〕）。決定審查 A2 當時傾向放在 bedrock，是在還沒有決定「編譯時用 ID 衍生的名稱」之前；用 ID 衍生的名稱之後，bedrock 的輸出本來就以元素為單位，不需要知道 ID 的概念。
- **編譯名稱（Q2）**：交給 bedrock 分析的 Config 裡，每個名稱（根和機器的 `id`、`defs` 的 key、member、狀態、事件、signal、observable、assertion）用元素 ID 衍生的名稱：`x` 加上 ID 去掉連字號的 32 位十六進位，例如 `x0193f1a0000070008000000000000411`。
  - 理由（P4）：bedrock 在同樣長度的見證路徑之間依名稱排序決定。實驗裡（[Lifecycle 編譯名稱的實驗](../../research/2026-12-08-f00-lifecycle-naming/README.md)），用 key 編譯時只把事件 `targetAdvancedConflict` 改名，slice A 的 52 條衍生路徑就有 10 條換成別條；D323 的 digest 不含 `key`，所以這種改名不會讓交接過期，交接裡的 `derivedPaths`、衍生 Scenario 和 `@spec:path:` 卻變了。用 ID 衍生的名稱，改名完全不影響分析。
  - 代價：和現在（key 編譯）的結果相比，三份 slice A 模型的可達狀態數、案例數、每一條 assertion 的結果、`define()` 的 warning 都相同，但每份有 10 條同長的見證路徑選了另一條。D323「分析結果和原樣存放時相同」要改寫成這個意思（§11 Q2）。
- **兩種模式**：ID 名稱模式給所有分析用；key 名稱模式只給「Config 檢視」和等價性的測試用（§4.12）。
- **對回元素**：bedrock 回傳的名稱（快照、事件、診斷的 `path`）去掉 `x` 就是元素 ID，再對到 JSON pointer（給診斷的位置）和 `key`、title（給顯示）。診斷訊息裡的名稱換成 `key`。
- **決定性**：同樣的元素格式一定編譯出位元組相同的 Config（物件 key 依 canonical 排序、陣列已正規化），所以 definition 可以依 digest 快取（現況照舊）。

### 4.9 digest：行為的投影

- 定義：Lifecycle 的內容遞迴拿掉 `key`、`title`、`narrative`、`subject`、`notes`、`derivedFrom` 之後的 canonical JSON，SHA-256，寫成 `sha256:<hex>`（D323）。
- 包括結構和 ID，也包括 `initiator`、`condition`、`interrupt`、`transient`、`necessary` 和 `fold`。D323 說 digest「不含說明和 key」，排除的只有這兩類；這些旗標不是說明，它們決定 specdesk 的檢查（條件事件要有 condition Rule、只用使用者事件走不到 final、過渡步驟只有一種結果、哪些 assertion 的 FAIL 算已知矛盾、折疊檢視），改了會改變交接裡的診斷（推得：D323 的字面）。
- 所以：只改 title、敘述、key 時交接不過期、Lifecycle 矛盾的豁免不失效（D278、D323）；改旗標、結構、刪掉又重建元素（ID 變了）都會。
- Impact 照 21 §5 看整個檔案（只排除 `notes`、`derivedFrom`），所以只改 key 或說明時，錨定它的 Rule 照樣受影響，只是交接不過期；這是 21 §5 既有的分工。

### 4.10 衍生 Gherkin

- 步驟的文字照 11 §7.5：Given、Then 用狀態的敘述（FSM 被好幾個 member 使用時加上 member 的 title，§4.2），When 用公開事件的 title；自我迴圈照 D284。
- 衍生路徑的事件序列是事件元素 ID（ID 名稱模式的結果），顯示時換成 key 和 title。
- **`@spec:path:`（Q3）**：`@spec:path:<事件 ID 序列的摘要>`，摘要是 `lifecycleId` 和事件 ID 序列的 SHA-256，取 Crockford base32 的前 16 個字元（80 位元；一份 Lifecycle 最多 1,000 個衍生案例，碰撞機率可以忽略）。`@spec:lifecycle:<Lifecycle ID>` 照舊。改名不改變 tag，產品測試的追溯不斷；手寫 Scenario 的 `@spec:id:` 和例子列的 tag（D321）本來就是不透明的 ID，做法一致。路徑的可讀性由步驟文字和標題提供。

### 4.11 拿掉的機制

D323 之後不再需要的東西，在 F-04b 刪除：

- `src/platform/semantic/lifecycle-rename.ts`（330 行）和它的測試（`tests/lifecycle-rename.test.ts`，860 行）。
- MCP 工具 `rename_contract_names` 和它的 schema（`semantic-http.ts` 的 `contractRenameSchema`）。第 1 階段沒有其他「名稱就是契約」的識別（i18n key、`operationId`、Widget ID 在之後的階段），24 §1 的「通用的原子改名」分組留著，實作跟著那些模組。
- 資料庫表 `change_set_lifecycle_renames`：照 `migrations.ts` 的規則（已發布的 migration 不改不刪），新增一個 migration 刪表；`schema.ts` 拿掉表的型別；`store.ts` 的讀寫和刪除專案時的清理拿掉。
- `trailers.ts` 的 `Specdesk-Lifecycle-Rename` 和備份大小的檢查（`semantic.rename_backup_too_large`）、`change-sets.ts` 重建時的 `lifecycle_rename_unrecorded`。沒有任何部署有舊的備份（owner，2026-12-03），所以讀舊備份的相容也不用留（D299 的「沒有這行的舊備份照樣讀得到」不再適用）。
- 錨點的 D274 同名歧義拒絕（`semantic.decision_table_guard_ambiguous`）。
- `tests/lifecycles.test.ts` 釘住 `bedrock/lifecycle/schema.json` sha256 的測試：Config 不再是 Workspace 格式（D323），不需要釘住。
- `lifecycle.ts` 的 `MERIFOLD_CONFIG_KEYS`、`MERIFOLD_STATE_KEYS` 白名單（audit 列的妥協）。

### 4.12 驗證方法

「分析結果和原樣存放時相同」的驗證，分三層：

1. **結構等價**：用匯入器（Config 加舊外殼 → 元素格式）把四份 fixture 轉成新格式，再用 key 名稱模式編譯回 Config，和原本的 `model` 比對 canonical JSON，逐字相同（試作的 `title`、`transient` 這種 Config 上的 metadata 在轉成 fixture 時已經搬到外殼，11 §7.2）。匯入器和編譯器另外做性質測試：隨機產生的 Config（含巢狀合成、重用 def、routes、emits、assertion 的各種 predicate）來回轉換後相同。
2. **分析等價**（Q2 選 (a) 時）：ID 名稱模式和 key 名稱模式的可達狀態數、可用事件表（對回元素後）、衍生案例數、每一條 assertion 的結果、`define()` 的診斷碼和位置（對回元素後）、整合層 lint 標出的項目（對回元素後）都相同；衍生路徑只要求每一條都是合法的最短路徑、涵蓋同一組事件效果，不要求逐條相同。結束條件 3 的數字照舊：slice A 依事件效果 52 個案例，加上 `compact` 40 個，全部可達邊覆蓋加上 `compact` 160 個。
3. **改名不變**：任意改元素的 `key`，ID 名稱模式的所有輸出（包括衍生路徑和 `@spec:path:`）逐字相同，digest 也相同。

### 4.13 完整例子

訂單付款（根是 FSM），儲存的格式：

```json
{
  "subject": { "title": "訂單付款", "summary": "訂單從結帳到付款完成。" },
  "root": "0193f1a0-0000-7000-8000-000000000410",
  "machines": {
    "0193f1a0-0000-7000-8000-000000000410": {
      "key": "orderPayment",
      "kind": "fsm",
      "initial": "0193f1a0-0000-7000-8000-000000000411",
      "states": {
        "0193f1a0-0000-7000-8000-000000000411": { "key": "draft", "narrative": "訂單還在購物車", "on": { "0193f1a0-0000-7000-8000-000000000421": "0193f1a0-0000-7000-8000-000000000412" } },
        "0193f1a0-0000-7000-8000-000000000412": { "key": "awaitingPayment", "narrative": "訂單等待付款", "on": { "0193f1a0-0000-7000-8000-000000000422": "0193f1a0-0000-7000-8000-000000000413", "0193f1a0-0000-7000-8000-000000000423": "0193f1a0-0000-7000-8000-000000000412" } },
        "0193f1a0-0000-7000-8000-000000000413": { "key": "paid", "narrative": "訂單已付款", "final": true }
      },
      "events": {
        "0193f1a0-0000-7000-8000-000000000421": { "key": "submit", "title": "顧客結帳", "initiator": "user" },
        "0193f1a0-0000-7000-8000-000000000422": { "key": "paymentAccepted", "title": "付款被接受", "initiator": "service", "condition": true },
        "0193f1a0-0000-7000-8000-000000000423": { "key": "paymentRejected", "title": "付款被拒絕", "initiator": "service", "condition": true }
      },
      "assertions": {
        "0193f1a0-0000-7000-8000-000000000431": {
          "key": "paidAcceptsNoPayment",
          "title": "已付款不能再付款",
          "necessary": true,
          "kind": "invariant",
          "when": { "kind": "state", "is": "0193f1a0-0000-7000-8000-000000000413" },
          "assert": { "kind": "not", "of": { "kind": "any", "of": [
            { "kind": "enabled", "event": "0193f1a0-0000-7000-8000-000000000422" },
            { "kind": "enabled", "event": "0193f1a0-0000-7000-8000-000000000423" }
          ] } }
        },
        "0193f1a0-0000-7000-8000-000000000432": { "key": "paidIsReachable", "necessary": false, "kind": "reachability", "assert": { "kind": "state", "is": "0193f1a0-0000-7000-8000-000000000413" } }
      }
    }
  }
}
```

同一份的 MCP key 檢視（讀取的輸出、寫入的輸入；寫入時 `id` 可以省略）：

```json
{
  "subject": { "title": "訂單付款", "summary": "訂單從結帳到付款完成。" },
  "root": "orderPayment",
  "machines": {
    "orderPayment": {
      "id": "0193f1a0-0000-7000-8000-000000000410",
      "kind": "fsm",
      "initial": "draft",
      "states": {
        "draft": { "id": "0193f1a0-0000-7000-8000-000000000411", "narrative": "訂單還在購物車", "on": { "submit": "awaitingPayment" } },
        "awaitingPayment": { "id": "0193f1a0-0000-7000-8000-000000000412", "narrative": "訂單等待付款", "on": { "paymentAccepted": "paid", "paymentRejected": "awaitingPayment" } },
        "paid": { "id": "0193f1a0-0000-7000-8000-000000000413", "narrative": "訂單已付款", "final": true }
      },
      "events": {
        "submit": { "id": "0193f1a0-0000-7000-8000-000000000421", "title": "顧客結帳", "initiator": "user" },
        "paymentAccepted": { "id": "0193f1a0-0000-7000-8000-000000000422", "title": "付款被接受", "initiator": "service", "condition": true },
        "paymentRejected": { "id": "0193f1a0-0000-7000-8000-000000000423", "title": "付款被拒絕", "initiator": "service", "condition": true }
      },
      "assertions": {
        "paidAcceptsNoPayment": { "id": "0193f1a0-0000-7000-8000-000000000431", "title": "已付款不能再付款", "necessary": true, "kind": "invariant", "when": { "kind": "state", "is": "paid" }, "assert": { "kind": "not", "of": { "kind": "any", "of": [{ "kind": "enabled", "event": "paymentAccepted" }, { "kind": "enabled", "event": "paymentRejected" }] } } },
        "paidIsReachable": { "id": "0193f1a0-0000-7000-8000-000000000432", "necessary": false, "kind": "reachability", "assert": { "kind": "state", "is": "paid" } }
      }
    }
  }
}
```

key 名稱模式編譯出來的 Config 就是 spike 的 `order.lifecycle.json`（拿掉 `$comment`）；ID 名稱模式的開頭：

```json
{
  "kind": "fsm",
  "id": "x0193f1a0000070008000000000000410",
  "initial": "x0193f1a0000070008000000000000411",
  "states": {
    "x0193f1a0000070008000000000000411": { "on": { "x0193f1a0000070008000000000000421": "x0193f1a0000070008000000000000412" } }
  }
}
```

錨定在這份 Lifecycle 上的 Rule（儲存）：

```json
{
  "parent": "0193f1a0-0000-7000-8000-000000000101",
  "rank": "a6",
  "statement": [{ "text": "付款金額不符時拒絕；貨到付款且總額超過 20000 元時拒絕；其他接受。" }],
  "anchors": [
    { "lifecycleId": "0193f1a0-0000-7000-8000-000000000401", "event": "0193f1a0-0000-7000-8000-000000000422", "kind": "condition" },
    { "lifecycleId": "0193f1a0-0000-7000-8000-000000000401", "event": "0193f1a0-0000-7000-8000-000000000423", "kind": "condition" }
  ]
}
```

合成和重用 def（bedrock README 的 pipeline：`first`、`second` 都是 `task`，`first` 完成的 signal 接到 `second` 的 `run`）：

```json
{
  "subject": { "title": "兩段工作", "summary": "第一段完成後自動開始第二段。" },
  "root": "0193f1a0-0000-7000-8000-000000000610",
  "machines": {
    "0193f1a0-0000-7000-8000-000000000610": {
      "key": "pipeline",
      "kind": "composition",
      "members": {
        "0193f1a0-0000-7000-8000-000000000612": { "key": "first", "machine": "0193f1a0-0000-7000-8000-000000000611", "title": "第一段" },
        "0193f1a0-0000-7000-8000-000000000613": { "key": "second", "machine": "0193f1a0-0000-7000-8000-000000000611", "title": "第二段" }
      },
      "events": {
        "0193f1a0-0000-7000-8000-000000000618": { "key": "run", "title": "開始第一段", "initiator": "user", "dispatch": [{ "member": "0193f1a0-0000-7000-8000-000000000612", "event": "0193f1a0-0000-7000-8000-000000000616" }] }
      },
      "routes": [
        { "from": { "member": "0193f1a0-0000-7000-8000-000000000612", "signal": "0193f1a0-0000-7000-8000-000000000617" }, "to": [{ "member": "0193f1a0-0000-7000-8000-000000000613", "event": "0193f1a0-0000-7000-8000-000000000616" }] }
      ],
      "signals": { "0193f1a0-0000-7000-8000-000000000619": { "key": "completed", "forward": { "final": true } } },
      "finalMembers": ["0193f1a0-0000-7000-8000-000000000612", "0193f1a0-0000-7000-8000-000000000613"],
      "assertions": {
        "0193f1a0-0000-7000-8000-000000000620": { "key": "canFinish", "title": "兩段都做得完", "necessary": true, "kind": "reachability", "assert": { "kind": "final" } }
      }
    },
    "0193f1a0-0000-7000-8000-000000000611": {
      "key": "task",
      "kind": "fsm",
      "initial": "0193f1a0-0000-7000-8000-000000000614",
      "states": {
        "0193f1a0-0000-7000-8000-000000000614": { "key": "idle", "narrative": "還沒開始", "on": { "0193f1a0-0000-7000-8000-000000000616": "0193f1a0-0000-7000-8000-000000000615" } },
        "0193f1a0-0000-7000-8000-000000000615": { "key": "done", "narrative": "已完成", "final": true }
      },
      "events": { "0193f1a0-0000-7000-8000-000000000616": { "key": "run" } },
      "signals": { "0193f1a0-0000-7000-8000-000000000617": { "key": "completed", "select": { "target": "0193f1a0-0000-7000-8000-000000000615" } } }
    }
  }
}
```

指向「第二段已完成」的錨點要寫 member 路徑，顯示成 `second=done`，衍生 Gherkin 寫「第二段：已完成」：

```json
{ "lifecycleId": "0193f1a0-0000-7000-8000-000000000601", "state": "0193f1a0-0000-7000-8000-000000000615", "member": ["0193f1a0-0000-7000-8000-000000000613"], "kind": "invariant" }
```

## 5. Scenario 內部模型的基礎（D331）

回答 11 §2 的〔待討論〕（內部模型的欄位、步驟參數怎麼綁到名詞、寫入時要不要照舊檢查步驟順序）裡屬於基礎的部分。

### 5.1 欄位

| 欄位 | 內容 |
| --- | --- |
| `title` | 一行 |
| `given` | 步驟陣列，可以是空的 |
| `when` | 步驟陣列，至少一步 |
| `then` | 步驟陣列，至少一步 |
| `demonstrates` | 關係（Rule、Clause、Feature、Contract；模型 M 是 Rule、Feature），至少一個 |
| `eventPath` | 選填，§4.5 |
| `fixtures` | 選填，範例資料（現況） |
| `examples` | 選填，例子表，W-03 定格式（D318、D321 第 3 點） |
| `notes`、`derivedFrom` | §1.1 |

- 步驟是 `{ "text": <片段陣列> }`，物件留給之後可能的欄位。
- **步驟分三段，不再有關鍵字欄位和順序檢查**（P5）：Gherkin 的 `Given* → When+ → Then+` 直接是結構，寫不出不合法的順序，寫入時不需要檢查（推得：D331 讓內部模型和 Gherkin 分開）。D66 的「關鍵字不帶語言」因此變成「段落本身不帶語言」，匯出時照樣選語言。spec-tool 的步驟順序案例在 P1-02 的對照表改成「改寫：結構上不可能」（D335）。
- **步驟文字是片段陣列**，三種片段：
  - `{ "text" }`：文字。
  - `{ "ref": <名詞 ID> }`：綁到名詞的詞，匯出時換成名詞的 `title`，名詞改了 Scenario 受影響（D147）。這就是沒有例子表的 Scenario「綁到名詞」的方式。只能指向名詞：步驟寫的是情境，引用 Rule 沒有意義。
  - `{ "value": <定義 ID>, "output"?: <輸出的 key> }`：值的佔位，匯出時換成例子列的值。只在有例子表、而且那個定義列在例子表的欄時合法，規則由 W-03f 定（W-03 草案的 `<名稱>` 佔位改成這種片段）。F-06 先不接受這種片段。
- 每一步匯出後必須是一行：文字片段不能有換行字元（11 §2 的「一行」定義），名詞的 `title` 本來就是一行。
- `eventPath` 和步驟分開，照 11 §7.5。

```json
{
  "title": "折價券超過小計時不能結帳",
  "given": [
    { "text": [{ "text": "購物車小計 100 元，" }, { "ref": "0193f1a0-0000-7000-8000-000000000301" }, { "text": " 300 元" }] }
  ],
  "when": [{ "text": [{ "text": "顧客結帳" }] }],
  "then": [{ "text": [{ "text": "結帳被擋下，訂單留在購物車" }] }],
  "demonstrates": ["0193f1a0-0000-7000-8000-000000000206"]
}
```

MCP 可以把步驟寫成字串，照 §3.3 解析：`"given": ["購物車小計 100 元，{{ref:coupon}} 300 元"]`。

### 5.2 Gherkin 匯出

- 範圍照 11 §2（模型 S 是 Feature 或 Contract，模型 M 只有 Feature），一個範圍一個 `.feature` 檔，關鍵字語言是參數（D66）。
- 每一段的第一步用那一段的關鍵字（Given、When、Then），其餘用 And。
- 文字片段原樣輸出，名詞引用換成 `title`，例子表的佔位換成那一列的值（W-03）。
- tag 照 D250：手寫 Scenario 是 `@spec:id:` 和每個 `demonstrates` 目標的 `@spec:demonstrates:`；例子表的每一列是一個 Scenario，帶 `@spec:id:<列的 ID>` 和 `@spec:examples:<Scenario ID>`（D321）。
- 匯出結果要能被 `@cucumber/gherkin` 解析（現況照舊）；步驟寫出來會被讀成另一個關鍵字時回 `gherkin.ambiguous_step`（現況照舊）。

## 6. bedrock 的能力歸屬（D325）

回答 11 §7.4 的〔待討論〕。準則照 D325：和 specdesk 概念無關的通用分析放進 bedrock，共用套件內部的探索和預算；錨點、驗證依據、readiness、覆蓋、診斷種類留在 specdesk。

| 能力 | 現在 | 歸屬 | 理由 | bedrock 的 API（草擬） |
| --- | --- | --- | --- | --- |
| 折疊：把可達的轉換投影到一個 member，依 merge 表合併狀態（鏈遞移合併、循環時沒有結果），找出非決定性 | `lifecycle-lint.ts` 的 `foldMerge`、`foldGraph` | **bedrock** | 純粹是模型的抽象，和 specdesk 無關；共用 bedrock 的探索和預算 | `foldLifecycle(definition, { member, merge }, limits)` → 粗狀態、邊、非決定性、鏈和循環 |
| 只用一組指定事件時，哪些可達狀態走不到 final | `userOnlyFinish` | **bedrock**（分析）；specdesk 決定那組事件（`initiator: user` 而且不是條件事件），排除過渡步驟、標成資訊（D296） | 「限定事件的可完成性」是通用的圖分析 | `findStatesUnableToFinish(definition, { events }, limits)` |
| 空的狀態機：沒有任何可達的轉換改變狀態 | `lintLifecycle` 的一段 | **bedrock**（判斷）；訊息照 D260、種類照 D276 留在 specdesk | 通用的模型性質 | `hasStateChangingTransition(definition, limits)` |
| 事件序列重放，回報第一個走不通的位置 | `event-path.ts` 的重放 | **bedrock**（重放）；D110 的引用解析、已知矛盾的歸屬、檢查標示留在 specdesk | 通用的執行語意；W-03 的例子列也要用 | `replayLifecycle(definition, events)` → 走到的快照或失敗的位置 |
| 可達快照在某些 member 上的投影，可以限定「某個事件可以發生」 | 還沒有（P1-33 要用） | **bedrock** | D263 跨模型 guard 檢查的通用部分：可達的組合、條件事件可以發生的快照 | `getReachableProjections(definition, { members, whenEnabled? }, limits)` |
| 可用事件表（每個可達狀態可以發生哪些事件、到哪裡） | `enabledTable` | **bedrock** | 從可達圖算的通用檢視，和預算綁在一起 | `getEnabledTable(definition, limits)` |
| specdesk 自己的可達圖列舉和上限（20,000 個狀態） | `lifecycleGraph` | **刪除** | 上面幾項搬進 bedrock 之後，預算只剩 bedrock 一套（audit B2） | — |
| 缺用語（事件沒有 title 或發動者、狀態沒有敘述） | `lintLifecycle` | specdesk | 欄位是 specdesk 的 | — |
| 過渡步驟只有一種結果、只有中斷事件離開 | `transientSteps` | specdesk | `transient`、`interrupt` 是 specdesk 的旗標；分析只看宣告的轉換，很小 | — |
| 條件事件沒有 condition Rule | `anchors.ts` | specdesk | 錨點是 specdesk 的概念 | — |
| 決策表的 guard 在可達快照上永遠成立或永遠不成立、決策表缺口只報可達的組合（P1-33） | 還沒有 | specdesk 組合：可達投影（bedrock/lifecycle）＋排除區域的決策表分析（bedrock/decision，W-03c） | guard、條件事件、D282 的假設說明是 specdesk 的概念（D307） | — |
| 衍生 Scenario 的文字、狀態圖的 mermaid | `derived-scenarios.ts`、`lifecycle-lint.ts` | specdesk | 用 specdesk 的 title、敘述、key 呈現；bedrock 只給結構 | — |
| 編譯器和對回元素 | 新的 | specdesk | §4.8 | — |
| 測試計畫（依事件效果） | bedrock（現況） | bedrock | 不變 | — |

- 搬進 bedrock 的程式要達到 bedrock 的門檻：每個模組 coverage ≥ 90%，`lifecycle` 的 mutation ≥ 90（D325，`stryker.lifecycle.config.json` 的 break 是 90）。既有的分析結果不變（D310）。
- bedrock 的這些 API 用 Config 的名稱（也就是 ID 衍生的名稱），不需要知道 specdesk 的元素格式。
- 細化檢查（D250：第 1 階段不做）、比較時隱藏事件（P1-24 需要時再加）、數量不固定的主體（D250 時機已定）不在 F-05 的範圍。

## 7. F-B6：Rule 和 Clause 要不要合併（D322）

詳細的方法、資料和程式在 [F-B6 的對照](../../research/2026-12-08-rule-clause-comparison/README.md)。

### 7.1 兩個模型

- **S（分開）**：D321 照現狀。Feature 裡是 Rule、Contract 裡是 Clause，都在 `semantic/rules/`，種類由 `parent` 決定；只有 Clause 能帶 `constrains`，沒寫時沿用 Contract 的範圍；只有 Rule 有 `uiNotNeeded`。
- **M（合併）**：只有 Feature 和 Rule。Rule 可以帶 `constrains`（Feature 或 Rule），意思是「除了所屬的 Feature，這條 Rule 也約束這些地方」。D260 的兩種 Contract 用法都寫成 Feature：OpenAPI 表達不了的外部契約是「介面 Feature」（例如「MCP 介面」「commit trailer 格式」），同時適用於多個 Feature 的義務是放在共用政策 Feature 或所屬 Feature 的 Rule，用 `constrains` 連到其他 Feature。沒有預設範圍。

### 7.2 證據

uiux 的 dogfood 規格（spec-tool 格式，就是 S 模型的實際使用；54 個 Feature、882 條 Rule、11 個 Contract、430 條 Clause、253 個 Scenario）：

- 430 條 Clause 裡 386 條（90%）自己寫 `constrains`，Contract 的預設範圍很少用；Contract 實際上是分組的容器。
- 199 條（46%）只約束一個 Feature。其中 39 條在兩個共用政策的 Contract（Access control、Mutation and revision semantics），照 D260 第 (b) 種用法應該寫成 Rule；其餘 160 條在外部介面或格式的 Contract，照第 (a) 種說得通。
- first-parent 上 182 個改到 `.spec` 的 commit，新增 1,031 條 Rule、477 條 Clause，**互轉 0 次**（保留 ID 的互轉、換 ID 重建都沒有），搬移 0 次。
- Scenario 的 `demonstrates` 有 334 個指向 Rule、190 個指向 Clause：兩種都需要驗證依據。

手寫的對照（同一批條目用兩個模型各寫一次：訂單付款 spike 的 7 條 Rule，加上 specdesk 自己 RFC 裡 13 條跨 Feature 或外部介面的義務）：

- 訂單付款在兩個模型裡逐字相同：沒有跨 Feature 的義務時，合併不增加成本。
- **S 表達不了 2 條的範圍**：專案狀態的權限表（D236、D294）、Agent token 的限制（D85、D123）是某個 Feature 自己的規則，同時約束別的 Feature。寫成 Rule 時約束不到別人，「核准和 merge」的交接展開少了這兩條；寫成 Clause 又要離開所屬的 Feature。
- **範圍擴大時 S 要互轉**：引用驗證（D110 → D250）、衝突時的 revision（D230 → D251）一開始只屬於一個 Feature，之後才跨 Feature。S 要把 Rule 互轉成 Clause（算修改，Scenario 收到影響）；M 只加 `constrains`。照時間軸重放：S 29 個寫入操作、互轉 2 次；M 26 個、互轉 0 次。
- **S 的繼承範圍有盲點**：Clause 靠 Contract 的預設範圍時，擴大範圍改的是 Contract，Clause 的檔案沒變，示範 Clause 的 Scenario 在節點粒度的 Impact（D247、D321）下收不到影響。
- **分類爭議**：S 有 4／13 條的種類（Rule 或 Clause）照 D260 兩種讀法都說得通；M 沒有種類的選擇，但「放在哪個 Feature」的爭議同樣是 4 條。差別是 M 選錯時改 `parent`（同種類的搬移，§1.10 不算修改），S 選錯要互轉（算修改）。
- 欄位：S 的 `uiNotNeeded` 只在 Rule、`constrains` 只在 Clause，實作已經因此出現「帶 `uiNotNeeded` 的 Rule 能不能轉成 Clause」這種 RFC 沒寫的問題（audit B6）；M 沒有只屬於一種節點的欄位。覆蓋的單位、Gherkin 匯出的內容兩者相同。

### 7.3 各面向的比較

| 面向 | S | M |
| --- | --- | --- |
| 節點和容器 | Feature、Contract、Rule、Clause | Feature、Rule |
| 欄位 | 不對稱（`uiNotNeeded`、`constrains`） | 對稱，`constrains` 選填 |
| `constrains` | Contract → Feature；Clause → Feature、Rule，覆寫時完整取代 | Rule → Feature、Rule，加在所屬 Feature 之外 |
| `demonstrates` | → Rule、Clause、Feature、Contract | → Rule、Feature |
| 互轉 | `move` 換容器的種類，算修改；種類不再允許的關係變成診斷（11 §2〔推得〕） | 不存在 |
| 覆蓋（D264） | 每條 Rule、Clause | 每條 Rule |
| UI 需求覆蓋（D84） | 只看 Rule（Clause 隱含不需要 UI） | 每條 Rule；介面 Feature 的 Rule 要標 `uiNotNeeded`，或照 D334 的分配方向（第 2 階段前設計）分配到沒有 Design System 的 Partition。第 1 階段不計算 UI 需求覆蓋 |
| 交接展開（18 §2） | Feature → Rule、約束它的 Contract 和 Clause | Feature → Rule、`constrains` 指向它或它的 Rule 的 Rule |
| Gherkin 匯出 | Feature 或 Contract | Feature |
| Workbench 大綱 | 兩棵樹 | 一棵樹；介面和政策 Feature 和領域 Feature 並列，靠 title 區分 |
| MCP | 兩種 kind、互轉的 `constrains` 處理 | 一種 kind、`move` 只換 `parent` |
| 撰寫成本 | 每條義務要選種類和容器；D260 曾經有三處互相衝突的說法 | 只選容器，選錯的修正便宜 |
| spec-tool 對照（D335） | 對照表的 K、Y 系列保留 | Contract、Clause 和互轉的案例改成「改寫」或「不搬」 |

### 7.4 建議

建議 **M（合併）**（Q1）。S 的兩種節點在使用上差別很小，差別集中在「能不能帶 `constrains`」和「放在哪種容器」，而這兩點正是 S 表達不了的範圍、互轉和繼承範圍的盲點的來源。S 留下的價值是「這是外部契約」的型別標示和預設範圍；D260 拿掉「獨立治理」之後沒有任何機制依賴這個型別，預設範圍在 uiux 只有 10% 的 Clause 在用。

- 限制：uiux 從來沒有互轉，所以「S 要互轉」的成本只在手寫的時間軸看得到，是推論；分類爭議只有一個作者判斷。
- 會推翻建議的證據：dogfood 時常常需要一組義務共用預設範圍；審查、交接或權限需要依「外部契約」這個型別做不同的處理；D334 的分配無法表達「介面的 Rule 不需要 UI」。

## 8. Workspace schema 和遷移（D332、D62）

- **`schemaVersion` 維持 1**：D112 規定第一次公開發佈之前 schemaVersion 維持 1，格式改變時由 Agent 或一次性的腳本調整 specdesk 自己的規格，不提供升級程式（D162）。D332「格式改變就是 schemaVersion 改變」在發佈之後照 D62 執行（推得：D112、D162、D332）。
- **schema 政策**：`src/persistence/schema-policy.ts` 的政策加上一張「schemaVersion → 格式」的表（D332）。F 之後 schemaVersion 1 對應的是 specdesk 自己的 Lifecycle 格式（不是 bedrock 的格式，D323），W-03 加上 `bedrock/expression`、`bedrock/decision` 的格式版本。發佈前這張表的 1 可以改內容；第一次公開發佈時凍結，之後每改一次就加一個版本和升級程式（D62）。
- **既有的 Workspace**：沒有任何部署有真實資料。owner 本機試用的專案如果有舊格式的檔案，新程式把它們當成讀不懂的檔案（validate 的 error，擋 merge）；不轉換，重新建立專案即可。
- **fixture 和測試資料**：
  - `tests/fixtures/lifecycles/` 的四份用匯入器（§4.12）轉成新格式，ID 用固定 seed 的產生器，讓 fixture 的 diff 穩定；`$comment` 補上轉換的來源。匯入器是正式的程式（測試用），不是一次性的腳本。
  - `tests/fixtures/decision-tables/` 的兩張表只改 Lifecycle 條件的引用（member 路徑和元素 ID）；格式改成 bedrock 的決策表在 W-03e。
  - 各測試檔裡的內嵌資料照新格式改寫，見 §9。
  - `docs/research/` 的試作資料和 spike 是凍結的研究證據，不轉換。

## 9. 對既有程式的影響

重寫成本只是資訊（原則），列出來給拆分和估計用。

| 模組 | 處理 | PR |
| --- | --- | --- |
| `src/platform/semantic/schema.ts`（450 行） | 重寫：Rule 檔、名詞、片段陣列、Scenario 三段；拿掉 `EMBEDDED_FIELDS`、`embeddedNodes`、`definition`、內嵌的檢查 | F-01、F-02、F-03、F-06 |
| `nodes.ts`（305） | 重寫：不再配發內嵌 ID、不再有省略和刪除標記的規則 | F-01 |
| `collections.ts`（219） | 重寫：`rules`、`nouns` 集合；拿掉內嵌 ID 的碰撞檢查 | F-01、F-02 |
| `batch.ts`（1,138） | 大幅改寫：`place`、`move`、不再有 `owner`；拿掉 Lifecycle 改名 | F-01、F-04b |
| `reads.ts`（500） | 改：大綱依 `parent`、顯示字串 | F-01、F-03 |
| `index-contributors.ts`（240） | 重寫：Rule 是資源、內嵌元素是節點、引用存 ID | F-01、F-03、F-04b |
| `text-refs.ts`（226） | 換成片段陣列和輸入邊界的字串解析；跳脫和近似標記的程式刪除 | F-03 |
| `anchors.ts`（433） | 改：目標存 ID 和 member 路徑；拿掉名稱寫法的檢查和 D274 | F-04b |
| `lifecycle.ts`（491） | 重寫：元素格式、寫入檢查、key 檢視、digest；新增 `lifecycle-compile.ts`、匯入器 | F-04a、F-04b |
| `lifecycle-check.ts`（290） | 改：先編譯、診斷對回元素 | F-04b |
| `lifecycle-lint.ts`（515） | 縮小：§6 的分析改用 bedrock，留下用語、過渡步驟 | F-04b、F-05 |
| `lifecycle-rename.ts`（330） | 刪除 | F-04b |
| `event-path.ts`（263）、`derived-paths.ts`（279）、`derived-scenarios.ts`（141） | 改：ID、`@spec:path:` 摘要；重放改用 bedrock | F-04b、F-05 |
| `gherkin.ts`（468） | 改：Scenario 三段、片段、（M）只有 Feature 範圍 | F-01、F-06 |
| `decision-table.ts`、`decision-table-check.ts` | 只改 Lifecycle 條件和 guard 的引用；之後由 W-03e 取代 | F-04b |
| `coverage.ts`（484） | 改：拿掉定義類 Rule 的排除；Rule 是資源；錨點用 ID | F-01、F-02、F-04b |
| `src/platform/derived-index/`（`index.ts`、`merge-check.ts`、`validate.ts`） | 改：沒有內嵌節點；merge 前「內嵌 ID 仍然存在」併進資源檔不見的檢查；名稱索引 | F-01、F-02 |
| `src/product/workspace-impact.ts`、`src/platform/impact/semantic-diff.ts` | 改：拿掉 `embeddedFields`；`rank`、同種類 `parent` 不算修改；Lifecycle 的 pin 用行為投影的 digest | F-01、F-04b |
| `src/platform/change-sets/store.ts`、`trailers.ts`、`src/platform/database/`（新 migration 刪表）、`src/server/projects/change-sets.ts`、`semantic.ts` | 拿掉改名紀錄 | F-04b |
| `src/server/semantic-http.ts`、`src/mcp/tools.ts` | 批次寫入的 schema 和說明照新格式改寫；拿掉 `rename_contract_names` | 各 PR |
| `packages/bedrock/src/lifecycle/` | 新增 §6 的 API 和測試 | F-05 |

- **測試**：`semantic-nodes`、`semantic-batch`、`semantic-text-refs`（重寫）、`lifecycle-rename`（刪除）、`lifecycles`、`lifecycle-lint`、`anchors`、`decision-tables`、`event-paths`、`derived-paths`、`test-plan`、`derived-index`、`impact`、`coverage`、`semantic-gherkin`（含 HTTP）、`platform-projects-semantic`、`platform-projects-change-sets-write-recovery`（改名紀錄的重建）、`mcp-tools`。現在約 8,500 行的語意相關測試，粗估一半要改寫。
- **審查文件提到的殘留**：
  - `src/server/authoring-http.ts` 的 `locked`（423）和 `impact_acknowledgement_required`（409）兩個分支和註解：D174 已經不沿用，`src/` 沒有地方產生它們。建議在 F-01 裡用一個獨立的 commit 刪掉（F-01 本來就要改寫批次寫入的錯誤對應；單獨開 PR 要多一輪 review）。
  - 15 §8 第 1 點的「跨程序鎖」：RFC 文字，在 F-00 確認後寫入〔共識〕的那個文件 PR 一起改成「應用層鎖」（D134）。
  - `src/server/semantic-http.ts` 的工具說明裡還有 `definition?` 和 `{{ref}}` 的寫法：跟著 F-02、F-03 改。

## 10. 實作拆分

照 owner 的單線規則，一次一個 PR，依下表的順序。驗收條件從 RFC 和決定推導（括號裡是依據）；標「Qn」的照 owner 對那一題的回答。規模是含測試的粗估，參考現有程式的大小，沒有實際量測，誤差可能到一倍。

| PR | 內容 | 驗收 | 相依 | 規模 |
| --- | --- | --- | --- | --- |
| F-00r | **確認紀錄**（文件）：owner 確認的部分記進 decisions.md，11、18、20、21、24、26、27 章改成〔共識〕，15 §8 的鎖；plan 補上 F 的驗收條件 | `node docs/rfc/tools/check.mjs` 沒有錯誤；本文 §11、§12 的每一項都有對應的決定或 RFC 段落 | F-00 確認 | M（文件） |
| F-01 | **每條 Rule 一個檔案**（Q1 選 (a) 時同時合併成一種節點）：`semantic/rules` 集合、`parent`、`rank`、`place`、`move`；容器只放自己的欄位；實際上已刪除；Rule 的 `derivedFrom`；Impact、merge 前檢查改成資源粒度；拿掉內嵌節點的程式；`authoring-http.ts` 的殘留 | (1) 每條 Rule 一個檔案，檔名是 ID，帶 `parent`、`rank`；Feature 檔案沒有 Rule（D321）。(2) 兩個變更集改同一個 Feature 的不同 Rule、或各新增一條，同步不衝突；改同一條衝突（D176、D321）。(3) 同一個位置的並行插入同步後兩條都在、順序依 `rank` 再依 ID、兩邊相同（推得：D321）。(4) 只改 `rank`、同種類的搬移，Impact 不列引用方、D152 不重開，變更集仍要核准（D254、D321、D149、§1.10）。(5) 刪除照 D58；Feature 軟刪除時它的 Rule 算已刪除，引用只警告；在已刪除的 Feature 底下建立、復原 Rule 被拒絕（推得：D58、D321）（2026-12-08 註：以 RFC 和 plan 為準，改成照 D110：寫入成功、Rule 實際上算已刪除、merge 只警告）。(6) merge 結果裡 Rule 檔不見擋 merge（21 §4、D321）；程式裡沒有 `semantic.embedded_node_omitted`、`semantic.ambiguous_node` 這些內嵌節點的診斷，批次寫入沒有 `owner` 參數。(7) 同一批建立 Feature 和它的 Rule；搬移 ID 不變；呼叫端不寫 `rank`（24 §1、D250）。(8) Rule 可以帶 `derivedFrom`，只改它不算修改（21 §3、D271）。(9) 節點 digest 不含 `notes`、`derivedFrom`、`rank`、同種類的 `parent`（D281、§1.1）。(10) Q1 (a)：沒有 Contract 和 Clause；`constrains` 在 Rule 上、不能指向自己的 `parent`；`demonstrates` 指向 Rule、Feature；Gherkin 以 Feature 為範圍。(11) SQLite、PostgreSQL 兩邊 `pnpm check` 通過 | F-00r | L（Q1 (a) 時 L–XL）：約 2,500–3,500 行 |
| F-02 | **名詞和名稱空間**：`semantic/nouns`、`key`、`title`、`definition`（先只接受文字片段）；名稱索引；拿掉 Rule 的 `definition` 和覆蓋的排除 | (1) 名詞一個檔案，分類 `semantic`（D321、D243）。(2) `key` 是 camelCase，不分大小寫唯一；新加的重複寫入時拒絕；兩個變更集各加同名，validate 報 error 擋 merge（D324，比照 D255）。(3) 已刪除的名詞不佔名稱，復原時撞名拒絕（推得：D324）。(4) 名詞不在測試依據覆蓋和 UI 需求覆蓋裡；Rule 沒有 `definition` 欄位（D321）。(5) 批次寫入、讀取、大綱、搜尋支援名詞（24 §1）。(6) 名詞的 `type` 寫了拒絕（留給 W-03d） | F-01 | M：約 1,200–2,000 行 |
| F-03 | **片段陣列**：Rule 的 statement、名詞的 definition；引用 Rule、Clause、名詞；MCP 的字串解析；顯示字串；大綱和搜尋 | (1) 儲存的是片段陣列，寫入時正規化，沒有任何標記（D324）。(2) 引用目標是 Rule、Clause、名詞；種類不對、不存在擋 merge，已刪除只警告（21 §4、D110）。(3) MCP 接受片段陣列和含 `{{ref:}}` 的字串（ID、`tmp:` 代號、名詞 key），沒有跳脫和近似標記的拒絕（D324）。(4) 讀取回傳片段和顯示字串，顯示照 D258；大綱、搜尋回傳顯示字串，搜尋比對引用目標的顯示文字（D324 修訂 D272）。(5) 像 UUID 的文字帶提示、不擋寫入（D324）。(6) 被引用的 Rule、名詞改了，引用方在 Impact（D147） | F-02 | M：約 800–1,500 行 |
| F-04a | **Lifecycle 元素格式、編譯器、匯入器**（specdesk 內部模組，還不切換儲存） | (1) 元素格式的 schema 和 §4.7 的同資源檢查。(2) key 名稱模式把四份 fixture 編譯回原本的 Config，canonical JSON 逐字相同（D323、D310）。(3) 匯入器和編譯器的來回轉換性質測試。(4) Q2 (a)：ID 名稱模式和 key 名稱模式的可達狀態數、案例數、assertion 結果、`define()` 診斷相同；任意改 `key` 不改變 ID 名稱模式的任何輸出。(5) digest 照 §4.9：只改 key 和說明不變，改旗標、結構、ID 會變（D323） | F-03（只是順序；程式上不相依） | L：約 1,500–2,500 行 |
| F-04b | **切換 Lifecycle 的儲存和引用**；拿掉改名機制 | (1) Lifecycle 存元素格式；`necessary` 必填；說明和旗標只在根的公開事件（D323）。(2) 錨點、決策表的 Lifecycle 條件、guard、`eventPath`、`fold` 存 ID；MCP 輸入接受 key，輸出帶 `{ id, key }`（D323）。(3) 改 key 只寫一個檔案；衍生路徑和 `@spec:path:` 不變（D323、Q2、Q3）。(4) `lifecycle-rename.ts`、`rename_contract_names`、改名紀錄表（新 migration 刪表）、`Specdesk-Lifecycle-Rename`、schema.json 的釘住測試都刪除（D323 取代 D286、D287、D299）。(5) 結束條件 3 的 fixture 轉成新格式後：`define()` 有效、錨點都解析得到、每個條件事件都有 condition Rule；兩個變體的 assertion FAIL 和 dead end；lint 標出的項目和試作紀錄一致（對回 key 比較）；空的狀態機被標出來；兩張決策表的缺口；52／40／160 個案例（plan 結束條件 3，改名那一點照 D323）。(6) D274 的拒絕拿掉 | F-04a | XL：約 3,000–4,500 行，另外刪掉約 1,500 行 |
| F-05 | **bedrock 的能力歸屬**：§6 的 API；specdesk 改用它們；刪掉 specdesk 的可達圖列舉 | (1) §6 表格裡歸 bedrock 的六項在 `bedrock/lifecycle`，共用 bedrock 的預算（D325）。(2) 每個模組 coverage ≥ 90%、lifecycle 的 mutation ≥ 90（D325）。(3) specdesk 的 lint 和檢視輸出（對回元素後）和改之前相同。(4) bedrock 既有的分析結果不變（D310），既有測試不改內容照樣通過 | F-04b | L：約 1,000–1,800 行，加兩次完整的 mutation |
| F-06 | **Scenario 內部模型的基礎**：三段、步驟片段（文字、名詞引用）、匯出 | (1) Scenario 存 `given`、`when`、`then`，`when`、`then` 至少一步；沒有關鍵字欄位和順序檢查（D331）。(2) 步驟片段是文字和名詞引用；`value` 片段寫了拒絕（留給 W-03f）。(3) 匯出每段第一步用該段的關鍵字、其餘用 And，能被 `@cucumber/gherkin` 解析，tag 照 D250，語言照 D66。(4) 步驟和 title 匯出後一行（11 §2）。(5) 名詞改了，引用它的 Scenario 在 Impact（D147） | F-03 | M：約 1,000–1,800 行 |

- **總量**：7 個程式 PR 加一個文件 PR，含測試約 11,000–18,000 行。照過去一個 L 的 PR 要兩到七輪 review 的節奏，單線大約 3–5 週。最大的不確定處是 F-04b 的範圍（碰到的檔案最多）和 F-05 的 mutation 分數。
- **順序的理由**：F-01 是所有格式的基礎，也是 Q1 的落點；F-02、F-03 依序（片段要能引用名詞）；F-04 最大、最有風險，拆成兩個 PR，先做不切換儲存的編譯器，讓等價性在獨立的 PR 裡驗證；F-05 要用 F-04 的編譯名稱；F-06 只依賴片段，可以排在 F-04 之前，放在最後是因為 W-03f 才用到它。owner 想先處理風險時，F-04a 可以提前到 F-01 之後（它和 F-02、F-03 沒有程式上的相依）。
- **W-03a 的時機**：照 D320 排在 F 之後。它和 F 沒有程式上的相依，但單線規則下提早做也不會平行，只是換順序，所以照現在的計畫。

**W-03 在 F 之後的拆分要調整的地方**：

| PR | 調整 |
| --- | --- |
| W-03b | 不變；expression 的定義改成以 ID 為 key、`key` 放在裡面時，bedrock 端只需要接受 camelCase 的名稱（ID 衍生的名稱符合） |
| W-03d | 變小：名詞資源和名稱索引在 F-02 做完；原子改名不需要（D324）；剩下公式、Predicate、決策表加進名稱空間、名詞的 `type`、跨資源組合的 validate、遞移的 Impact、`list_names`。從 XL 降成 L |
| W-03e | 決策表條件引用 Lifecycle 已經是元素 ID（F-04b）；P1-23 改名的對應不再需要 |
| W-03f | 依賴 F-06：步驟的值佔位是 `value` 片段（§5.1）；例子列的 Lifecycle 位置照 §3.5 |
| W-03g | 豁免的多重綁定（D329）用節點 digest（§1.1）；Lifecycle 的那一筆用行為投影的 digest |
| W-03h | 交接要另外比對展開的節點清單，才看得出 Rule 搬進搬出（§1.10）；Q1 (a) 時展開規則第 1 步改成「約束它的 Rule」 |
| 其他 | W-03 草案裡的詞彙表、裸名稱、`{{ref:<條目 ID>}}`、`name` 欄位，照本文改成名詞檔案、ID 引用、片段、`key` |

## 11. 給 owner 的問題

每一題的第一個選項是建議。owner 在 2026-12-08 三題都選了建議的選項（Q1 → D336、Q2 → D337、Q3 → D338），digest 的範圍另外記成 D339。

### Q1 Rule 和 Clause 要不要合併成一種節點（D322、F-B6）

- (a) **合併**：只留 Feature 和 Rule；Rule 可以帶 `constrains`（Feature 或 Rule），加在所屬 Feature 之外；Contract 和 Clause 拿掉，D260 的兩種用法寫成介面 Feature 和共用政策的 Rule；`uiNotNeeded` 對所有 Rule 開放，多 Partition 的寫法照 D334。
- (b) 不合併，照 D321 現狀（S）。
- (c) 只合併節點種類：Contract 留著當容器，裡面的也叫 Rule，沿用 Contract 的預設範圍；Feature 裡的 Rule 也可以帶 `constrains`。
- 取捨：(a) 少兩個概念，沒有互轉，欄位對稱，範圍寫在每條 Rule 上，Impact 看得到範圍的改變；失去「外部契約」的型別標示和預設範圍。(b) 保留型別和預設範圍，但 Rule 表達不了跨 Feature 的範圍，範圍擴大要互轉（算修改），繼承範圍的改變不進 Impact。(c) 解決了「Rule 不能帶 `constrains`」，但還有兩種容器、預設範圍的盲點，種類仍由 `parent` 決定，等於 (a) 加上一個沒有機制依賴的容器。
- 建議 (a)，理由和證據見 §7。
- 會推翻建議的證據：dogfood 時常常需要一組義務共用預設範圍；審查、交接或權限需要依「外部契約」做不同的處理；D334 的分配表達不了「介面的 Rule 不需要 UI」。
- 選 (a) 要修訂的決定見 §12。

### Q2 Lifecycle 編譯時用什麼名稱，「分析結果和原樣存放時相同」怎麼解讀（D323）

- (a) **用 ID 衍生的名稱**：分析只看 digest 涵蓋的內容，改名完全不影響分析。和現在（以 key 為名稱）的結果相比，可達狀態、可用事件表、案例數、assertion 結果、`define()` 診斷、lint 標出的項目都相同（2026-12-08 註：實驗量了可達狀態數、案例數、assertion 結果和 `define()` 的 warning；可用事件表和 lint 沒有量，它們以集合比較、預期相同，要在 F-04a 驗證）；同樣長度的見證路徑可能選另一條（slice A 的三份模型各有 52 條、49 條、51 條裡的 10 條）。D323 的「相同」改寫成上面這個意思，plan 結束條件 3 的比對照 §4.12。
- (b) 用 key 為名稱：結果和現在逐條相同，但只改 key 就可能換掉衍生路徑（實驗裡改一個事件名稱換掉 52 條裡的 10 條），而 digest 不含 key，交接不會過期，`@spec:path:` 和衍生 Scenario 卻變了。要堵住就得把 key 放進 digest，等於修訂 D323 的「digest 不含 key」，只改 key 也會讓交接過期、豁免失效。
- 建議 (a)。D323 的目標是「改名只改 key、引用方不動」，(b) 讓改名仍然改變分析的輸出；(a) 的差別只在同長見證路徑的選擇，判定和數量都不變。
- 會推翻建議的證據：產品測試或交接需要和舊格式的衍生路徑逐條對應（目前沒有任何外部使用者）；或之後發現 ID 名稱讓 bedrock 的某個分析變慢（ID 衍生的名稱是 33 字元，比多數 key 長；這次的實驗沒有量測時間）。

### Q3 衍生 Scenario 的 `@spec:path:` 用什麼（11 §7.5）

- (a) **事件 ID 序列的摘要**（16 個字元的 base32），改名不變。
- (b) 事件 `key` 序列，例如 `@spec:path:submit.paymentAccepted`，好讀，改名就變。
- 取捨：tag 是產品測試用來追溯的永久識別。(a) 和 `@spec:id:`、例子列的 tag（D321）一樣是不透明的 ID，改名不會讓產品測試的追溯斷掉；看不出路徑，要靠步驟文字和標題。(b) 從 tag 就看得懂路徑，但違反 D323「改名不動引用方」的目的：產品測試的 tag 就是一種引用。
- 建議 (a)。Q2 選 (b) 時這一題沒有意義（路徑本身會隨改名變），只能選 (b)。
- 會推翻建議的證據：產品端的工具需要從 tag 解出事件序列（目前沒有）。

## 12. 需要修訂的既有決定

確認後要記進 decisions.md 的修訂。「推得」的列是從既有決定推出來、但仍要寫成新決定或改 RFC 文字的項目。

| 決定 | 現在的內容 | 修訂 | 依據 |
| --- | --- | --- | --- |
| D165（11 §2 的六種節點）、D95（21 §3 的 `constrains`、`demonstrates`）、D141、D260（Contract 的使用時機）、D139（`governedBy` 在 Rule、Clause）、D321（種類由 parent 決定）、18 §2 展開規則第 1 步 | 兩種容器、兩種節點 | 只有 Feature 和 Rule；`constrains` 是 Rule 的選填欄位；D260 的兩種用法寫成介面 Feature 和共用政策的 Rule | Q1 (a) |
| D84 | 「不需要 UI」是 Rule 上的欄位 | 欄位不變，Rule 包括原本的 Clause；介面 Feature 的 Rule 在 D334 設計之前要標 `uiNotNeeded` | Q1 (a)、D334 |
| D323 | 分析結果和原樣存放時相同 | 編譯時用 ID 衍生的名稱；「相同」指判定、數量、可達狀態、覆蓋的義務，同長的見證路徑可能不同 | Q2 (a) |
| D250（11 §7.5 的 `@spec:path:<事件序列>`） | 事件名稱的序列 | 事件 ID 序列的摘要 | Q3 (a) |
| D272 | 大綱和搜尋回傳原始的 statement | 回傳顯示字串，搜尋比對引用目標的顯示文字 | 推得：D324（D324 已列出修訂 D272，這裡是具體寫法） |
| 11 §2 的寫入錯誤「步驟順序不是 `Given* → When+ → Then+`」、D66 | 寫入時檢查、關鍵字欄位 | 步驟分三段，結構上就是合法的順序 | 推得：D331 |
| 11 §7.3「Rule、Clause 是內嵌節點，不帶 `derivedFrom`」〔推得：D250〕 | 不帶 | 帶 | 推得：D321、21 §3 |
| 21 §5 的搬移 | 內嵌時「搬到另一個 Feature 不算修改」 | 同種類換 `parent` 不算修改；互轉算修改 | 推得：D147、D247、D321 |
| 20 §2 | 名詞的資料夾待定 | `semantic/nouns/` | 推得：D321 |
| 11 §2 名詞的欄位 | 名稱、文字定義、選填的型別 | `key`、`title`、`definition`（片段陣列）、選填的 `type` | 提案（§2.1）；`title` 和片段可以由 owner 拿掉 |
| 11 §7.2 名稱的三種範圍 | member、同一個 member 的狀態、公開事件 | 擴充到所有元素（機器在整份 Lifecycle 內唯一，其餘在自己的機器內） | 推得：D250、D323 |
| D234 連帶的「編譯器在 bedrock」（audit A2 的傾向） | 未定 | 編譯器在 specdesk，bedrock/lifecycle 不改 | 推得：D325 |
| 11 §7.4 的整合層檢查歸屬 | 未定 | §6 的清單 | 推得：D325 |
| D112 | schemaVersion 維持 1 | 照舊；schema 政策加上「schemaVersion → 格式」的表 | 推得：D112、D332 |

D286、D287、D299、D274 已經由 D323 標成不再需要，這裡只是實作上刪掉（§4.11）。

## 13. 風險和不確定處

- **Q1 的證據強度**：uiux 的資料量大，但它是 S 模型下寫出來的，不能直接說明 M 會怎樣；手寫的對照只有一個作者、13 條條目。互轉的成本在 uiux 裡沒出現。
- **編譯名稱的成本沒量**：ID 衍生的名稱比 key 長（33 字元），bedrock 的快照和診斷都帶名稱，記憶體和時間的影響沒有量。F-04a 要附 slice A 和試作最大模型的時間比較。
- **digest 的範圍**：§4.9 照 D323 的字面把旗標和 `fold` 算進 digest。如果 owner 原本的意思是「只算 merifold 的行為」，改發動者會讓交接過期這件事會出乎意料；這一點沒有列成問題，因為字面清楚，但要在確認時看一下。
- **搬移不算修改**：同種類的搬移不通知任何人，但搬進一個被別的 Rule `constrains` 的 Feature 時，那些 Rule 的作者不會知道約束的對象多了一條。這和內嵌時的規則相同，沒有變得更差；dogfood 時如果出現這種漏掉的情況，再加「Feature 的成員改變算修改」。
- **`parent` 在寫入時檢查**是 D110「牽涉其他資源只產生診斷」的例外，理由寫在 §1.5；如果 owner 要求一律照 D110，模型 M 可以改成 validate 的 error（M 的欄位不依賴容器的種類），模型 S 不行。
- **名詞不分組**：如果名詞數量很快變多，Workbench 依使用處分組可能不夠，需要提早加分組欄位（相容的擴充）。
- **F-04b 的範圍**：碰到語意模組大半的檔案，又刪掉 P1-23；如果 review 的輪數多，可以再拆成「Lifecycle 本身」和「引用方（錨點、決策表、eventPath）」兩個 PR，但兩者之間會有一段 fixture 不通過的中間狀態，要用功能旗標或在同一個 PR 收尾。
- **W-03 的一致性**：§3.5 定下引用的寫法，W-03 的設計要照這張表改草案；W-03 設計時發現這張表不夠用（例如例子列要引用 Lifecycle 的別種元素），要回來修訂本文。
- **沒有驗證的假設**：fractional indexing 的鍵長度在實際使用中的成長、名稱不分大小寫比對的實際衝突率、`text_looks_like_ref` 提示的誤報率，都要在實作和 dogfood 時觀察。

## 附錄 A：RFC 裡〔待討論〕的歸屬

`node docs/rfc/tools/check.mjs` 在 2026-12-08（`621aa0d9`）列出 36 筆〔待討論〕（26 §8.1 有一行算兩筆）。逐條判斷如下；確認紀錄（F-00r）已經照這張表處理：歸屬 F-00 的劃掉並附上結論，留給 W-03、第 4 階段或 backlog 的維持〔待討論〕並在 RFC 裡註明歸屬。

| 位置 | 內容 | 歸屬 | 本文的回答 |
| --- | --- | --- | --- |
| 20 §2（第 49 行） | 名詞的資料夾和檔案欄位 | F-00 | §2.1 |
| 21 §2（第 37 行） | 決策表引用名詞、公式是否存 ID；statement 能不能指向名詞 | F-00＋W-03 | §3.5（存 ID）、§3.2（可以指向名詞） |
| 21 §2（第 38 行） | 完整的來源 → 目標表 | W-03（F-00 給出 F 的部分） | §3.6 |
| 21 §2（第 44 行） | 片段的形狀、目標種類、MCP 字串、大綱和搜尋 | F-00 | §3.2–§3.4 |
| 21 §5（第 108 行） | 搬移算不算修改 | F-00 | §1.10 |
| 21 §5（第 114 行） | 依賴圖、例子列的單位 | W-03 | — |
| 24 §1（第 58 行） | 結構化內文的工具名稱和參數 | W-03（F-00 定下輸入輸出的原則） | §3.3、§3.5、§4.6 |
| 26 §7（第 125 行） | Expression、Predicate、Operation Contract 的研究 | W-03 和 backlog §11 | — |
| 26 §7.2（第 149 行） | Operation Contract 放在哪一層 | backlog §11（W-03 的非目標） | — |
| 26 §8.1（第 200 行，兩筆） | 欄位層級的語法由 F-00 和 W-03 提出 | F-00＋W-03 | §1–§5（F 的部分） |
| 26 §8.2（第 222 行） | 還沒決定的部分（verdifold 是否改用、merifold 是否依賴 expression） | W-03 | — |
| 27 §4（第 86 行） | 多重綁定的欄位形狀 | W-03（F-00 定下 digest） | §1.1、§4.9 |
| 11 §2（第 26 行） | Rule 檔的欄位、`rank`、同值的排序 | F-00 | §1.5 |
| 11 §2（第 29 行） | 名詞的欄位、型別、分組 | F-00＋W-03（型別） | §2.1、§2.2 |
| 11 §2（第 38 行） | 公式、Predicate 的形狀、已刪除的定義佔不佔名稱 | W-03（F-00 定下名詞的部分和 ID 引用） | §2.3、§3.5 |
| 11 §2（第 48 行） | 決策表寫入時拒絕的清單 | W-03 | — |
| 11 §2（第 87 行） | Scenario 內部模型、步驟參數、順序檢查 | F-00＋W-03 | §5 |
| 11 §2（第 103 行） | 例子表和列的欄位 | W-03（F-00 定下 P3 和引用） | §3.1、§3.5 |
| 11 §6（第 162 行） | 「落在錨定處」的判斷 | W-03 | — |
| 11 §6（第 166 行） | 邊界的定義 | W-03 | — |
| 11 §7.2（第 191 行） | 元素的欄位、引用路徑、`key` 範圍、編譯器位置 | F-00 | §4.1–§4.4、§4.8 |
| 11 §7.3（第 220 行） | 錨點的欄位形狀 | F-00 | §4.5 |
| 11 §7.3（第 236 行） | Rule 要不要帶 `derivedFrom` | F-00 | §1.1 |
| 11 §7.3（第 240 行） | 錨點引用 Predicate 的欄位 | W-03（F-00 定下存 ID） | §3.5 |
| 11 §7.4（第 263 行） | 哪些檢查搬進 bedrock | F-00 | §6 |
| 11 §7.4（第 293 行） | W-03 的診斷碼 | W-03 | — |
| 11 §7.4（第 308 行） | 多重綁定的欄位形狀 | W-03 | — |
| 11 §7.5（第 323 行） | `@spec:path:` 用 key 還是 ID | F-00＋W-03 | §4.10、Q3 |
| 11 §8（第 362 行） | 決策表的格式 | W-03（F-00 定下引用存 ID） | §3.5 |
| 11 §8（第 385 行） | 方塊代數的預算 | W-03 | — |
| 11 §8（第 387 行） | 決策表寫入時拒絕的清單 | W-03 | — |
| 11 §8（第 397 行） | guard 在新格式的寫法 | W-03（F-00 定下事件存 ID） | §3.5 |
| 16 §1（第 11 行） | 引用名詞的寫法（OpenAPI） | 第 4 階段（F-00 定下存名詞 ID 的原則） | §3.5 |
| 18 §2.1（第 74 行） | 結構化內文的交接內容 | W-03 | — |
| 19 §4（第 43 行） | 範例資料以名詞當型別的欄位 | W-03（F-00 定下 `noun` 存 ID） | §3.5 |
