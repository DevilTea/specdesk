# 建模擴充的整體設計（草案）

[← 索引](../README.md)

- 狀態：〔草案〕，全部是提案。owner 確認、記進 [decisions.md](../decisions.md) 之後才算數，再寫進各章並標成〔共識〕或〔推得〕。
- 起點：2026-12-18 owner 在對話中選了十題的方向（§0.1），並交代兩條原則（§0.2）。這份文件把十題接成一個設計，講清楚每一項和既有模型怎麼搭配，列出還要 owner 決定的事（§10）和實作順序（§11）。
- 依據：
  - 盤點：main `080ba930` 的 RFC 11、14、15、18、19、21，`docs/plan/phase-2.md` 的 P2-15、P2-16。
  - 程式：`src/platform/semantic/`、`packages/bedrock/src/expression`。
  - 缺口：轉移紀錄 §4.2（[spec-migration-record](../../plan/spec-migration-record.md)）和試寫紀錄 §3（[trywrite-record](../../plan/trywrite-record.md)）。
- 讀法：
  - 「推得」是從已定的決定或 owner 的選擇直接推出的。
  - 「Qn」是 §10 給 owner 的問題，正文照建議的選項寫。
  - 「實作細節」是內部、可逆的選擇，實作時定。

## 0. 摘要

### 0.1 owner 選的方向（2026-12-18）

| # | 題目 | owner 的選擇 |
| --- | --- | --- |
| 1 | 操作的錨點 | 擴成一般的操作，包含結果種類 |
| 2 | 時程 | 設計確認後直接實作，排在 #263–#269 之後；修訂 P2-15、P2-16「只做設計」 |
| 3 | 時間型別 | 加 duration 和 instant（內部用整數秒） |
| 4 | 有限集合 | 加 enum 值的集合 |
| 5 | 定義的組合 | 名詞可以由定義算出；決策表的輸出可以當別的決策表、公式的輸入 |
| 6 | ref、forall | 現在加，證據層級照實標 |
| 7 | 兩條 Rule 結論不同 | 和操作的設計一起做 |
| 8 | i18n 的變數 | 解析 ICU MessageFormat 的子集，並把變數綁到名詞 |
| 9 | 畫面和模型對齊 | 納入第 2 階段的 UI 設計 |
| 10 | 非功能需求 | 用既有的名詞和 Predicate 寫 |

owner 另外確認了 Variant 的定義：Variant 從外部設定 widget 的 state 來決定算繪結果（作用和 Vue 的 props 一樣），widget 自己管的內部狀態（hover、focus）不在 Variant 裡。這就是現在 D108 的定義，不用改。

### 0.2 原則

- **不為相容妥協**：專案還在草創期，既有的格式、資料和 D 編號擋路時直接修訂；既有規格的資料用 homelab 的轉換處理（D460 第 (2) 點的做法）。
- **和既有模型整合**：新的東西接上現有的名詞、公式、Predicate、決策表、Lifecycle、例子表、範例資料、覆蓋和證據層級，不做孤立的新機制。
- **只建模檢查得到的東西**（推得：D306）：每一項都要指得出哪個檢查會抓到人看不出來的錯，以及證據最高到哪一層。

### 0.3 一張圖

```text
          名詞（型別：數值、時間、enum、enum 集合、list、ref）
            ▲ definedBy                       ▲ 讀、寫
  公式 ── Predicate ── 決策表（輸出可以再當輸入）
            │                │
            ▼                ▼
  操作（輸入、結果、各結果改哪些名詞）◄── Rule 的錨點：condition、permission、effect、invariant
            │ 成功的結果觸發
            ▼
  Lifecycle 的事件（模型管順序）
            │
  Scenario 的例子列：before、操作、expected（結果、after）← 模型算 actual 來比對
            │
  UI：Variant 宣告它呈現的狀態、結果；Flow 的轉場宣告它呼叫的操作
  i18n：字典的變數綁到名詞
```

## 1. 操作〔草案〕（題 1、2、7）

### 1.1 問題

- 轉移 RFC 11 時，平台自己的寫入和 validate 行為沒有 Lifecycle 可以錨，79 條 Rule 只能寫文字，只到結構層級（轉移紀錄 §4.2 `01a2840b`）。
- 事件不能改名詞（D451 (1)），寫不出「調整」改了「權限有沒有選定」、D239 的政策切換前後。
- 建立之前的規則沒有地方放（D451 (3)）。
- 「合併遇到衝突」的三項要求（回傳 `conflict`、已存的內容不變、草稿保留）寫不成可檢查的形式（D455 (2)）。
- 「放棄時刪除主題」掛在狀態上，但放棄事件不一定走到那個狀態（`01a28400`）。

這些都是同一件事：規格要描述「一個操作在什麼條件下有什麼結果、結果改了什麼」，現在只有 Lifecycle 的事件能錨，而事件不帶資料、不帶結果種類。

### 1.2 新的語意節點：操作（Q1）

操作是新的語意節點種類，一個操作一個檔案，和名詞、Lifecycle 一樣是一等資源，不屬於 Feature。

| 欄位 | 說明 |
| --- | --- |
| `key`、`title` | 英文識別名稱和一行標題；`key` 進 Workspace 的名稱空間（D324） |
| `params` | 呼叫時帶進來的名詞（請求的參數、呼叫者），只在這次操作裡有值 |
| `outcomes` | 結果的元素 `{ id, key, title, kind, changes, event?, creates? }`，有順序 |
| `notes`、`derivedFrom` | 同其他節點 |

結果的欄位：

- `kind`：`success` 或 `failure`。拒絕代碼、`conflict` 都是 `failure` 的結果，`key` 就是對外的代碼。
- `changes`：這個結果會改哪些名詞（frame）。沒有列的名詞維持原值，這是操作宣告的語意；失敗的結果通常是空的。
- `event`：成功的結果觸發的 Lifecycle 事件 `{ lifecycleId, event }`（§1.6）。
- `creates`：成功的結果建立一個新的主體，從那份 Lifecycle 的初始狀態開始（P2-16 的「建立」）。

推得：

- 結果的順序就是 §1.4 合成時的優先順序。
- 操作的 digest 排除 `title`、`notes`、`derivedFrom`；結果的 `key` 改了沿依賴遞移（比照 enum 值，D340、D358）。
- 交接把操作當成定義，照 D362 遞移展開。

### 1.3 Rule 錨在操作上

Rule 的 `anchors[]` 可以指向操作：`{ operationId, kind, outcome? }`。種類比照事件的錨點，`data` 拆開：

| 種類 | 意思 | 結構化內文 |
| --- | --- | --- |
| `condition` | 資料允不允許；不允許時是哪個失敗的結果 | Predicate（成立才通過，不成立時是錨點的 `outcome`）或決策表（輸出型別是這個操作的結果） |
| `permission` | 誰可以做；不允許時是哪個失敗的結果 | 同上，通常讀 `params` 裡的呼叫者 |
| `effect` | 某個結果把名詞改成什麼 | `expression.effects`：`{ outcome, set: { 名詞: 運算式 } }`，運算式讀操作前的值和 `params` |
| `invariant` | 某個結果之後一定成立 | Predicate，可以用 `run: "followUp"` 讀操作後的值（D361） |

推得：

- 現在事件錨點的 `data` 混了兩件事：事件帶的資料合不合法屬於 `condition`，資料上的後果屬於 `effect`。
- `effect` 的 `set` 重用 `followUp` 的形狀（D406 (2) 的方向）；list 名詞照樣可以 `map` 逐筆改。
- `effect` 只能改那個結果 `changes` 列出的名詞，改了沒列的名詞是寫入錯誤。列了、但沒有任何 `effect` 給值的名詞，在比對時是「已表達、模型不可驗」（D455 (2)）。
- Predicate 要能讀 Lifecycle 的狀態，才寫得出「專案封存中不能發 token」。運算式加一種節點 `{ state: { lifecycleId, member? }, in: [狀態 ID] }`，值是 boolean。決策表本來就能拿 Lifecycle member 當輸入欄（RFC 11 §8），這只是補齊公式和 Predicate。

### 1.4 一個操作的結果怎麼合成（Q3）

同一個操作通常有好幾條 `condition`、`permission` Rule，各自決定一部分。合成規則：

1. 每條 Rule 對一組輸入給出「通過」或某個失敗的結果。
2. 有任何一條給了失敗的結果，操作的結果就是其中在 `outcomes` 順序最前面的那個（比照 deny-overrides，D235）。
3. 全部通過時：只有一個 `success` 結果就是它；有好幾個 `success` 結果（例如「建立」和「更新」）時，要有一張輸出是這個操作結果的決策表決定是哪一個，沒有就是未完成。

檢查：

- **結果的完整性**：每個結果都要有 Rule 會給出它，否則是覆蓋缺口（失敗的結果沒有條件會導向它，代碼就是死的）。
- **兩條 Rule 給出不同的失敗結果**：照順序決定，不算矛盾；報告列成資訊，讓作者看到同一組輸入兩個代碼都說得通、實際回哪一個。
- 這些都用決策表既有的方塊代數算：每條 Rule 的 Predicate 或決策表都編譯成 bedrock 的決策表，合成之後就是一張 `first` 的表（推得：D326）。

### 1.5 「兩條 Rule 結論不同」的比對（題 7，修訂 D408）

D408 卡在「怎麼認定兩條 Rule 在講同一件事」。有了操作和 §4 的定義組合之後，下面這幾種是結構上認得出來的同一件事，不必從文字猜：

| 同一件事 | 認定方式 | 不同時 |
| --- | --- | --- |
| 同一個操作、同一個結果，對同一個名詞的 `effect` | 錨點的 `operationId`、`outcome` 和 `set` 的名詞相同 | 找得到讓兩個運算式值不同的輸入：已知矛盾，附反例 |
| 同一個操作、同一個結果之後的 `invariant` 和 `effect` | 同上 | `effect` 算出的 after 違反 invariant：已知矛盾 |
| 同一個操作的結果 | 錨點的 `operationId` 相同 | 照 §1.4 的順序合成，列成資訊 |
| 同一個名詞的值 | 名詞的 `definedBy`（§4.1）只能有一個 | 寫入時就擋 |

比對用 D408 提過的「幾張表的結果哪些組合可能同時發生」的查詢，結果歸進 D276 的四種診斷。

### 1.6 和 Lifecycle 的關係（Q2）

- **模型管順序，Rule 管條件**（D232）不變：操作的條件照舊寫在錨在操作上的 Rule，Lifecycle 不寫條件。
- Lifecycle 的公開事件如果是使用者或系統呼叫操作造成的，就由那個操作成功的結果觸發（結果的 `event`）。這種事件的錨點一律寫在操作上，事件自己不能再有錨點，免得兩個權威。
- 「到期」「逾時」這類環境事件不是操作，照舊直接錨在事件上。
- 每個條件事件都要連到 condition Rule（D232）：事件由操作觸發時，操作的 condition Rule 就算數。

### 1.7 例子表和 Scenario：模型算 actual

Scenario 的 `when` 可以指向操作，`eventPath` 可以經過操作。例子表多兩種欄：

- 輸入欄：操作前的名詞值和 `params`。
- 預期欄：`{ outcome }`（預期的結果）和 `{ after: 名詞 }`（預期操作後的值）。

求值：

1. 模型照 §1.4 算出實際的結果，和預期的結果比對。
2. 實際的 after：結果的 `changes` 沒列的名詞等於操作前的值；列了而且有 `effect` 的，照 `effect` 算；列了但沒有 `effect` 的，是「已表達、模型不可驗」。
3. 例子列裡手填的 after 只當 expected，不當 actual（D455 (3)）。

D455 的三個驗收情境都寫得出來：

- 合併回傳 `conflict` 卻清掉草稿：結果比對通過，草稿的 after 不符。
- 拿掉草稿的 `effect`：草稿只剩「已表達、模型不可驗」。
- 一次成功的合併改了該改的欄位：不會誤報。

結果接回 D455 的目標、命中和斷言報告：每個結果、每個 `effect` 都是一個主張目標。

### 1.8 和 guard 抽象（W-05）接起來

- 現在 guard 抽象假設「用到的值在整條路徑上不變」（D405 (3)）。
- 路徑經過由操作觸發的事件時，值改成照那個結果的 `effect` 更新。`changes` 沒列的值不變，列了但沒有 `effect` 的值變成未知，用到它的 guard 回報「檢查沒有完成」，不再假設不變。
- 這仍然只沿著給定的路徑（手寫的 `eventPath` 和衍生路徑）配上例子的值求值，不做窮舉資料的 model checking（D405 (5) 的「Lifecycle 的模型不含資料」不變）。
- D263 的固定假設說明照這個改寫，在 owner 確認後定。

### 1.9 驗證用的例子

照 P2-15、P2-16 原本的驗收，加上平台操作：

- 「調整」token 改了「選定的權限」（§3 的集合），政策切換前後照 `effect` 算得出來。
- 建立 token：誰可以建立（`permission`）、不能用 token 建立 token（`permission`）、封存中不能發 token（`condition` 讀專案 Lifecycle 的狀態）。
- 「合併遇到衝突」：§1.7。
- RFC 11 的 `write_semantic_nodes`：失敗的結果是各個拒絕代碼，79 條文字 Rule 裡可以改成 `condition` 的部分改寫。

## 2. 時間：duration 和 instant〔草案〕（題 3）

- 名詞的 `type` 加兩種：`duration` 和 `instant`。內部都是整數秒；`instant` 是 UTC 的時間點。
- 字面值：`duration` 寫 ISO 8601 的期間，只收日、時、分、秒（`P30D`、`PT12H`）；`instant` 寫 ISO 8601 的 UTC 時間（`2026-12-18T00:00:00Z`）。月和年的長度不固定，不收。
- 運算（型別規則，錯誤時是 `TYPE_MISMATCH`）：

  | 運算 | 結果 |
  | --- | --- |
  | instant − instant | duration |
  | instant ± duration | instant |
  | duration ± duration | duration |
  | duration × 無單位的數值、duration ÷ 無單位的數值 | duration（帶 `scale`、`rounding`，照 `mul`、`div`） |
  | duration ÷ duration | decimal |
  | 同型別的比較、`min`、`max` | 照舊 |

- `min`、`max` 照舊是閉區間；單位是秒，所以「大於 0」寫 `min: "PT1S"`。轉移紀錄「不到 1 天的 token 寫不出來」「沒有開區間的下限」（`01a2843d`）就解決了。
- 「現在」是普通的 `instant` 名詞，當操作的 `params` 或例子列的輸入。「已到期」是 Predicate `now ≥ expiresAt`。
- Lifecycle 照舊不含時間：「到期」仍是具名的環境事件，它的 condition Rule 寫這個 Predicate。這樣事件和資料由同一條規則連起來，D243、D416 的「時間用具名事件」不變。
- 證據：全是整數的線性運算，在證明的片段裡（`linear.ts`）。
- 不和自訂單位混用：`duration` 不能乘除帶 `unit` 的數值（D359 沒有隱含換算，秒和作者自訂的單位之間沒有換算）。
- 不做：月曆運算（「每月 1 日」）、時區、閏秒。

## 3. 有限集合：enum 值的集合〔草案〕（題 4）

- 名詞的 `type` 加 `set`：`{ type: "set", of: <enum 名詞 ID> }`，值是那個 enum 的值組成的集合。list 的欄位也可以是 `set`。
- 運算：`contains(集合, 值)`、`union`、`intersect`、`difference`、`subset(a, b)`、`isEmpty`、`count`；字面值寫成 enum 值的陣列。
- 編譯：每個集合拆成「每個 enum 值一個 boolean」，`union` 是逐值的 or，`count` 是逐值 `if` 的加總。所以檢查器證得出來，代價和現在手拆成布林值一樣。
- 寫得出的例子：
  - 「實際權限 = 選定的 ∩ 本人的上限 ∩ 政策」。
  - 「職責的聯集」。
  - 「至少一個權限」寫成 `not isEmpty(...)`。
- 修訂 D451 (2)：不再教作者拆成布林值，skill 改教集合。
- 決策表的輸入欄照舊是純量：集合先用 Predicate（`contains`、`subset`）變成 boolean 再進表。
- `in` 照舊是「等於幾個值之一」；字面值陣列和 `set` 型別共用同一種寫法，是實作細節。

## 4. 定義的組合〔草案〕（題 5）

### 4.1 由定義算出的名詞

- 名詞加選填的 `definedBy`：`{ formula }`、`{ predicate }` 或 `{ output }`（決策表的輸出）。型別要和定義一致：Predicate 對 boolean，公式對公式宣告的型別，輸出對輸出的型別。
- 有 `definedBy` 的名詞不是自由的輸入：
  - 例子列可以不填它，求值時照定義算。
  - 例子列填了，就拿定義算一次比對，不同是「不符」。
  - 操作的 `effect` 不能寫它，改它要改它依賴的名詞。
- 寫得出的例子：第 12 章的名詞「Design System 版本可用」由第 13 章的 Predicate「版本符合 G1」定義（`01a28647`）。名詞給各章一個穩定的名稱，定義放在真正管它的那一章。
- 一個名詞最多一個 `definedBy`，所以同一個名詞不會有兩種定義（§1.5）。

### 4.2 決策表的輸出當輸入（修訂 D326 (4)）

- 公式、Predicate 的運算式和決策表的輸入欄可以引用 `{ output: <輸出 ID> }`。
- 循環依賴：閉包在同一條 Rule 裡時寫入拒絕，跨資源時是 validate error，比照 RFC 11 §2 現在的分工。
- 檢查：每張表各自檢查完整性、重疊和矛盾；下游的表把上游輸出的值域當成輸入的值域。
- 交接的假設說明照舊寫「決策表的欄各自獨立取值，不推論公式之間的關聯」，上游的輸出也照這一條。
- 例子列求值時沿依賴一路算下去。

### 4.3 Impact 和交接（推得：D330、D362）

依賴圖多兩種邊：名詞到它的 `definedBy`，以及引用方到 `{ output }`。值的語意改變照 D330 沿這些邊遞移；交接照 D362 遞移展開。

## 5. ref 和量詞〔草案〕（題 6，修訂 D313、D420）

- list 名詞可以宣告識別欄位：`identity: <欄位 ID>`，值在 list 裡不重複。
- list 的欄位可以是 `{ ref: <list 名詞 ID> }`，值是對方 list 裡某一筆的識別值。
- list 維持平的，不做巢狀。一對多的關係用「子 list 的 ref 欄位指向父 list」表達（關聯式的寫法）。
- 運算：
  - `forall(list, 對每一筆的 Predicate)`、`exists(...)`、`count(list, where)`。
  - 沿 ref 讀對方的欄位，例如 `w.view.partition.designSystem`。
- 參照完整性：ref 一定要指到存在的那一筆。範例資料和例子列違反時是 validate error，D333 的「值符合名詞」包括這一條。
- 寫得出的例子：「View 的 widget 都來自 Partition 的 Design System」寫成 `forall(widgets, w => w.designSystem = w.view.partition.designSystem)`（`01a28647`）。
- 證據層級照實標（owner 的選擇）：
  - 例子列一律精確求值，到 `examples`。
  - PBT 產生符合參照完整性的資料，可以到 `sampled`。
  - 證明要把量詞展開到 `maxItems`，在證明上限內才到 `proved`。D420、D421 量過帶篩選的 `sum` 大約 5 筆以上就證不出來，`forall` 的規模相近。超過時報告寫明「超過證明上限」，不靜靜降級。
- D420 的「筆數等於 0」寫法改成 `forall`、`exists`，編譯結果相同。

## 6. 畫面和模型對齊〔草案〕（題 9，第 2 階段 UI 設計）

Variant 是一組外部設定的 widget state（D108），這一項讓它宣告「這組 state 呈現的是模型裡的哪個情況」。

- Variant 加 `represents`，每一項是下面三種之一，子 Variant 照 D108 合併父節點的：
  - `{ lifecycleId, member?, state }`：主體在這個狀態。
  - `{ operationId, outcome }`：剛做完這個操作、得到這個結果。
  - `{ predicate, value }`：這個 Predicate 成立或不成立。
- Flow 的轉場（和 D105 的導覽）加 `operation`：這個 widget 事件呼叫哪個操作。轉場可以依結果分流：`next: { <結果 ID>: <步驟> }`。這也解決 backlog 的「依 payload 條件分流的轉場」裡最常見的情況。
- 檢查：
  1. **範例資料符合 represents**：Variant 的範例資料拿 `represents` 的 Predicate 求值，不符是 validate error。這樣畫面上的假資料不會和它聲稱的狀態矛盾。
  2. **結果都有畫面**：View 裡呼叫的操作，每個結果都要有轉場的去處，或有 Variant 呈現它（例如拒絕時的錯誤狀態），否則是 UI 的覆蓋缺口。
  3. **狀態都有畫面**：Variant 提到某份 Lifecycle 的 member 時，那個 member 可達的狀態都要有 Variant 呈現，否則是 UI 的覆蓋缺口。
  4. **Flow 走得通**：Flow 經過的操作和事件照 Lifecycle 重放，走不通是已知矛盾，比照 `eventPath`（RFC 11 §7.5）。
- 缺口的性質（Q4）：第 2、3 項是報告，不擋 G2 和 merge，比照 D455 (1)；第 1、4 項是矛盾，照 D276 的已知矛盾處理。
- `realizes` 照舊。`represents` 是結構性引用，不是新的關係（21 章的九種不變）。

## 7. i18n 的變數〔草案〕（題 8，修訂 D53，第 2 階段 i18n 設計）

- 字典的值解析成 ICU MessageFormat 的子集：簡單變數 `{name}`、`{n, number}`、`{n, plural, ...}`、`{x, select, ...}`。
- 子集以外的 ICU 語法（日期、時間格式，巢狀的 `selectordinal`）照舊當成不透明的文字，報 warning 說明這個值沒有檢查。
- 字典的 key 加 key 層級的變數宣告：`params: { 變數名稱: { noun } }`，所有語系共用。這是 D53 資料模型的修改：從「key → 文字」改成「key → 變數宣告和各語系的文字」。
- 檢查：
  - 每個語系的值用到的變數和宣告的完全一致：漏了、多了、拼錯都是錯誤。
  - `select` 的變數綁 enum 名詞時，分支要涵蓋全部 enum 值，或有 `other`；分支的名稱不是 enum 值是錯誤。
  - `plural` 的變數要綁 integer 或 decimal 名詞。
  - widget 的綁定 `{ "$i18n": key, "params": … }` 要給齊宣告的變數，型別來自範例資料或 widget 的 state。
- 錯誤的性質（Q5）：和 D160 的 key 集合比對一樣列進 G2。

## 8. 非功能需求〔草案〕（題 10）

不加新格式，用前面幾節的東西寫，寫進 skill：

- 指標寫成名詞：延遲是 `duration`，吞吐量是帶單位的數值（`req/s`）。
- 門檻寫成 Rule 的 Predicate，例如 `p95Latency ≤ PT0.2S`。duration 以整數秒存，不到 1 秒的門檻寫不出來（Q6）。
- 門檻之間的一致性寫成作者撰寫的性質，例如「逾時 > 重試間隔 × 次數」，證得出來。
- 實測照舊是「其他、人接受」（D264），之後接上測試結果（backlog §11）。
- 修訂 D267 的「非功能需求寫成 Rule、驗證依據是人接受」：寫法變成結構化，依據不變。

## 9. 各項怎麼搭配〔草案〕

| 這一項 | 用到 | 被誰用 |
| --- | --- | --- |
| 操作（§1） | 名詞、Predicate、決策表、`followUp`、Lifecycle 的狀態 | Lifecycle 事件、例子表、UI 的轉場和 Variant、結論衝突的比對 |
| 時間（§2） | 名詞、公式、證明 | 操作的條件（到期）、非功能需求 |
| 集合（§3） | enum 名詞 | 權限的條件、操作的 `effect`、例子列 |
| 定義組合（§4） | 公式、Predicate、決策表 | 跨章的名詞、操作的結果決策、交接 |
| ref、量詞（§5） | list 名詞、Predicate | 跨 aggregate 的 invariant、範例資料 |
| UI 對齊（§6） | Lifecycle、操作、Predicate、範例資料 | UI 覆蓋 |
| i18n 變數（§7） | 名詞、enum | G2 |
| 非功能需求（§8） | 時間、單位、性質 | 覆蓋 |

### 9.1 證據層級

| 新的主張 | 最高層級 | 條件 |
| --- | --- | --- |
| 操作的結果決策（§1.4） | `proved` | 和決策表相同 |
| `effect` 和 after 的比對（§1.7） | `examples`；寫了 `assume` 時 `sampled` | 比照 invariant 錨點（D368） |
| 時間、集合的公式和 Predicate | `proved` | 在線性片段裡 |
| `forall`、`exists` | `proved` 到 `examples` | 照 §5 依規模 |
| UI 的 represents | `examples` | 範例資料求值 |

### 9.2 Impact 和交接（推得：D147、D330、D362）

- 操作的結果、`changes`、`event`、`creates` 改了，是值的語意改變，沿依賴遞移到錨在它上面的 Rule、經過它的 Scenario 和 Variant。
- 只改 `title`、`notes` 照 D147。
- 交接以 View、Flow 為範圍時，沿 `represents` 和轉場的 `operation` 反查到操作，再照 D362 展開。

## 10. 給 owner 的問題〔待討論〕

| # | 問題 | 建議 | 另一個選擇和代價 |
| --- | --- | --- | --- |
| Q1 | 操作是新的節點種類，還是擴充 Lifecycle 的事件 | 新的節點種類：79 條平台 Rule 沒有 Lifecycle，硬掛進 Lifecycle 會為了錨點造出假的狀態機 | 擴充事件：少一種節點，但沒有狀態的操作得先建一份只有一個狀態的 Lifecycle |
| Q2 | 由操作觸發的事件，錨點寫在哪裡 | 只寫在操作上，事件不能再有錨點；環境事件照舊錨在事件上 | 兩邊都能寫：轉換成本低，但同一個條件有兩個權威（D232） |
| Q3 | 同一個操作有好幾條 Rule 給出不同的失敗結果時 | 照 `outcomes` 的順序取第一個，列成資訊 | 一律算已知矛盾：作者得把條件切到互斥，權限和資料條件常常重疊，誤報會很多 |
| Q4 | UI 的「結果都有畫面」「狀態都有畫面」缺口 | 只是報告，不擋 G2 和 merge（比照 D455 (1)） | 擋 G2：畫面早期常常還沒畫完，會一直卡住 |
| Q5 | i18n 的變數不一致 | 列進 G2（和 key 集合比對一樣） | 只是 warning：翻譯漏了變數會到執行時才壞 |
| Q6 | duration 和 instant 的精度 | 整數秒（owner 選的）；不到 1 秒的非功能門檻（`200 ms`）改用帶 `ms` 單位的 integer 名詞，不和 duration 混用 | 改成整數毫秒：非功能門檻也能用 duration，代價是 instant 的整數大了 1000 倍，證明的數字範圍變大（目前沒有量過影響） |

## 11. 實作順序〔草案〕

排在第 1 階段佇列的 #263–#269 之後（題 2）。每一步是一個工作項目，各自附回歸測試，照 RFC 和這份文件的例子推驗收條件：

1. **型別**：`duration`、`instant`、`set`（bedrock/expression、名詞的型別、MCP、例子表、範例資料）。改動最局部，後面幾步都會用到。
2. **定義組合**：名詞的 `definedBy`、`{ output }` 引用、依賴圖和 Impact。
3. **ref 和量詞**：list 的識別欄位、`ref`、`forall`、`exists`、參照完整性、證明上限的回報。
4. **操作**：節點、結果、錨點的四種、合成、Predicate 讀 Lifecycle 狀態。
5. **例子表的 after 和 actual**：`{ outcome }`、`{ after }` 欄，接 D455 的報告。
6. **Lifecycle 和 guard 抽象**：結果觸發事件、建立、沿路徑更新值。
7. **結論衝突的比對**（§1.5）。
8. **skill 和規格**：skill 的寫法（集合、時間、非功能需求、操作）；specdesk-spec 裡受影響的章節開新的變更集改寫（79 條平台 Rule、token、13 章的跨章名詞）。
9. **UI 對齊和 i18n 變數**：併進第 2 階段 UI、i18n 模組的工作項目，跟著那兩個模組實作。

工作量現在沒有估，排進計畫時逐項估。

### 11.1 要修訂的決定

D53、D160（G2 的比對範圍）、D263 和 D405 (3)（假設說明）、D267、D313、D326 (4)、D406、D408、D420、D451 (1)、(2)、(3)、(5)、D455（P2-15「只做設計」）；第 2 階段的 P2-15、P2-16 改成照這份文件實作，移出第 2 階段。

## 12. 不做的〔草案〕

- 會看資料的 model checking：照舊不做（D405 (5)、D419）。§1.8 只沿給定的路徑求值。
- 字串型別、巢狀 list、可空值：這次的缺口沒有一個需要它們。
- 月曆運算、時區。
- 規格層級的測試執行（D90）。
