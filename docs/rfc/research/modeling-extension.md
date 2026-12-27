# 建模擴充的整體設計（草案）

[← 索引](../README.md)

- 狀態：**研究紀錄**。2026-12-18 owner 確認，記成 D463–D473（[decisions.md](../decisions.md)「2026-12-18（owner 在對話中決定建模擴充和問題的分級）」），權威是 decisions.md 和各章；這份文件和它們不一致時以它們為準。原本的狀態：〔草案〕。方向和 §10 的選擇都由 owner 在 2026-12-18 的對話中決定；細節是提案。owner 確認整份設計、記進 decisions.md 之後才算數，再寫進各章並標成〔共識〕或〔推得〕。正文各節標的〔草案〕是當時的狀態，保留作紀錄。
- 起點：owner 選了十題的方向（§0.1），交代兩條原則（§0.2），並回答了第一版草稿的十個問題（§10）。這份文件把它們接成一個設計，講清楚每一項和既有模型怎麼搭配，列出要修訂的決定和實作順序（§11）。
- 依據：
  - 盤點：main `080ba930` 的 RFC 11、14、15、16、18、19、21，`docs/plan/phase-2.md` 的 P2-15、P2-16。
  - 程式：`src/platform/semantic/`（含 `guard-abstraction.ts`）、`packages/bedrock/src/expression`（含 `linear.ts`）。
  - 缺口：轉移紀錄 §4.2（[spec-migration-record](../../plan/spec-migration-record.md)）和試寫紀錄 §3（[trywrite-record](../../plan/trywrite-record.md)）。
- 修訂紀錄：2026-12-18 第一版（`02224a73`）經獨立 review，修正了證明能力的宣稱、guard 抽象的做法、失敗結果觸發事件、和 API operation 的關係等 18 處；新的選擇問過 owner（§10 的 QA–QC、Q5、Q6）。
- 讀法：「推得」是從已定的決定或 owner 的選擇直接推出的；「實作細節」是內部、可逆的選擇，實作時定。

## 0. 摘要

### 0.1 owner 選的方向（2026-12-18）

| # | 題目 | owner 的選擇 |
| --- | --- | --- |
| 1 | 操作的錨點 | 擴成一般的操作，包含結果種類 |
| 2 | 時程 | 設計確認後直接實作，排在 #263–#269 之後；修訂 P2-15、P2-16「只做設計」 |
| 3 | 時間型別 | 加 duration 和 instant |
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
- **只建模檢查得到的東西**（推得：D306）：每一項都要指得出哪個檢查會抓到人看不出來的錯，以及證據最高到哪一層；證明能力照 `linear.ts` 的片段和 D421 的上限照實寫。

### 0.3 一張圖

```text
          名詞（型別：數值、時間、文字、enum、enum 集合、list、ref）
            ▲ definedBy                       ▲ 讀、寫
  公式 ── Predicate ── 決策表（輸出可以再當輸入）
            │                │
            ▼                ▼
  操作（參數、有順序的結果、各結果改哪些名詞）◄── Rule 的錨點：condition、permission、effect、invariant
     │  ▲ 實現它的 API operation（16 章）
     │ 結果觸發
     ▼
  Lifecycle 的事件（模型管順序；事件不可用時回宣告的失敗結果）
     │
  Scenario 的例子列：before、一個受測的操作、expected（結果、after）← 模型算 actual 來比對
     │
  UI：Variant 宣告它呈現的狀態、結果；Flow 的轉場呼叫操作，依結果分流
  i18n：字典的變數綁到名詞
```

### 0.4 擴充後的種類和關係

這一節照 [02](../02-domain-map.md) §1 的分層，列出和這次擴充有關的資源、名詞型別、關係和結構性引用；沒有變動的既有結構性引用（Rule 的 `parent`、statement 和名詞 `definition` 的引用、決策表的儲存格、Partition 的 Design System 和字典（2026-12-19 由 D475 改成應用的 Design System 和字典）、測試案例的步驟等）不列。「新」是這份設計加的，「改」是這份設計改的。

**資源和元素**

| 層 | 資源 | 裡面的元素 |
| --- | --- | --- |
| 1 行為 | Story、Feature | — |
| 1 行為 | Rule | 公式、Predicate、性質、決策表、**新**：`effects`（操作的結果改什麼） |
| 1 行為 | Scenario | 步驟、`eventPath`、例子表（欄、列）；**新**：`when` 可以指向操作 |
| 1 行為 | 名詞 | list 的欄位、enum 的值；**新**：`definedBy` |
| 1 行為 | Lifecycle（選用） | member、狀態、事件、assertion |
| 1 行為 | **新**：操作 | 參數、結果（`code`、`kind`、`changes`、`events`、`creates`） |
| 2 UI | 草圖、View、Variant、Flow | **改**：Variant 加 `represents`；轉場和 View 的動作加 `operation`、依結果分流 |
| 2 API | OpenAPI 文件（API operation） | **改**：API operation 指向它實現的語意操作，結果對到 response |
| 2 文案 | 字典 | **改**：key 加變數宣告 `params` |
| 基礎 | Design System 套件 | **改**：manifest 宣告字典的訊息語法 |
| 共用 | 範例資料 | — |
| 3 驗證依據 | 測試案例 | — |

**名詞的型別**

| 種類 | 型別 |
| --- | --- |
| 純量 | `boolean`、`integer`、`decimal`、`money`、`enum`；**新**：`text`、`duration`、`instant` |
| 集合 | **新**：`set`（enum 值的集合） |
| 多筆 | `list`（欄位是純量）；**新**：識別欄位 `identity`、欄位型別 `ref`、欄位可以是 `set` |

**關係**（跨區塊的語意宣告，D95；七種，**改**：拿掉兩種）

| 關係 | 來源 → 目標 |
| --- | --- |
| `motivates` | Story → Feature |
| `demonstrates` | Scenario → Rule、Feature |
| `constrains` | Rule → Feature、Rule |
| `realizes` | View、Variant、Flow → Rule、Feature |
| `illustrates` | Flow → Scenario |
| `derivedFrom` | 資源 → 主題、草圖、View |
| `verifies` | 測試案例 → Rule、Scenario |
| ~~`governedBy`~~ | Rule → API operation：**改**成 Rule 錨在語意操作上，API operation 指向語意操作 |
| ~~`invokes`~~ | Flow 轉場、View 動作 → API operation：**改**成衍生（轉場 → 語意操作 → 實現它的 API operation） |

**結構性引用**（資源的內容，不是關係；參與依賴圖、Impact 和交接的展開）

| 從 | 到 | 說明 |
| --- | --- | --- |
| Rule 的錨點 | Lifecycle 的事件、狀態；**新**：操作（和結果） | 種類：`condition`、`permission`、`invariant`；事件另有 `data`，操作另有 `effect` |
| 運算式 | 名詞、公式、Predicate、欄位、enum 值；**新**：決策表的輸出、Lifecycle 的狀態、沿 `ref` 讀對方的欄位 | 公式、Predicate、性質、`effects` 共用 |
| 決策表的輸入欄 | 名詞、公式、Predicate、Lifecycle member；**新**：決策表的輸出、錨定的操作（`{ operation: true }`） | 輸出的型別可以是**新**：操作的結果 |
| 名詞 | **新**：`definedBy` → 公式、Predicate、決策表的輸出；`set.of` → enum 名詞；`ref` → list 名詞 | — |
| **新**：操作 | `params` → 名詞；結果的 `changes` → 名詞；`events` → Lifecycle 的事件；`whenUnavailable` → 同一個操作的結果；`creates` → Lifecycle | — |
| Scenario | `eventPath` → Lifecycle 的事件；例子表的欄 → 名詞、Lifecycle member、公式、Predicate、決策表的輸出；**新**：`when` → 操作，預期欄 `{ outcome }`、`{ after }`、有 `definedBy` 的名詞；範例資料 | — |
| Variant | 範例資料；**新**：`represents` → Lifecycle 的狀態、操作的結果、Predicate | — |
| Flow 的轉場、View 的動作 | 目標 View、Variant；**新**：`operation` → 操作，`next` 依結果 | — |
| API operation | **新**：`operation` → 操作，結果 → response | — |
| 字典的 key | **新**：`params` → 名詞 | — |
| Feature | `keyScenarios` → Scenario、`chapter` → 章（D460，顯示提示，不參與 Impact） | — |

## 1. 操作〔草案〕（題 1、2、7）

### 1.1 問題

- 轉移 RFC 11 時，平台自己的寫入和 validate 行為沒有 Lifecycle 可以錨，79 條 Rule 只能寫文字，只到結構層級（轉移紀錄 §4.2 `01a2840b`）。
- 事件不能改名詞（D451 (1)），寫不出「調整」改了「權限有沒有選定」、D239 的政策切換前後。
- 建立之前的規則沒有地方放（D451 (3)）。
- 「合併遇到衝突」的三項要求（回傳 `conflict`、已存的內容不變、草稿保留）寫不成可檢查的形式（D455 (2)）。
- 「放棄時刪除主題」掛在狀態上，但放棄事件不一定走到那個狀態（`01a28400`）。

這些都是同一件事：規格要描述「一個操作在什麼條件下有什麼結果、結果改了什麼」。現在只有 Lifecycle 的事件能錨，而事件不帶資料、不帶結果種類。

### 1.2 新的語意節點：操作（Q1）

操作是新的語意節點種類，一個操作一個檔案，和名詞、Lifecycle 一樣是一等資源，不屬於 Feature。

| 欄位 | 說明 |
| --- | --- |
| `key`、`title` | 英文識別名稱和一行標題；`key` 進 Workspace 的名稱空間（D324） |
| `params` | 呼叫時帶進來的名詞（請求的參數、呼叫者、「現在」），只在這次操作裡有值；每次呼叫各自取值（§1.6 的 guard 抽象照這一點處理） |
| `outcomes` | 結果的元素，有順序，見下表 |
| `notes`、`derivedFrom` | 同其他節點 |

結果的元素：

| 欄位 | 說明 |
| --- | --- |
| `id`、`key`、`title` | 同其他元素（D323、D358） |
| `code` | 對外的代碼，任意不空的一行字串（例如 `semantic.revision_conflict`），比照 enum 的 `value`（D358）；`key` 是 camelCase，寫不出這種代碼 |
| `kind` | `success` 或 `failure` |
| `source` | 只有失敗的結果可以寫 `"environment"`：這個失敗由外部系統決定（例如推送被遠端拒絕），沒有 Rule 給出它；預設由 Rule 給出 |
| `changes` | 這個結果會改哪些名詞（frame）。沒有列的名詞維持原值，這是操作宣告的語意 |
| `events` | 這個結果觸發的 Lifecycle 事件 `[{ lifecycleId, event, whenUnavailable? }]`，成功和失敗的結果都可以有（例如推送失敗觸發 `pushFailed`），也可以同時觸發好幾份 Lifecycle（merge 成功同時推進變更集和主題） |
| `creates` | 這個結果建立一個新的主體，從那份 Lifecycle 的初始狀態開始；新主體的名詞初值由這個結果的 `effect` 給（§1.3） |

推得：

- 結果的順序就是 §1.4 合成時的優先順序（Q3）。
- 操作的 digest 比照名詞（D340），只排除 `notes`、`derivedFrom`：操作和名詞一樣是交接照 D362 展開的定義，`title` 改了也讓直接引用它的一方受影響（D147）。結果的 `key`、`code`、`kind`、`changes`、`events`、`creates` 改了是值的語意改變，沿依賴遞移（D330）。這一點是建議，不是推得：Lifecycle 的 digest 排除 `key` 和說明（D323），比照哪一邊是選擇，選名詞的理由是操作的角色是定義，不是行為模型。
- 交接把操作當成定義，照 D362 遞移展開。

「數量不固定的主體」（N 個變更集）怎麼在 Lifecycle 裡表達，時機已經定在重寫 specdesk 自己的規格時（D250，RFC 11 §7.5）。`creates` 只描述「這個結果開始一個新的主體」，不改那一題。

### 1.3 Rule 錨在操作上

Rule 的 `anchors[]` 可以指向操作：`{ operationId, kind, outcome? }`。一條 Rule 可以有好幾筆錨點，錨在好幾個操作上。

| 種類 | 意思 | 結構化內文 |
| --- | --- | --- |
| `condition` | 資料允不允許；不允許時是哪個失敗的結果 | Predicate（成立才通過，不成立時是錨點的 `outcome`），或決策表（輸出型別是這個操作的結果） |
| `permission` | 誰可以做；不允許時是哪個失敗的結果 | 同上，通常讀 `params` 裡的呼叫者 |
| `effect` | 某個結果把名詞改成什麼，或有什麼副作用 | `expression.effects`：`{ outcome, set: { 名詞: 運算式 } }`，運算式讀操作前的值和 `params`；沒有運算式時是文字的副作用 |
| `invariant` | 某個結果之後一定成立 | Predicate，用 `run: "followUp"` 讀操作後的值（D361） |

細節：

- 現在事件錨點的 `data` 混了兩件事。操作上把它拆開：資料合不合法屬於 `condition`，資料上的後果屬於 `effect`。環境事件（§1.6）的錨點照舊。
- 操作錨點的 `condition`、`permission` 可以直接帶 Predicate。事件錨點照舊只有 invariant 能帶 Predicate，條件事件用決策表加 `guards[]`（RFC 11 §7.3、§8）。
- `effect` 的 `set` 重用 `followUp` 的形狀（D406 (2) 的方向），list 名詞照樣可以 `map` 逐筆改。
- 只有文字的 `effect`（「撤銷時記進操作紀錄」）取代 D451 (4) 的「錨在事件上的 `data` 文字 Rule」，證據層級是結構正確。
- `effect` 改了那個結果的 `changes` 沒列的名詞，是 B 級的資料不一致（§13），擋 merge。列了、但沒有任何 `effect` 給值的名詞，比對時是「已表達、模型不可驗」（D455 (2)）。
- 權限矩陣（D262 的「狀態 × 操作」、D365 的 `projectOperation`）：一條 Rule 錨在好幾個操作上時，它的決策表可以有一個輸入欄 `{ operation: true }`，值是錨定的那幾個操作。這樣一張表照舊管很多操作，不必再用 enum 名詞代表操作。
- 運算式加一種節點 `{ state: { lifecycleId, member? }, in: [狀態 ID] }`，值是 boolean，寫得出「專案封存中不能發 token」。限制（推得：D232、QB）：操作的 `condition`、`permission` Rule 不能讀這個操作的結果會觸發的那幾份 Lifecycle 的狀態，那份 Lifecycle 的順序由模型管（§1.6）。（2026-12-23 由 D503 (3) 修訂：這個操作的事件送不到的 member 可以讀）

### 1.4 一個操作的結果怎麼合成（Q3，修訂 D326 (4)）

同一個操作通常有好幾條 `condition`、`permission` Rule，各自決定一部分。合成規則：

1. 每條 Rule 對一組輸入給出「通過」或某個失敗的結果。
2. 有任何一條給了失敗的結果，操作的結果就是其中在 `outcomes` 順序最前面的那個。
3. 全部通過時：只有一個 `success` 結果就是它；有好幾個 `success` 結果（例如「建立」和「更新」）時，要有一張輸出是這個操作結果的決策表決定是哪一個，沒有就是未完成。
4. 結果觸發的事件在目前狀態不可用時，結果改成那個事件的 `whenUnavailable`（§1.6）。

這是跨 Rule 的決策組合，修訂 D326 (4)「Rule 的決策內容是一張表，跨 Rule 的決策組合之後再開」，只開在同一個操作的條件上。

檢查（用決策表既有的方塊代數；每條 Rule 的 Predicate 或決策表編譯成 bedrock 的決策表，依結果順序合成一張 `first` 的表）：

- **沒有 Rule 給出的失敗結果**：代碼是死的，算未完成（D276）。不算的有兩種：被某個事件的 `whenUnavailable` 引用的結果（由模型給出，§1.6），以及結果宣告了 `source: "environment"` 的失敗（由外部系統決定，例如推送被遠端拒絕；在例子列裡當成輸入給定）。
- **被前面的結果完全蓋掉的失敗結果**：有 Rule 給出，但給出它的每一組輸入都有更前面的失敗結果成立，實際永遠回不到它。合成後的表裡那幾列走不到，方塊代數算得出來，算未完成。
- **兩條 Rule 給出不同的失敗結果**：照順序決定，不算矛盾；報告列成資訊，讓作者看到同一組輸入兩個代碼都說得通、實際回哪一個。
- 合成後的表沿用交接的假設說明：Predicate 欄各自獨立取值，不推論公式之間的關聯（18 §2.1）。

### 1.5 「兩條 Rule 結論不同」的比對（題 7，修訂 D408）

D408 卡在「怎麼認定兩條 Rule 在講同一件事」。有了操作和 §4 的定義組合之後，下面這幾種是結構上認得出來的同一件事，不必從文字猜：

| 同一件事 | 認定方式 | 不同時 |
| --- | --- | --- |
| 同一個操作、同一個結果，對同一個名詞的 `effect` | 錨點的 `operationId`、`outcome` 和 `set` 的名詞相同 | 找得到讓兩個運算式值不同的輸入：已知矛盾，附反例 |
| 同一個操作、同一個結果之後的 `invariant` 和 `effect` | 同上 | `effect` 算出的 after 違反 invariant：已知矛盾，附反例 |
| 同一個操作的結果 | 錨點的 `operationId` 相同 | 照 §1.4 的順序合成，列成資訊 |
| 同一個名詞的值 | 名詞的 `definedBy`（§4.1）只能有一個 | 寫入時就擋 |

第二列就是 D361 的性質：前提是操作的條件都通過、而且 before 滿足 invariant，`followUp` 是 `effect`，要證 after 仍然成立。在線性片段和 D421 的上限內可以到 `proved`（§9.1）。

### 1.6 和 Lifecycle 的關係（Q2、QB）

- **模型管順序，Rule 管條件**（D232）不變：操作的條件寫在錨在操作上的 Rule，Lifecycle 不寫條件。
- 由操作的結果觸發的事件，錨點一律寫在操作上，事件自己不能再有錨點，免得兩個權威（Q2）。一個事件可以由好幾個操作觸發（例如使用者放棄和管理者強制放棄），每個操作的條件只管自己的呼叫。
- 「到期」「逾時」這類環境事件不是操作，照舊直接錨在事件上，條件照舊用決策表加 `guards[]`。一個事件要嘛由操作觸發，要嘛是環境事件，不能兩者都是；系統逾時也會讓主題被放棄時，寫成另一個環境事件（例如 `timedOut`），轉到同一個狀態。
- 每個條件事件都要連到 condition Rule（D232）：事件由操作觸發時，操作的 condition、permission Rule 就算數（修訂 D232 的「condition Rule」，permission 也算）。
- **事件在目前狀態不可用**（QB）：結果的 `events[].whenUnavailable` 宣告這時回哪個失敗結果（例如對已 merge 的變更集再 merge，回 `alreadyMerged`）。順序照舊由模型管，Rule 不重寫狀態條件。事件在某個可達的快照不可用、又沒有宣告 `whenUnavailable` 時，算未完成。
- **guard 抽象（W-05）**：
  - 由操作觸發的事件，guard 的區域由「所有觸發這個事件的（操作、結果）組合各自被選中的區域」的聯集推出來；成功和失敗的結果都算（例如 `pushFailed`）。作者不再為它寫 `guards[]`。`guards[]` 只留給環境事件（修訂 D396「guard 照舊只寫在決策表」）。D263 的跨模型 guard 檢查照舊，用的是推出來的區域。
  - 值的假設不變：guard 抽象照舊對每個 Workspace 的名詞取代表值，在整張圖上固定（`guard-abstraction.ts`，D405 (3)）。照 `effect` 沿轉換更新值，就是把資料放進狀態，屬於 D405 (5)、D419 不做的會看資料的 model checking。
  - `params` 不固定：每次呼叫各自取值（呼叫者、「現在」），所以推 guard 區域時把 `params` 投影掉，只要有某一組 `params` 讓那個結果被選中，事件在那組名詞值下就算可以發生，和 D263 原本「條件事件是環境的自由選擇」同一種處理。這樣「建立 → 使用（`now < expiresAt`）→ 到期（`now ≥ expiresAt`）」不會因為 `now` 被固定而走不到；代價是只依 `params` 的條件在 guard 抽象裡看不出來，要靠例子列。
  - 新增的資訊：guard 讀的名詞會被路徑上某個操作的結果改（在那個結果的 `changes` 裡）時，分析結果標出「這個值會被操作 X 改，結果假設它不變」，讓人知道假設在哪裡不成立。

### 1.7 例子表和 Scenario：模型算 actual

- 一個帶例子表的 Scenario 最多有一個受測的操作，寫在 `when`。`eventPath` 照舊描述受測操作之前的情境，路徑上的值照 D355 不變。操作的序列寫成好幾個 Scenario。
- 例子表多兩種預期欄：`{ outcome }`（預期的結果）和 `{ after: 名詞 }`（預期操作後的值）。輸入欄是操作前的名詞值和 `params`。

求值：

1. 模型照 §1.4 算出實際的結果，和預期的結果比對。
2. 實際的 after：結果的 `changes` 沒列的名詞等於操作前的值；列了而且有 `effect` 的，照 `effect` 算；列了但沒有 `effect` 的，是「已表達、模型不可驗」。
3. 例子列裡手填的 after 只當 expected，不當 actual（D455 (3)）。

D455 的三個驗收情境都寫得出來：

- 合併回傳 `conflict` 卻清掉草稿：結果比對通過，草稿的 after 不符。
- 拿掉草稿的 `effect`：草稿只剩「已表達、模型不可驗」。
- 一次成功的合併改了該改的欄位：不會誤報。

結果接回 D455 的目標、命中和斷言報告：每個結果、每個 `effect` 都是一個主張目標。

這修訂 D355 和交接的固定假設說明「例子的值在整條事件序列上視為不變」（18 §2.1）：改成「`eventPath` 上的值不變；受測的操作照 `effect` 改值」。

### 1.8 和 API operation 的關係（QA）

- 語意操作是權威。16 章的 API operation 宣告它實現哪個語意操作（結構性引用 `operation`），並把每個結果對到 HTTP 的 status 和 response；沒有對到的結果是 validate error。
- `governedBy`（Rule → API operation）拿掉：Rule 改錨在語意操作上。API operation 的條件、錯誤碼都從語意操作來。
- Impact 照 D147 原本的用意（`governedBy` 兩個方向都算，Rule 改了 API 那一側也要知道）：錨在操作上的 Rule 改了，引用這個操作的 API operation、轉場、View 的動作、Variant 也受影響；API operation 改了，錨在它實現的操作上的 Rule 也受影響。
- Flow 的轉場、View 的動作指向語意操作（§6）；`invokes`（→ API operation）改由「語意操作 → 實現它的 API operation」推出來，不再手寫。
- MCP 工具、沒有 HTTP 的平台行為也是語意操作，不必先寫成 API。
- 這修訂 D95 和 21 章的關係詞彙（`governedBy`、`invokes` 拿掉，九種變成七種），以及所有提到這兩種關係的決定和章節（§11.1）。後端寫 API 時需要 `semantic.write` 的理由（D139）從「寫 `governedBy`」變成「寫錨在操作上的 Rule」。

### 1.9 驗證用的例子

照 P2-15、P2-16 原本的驗收，加上平台操作：

- 「調整」token 改了「選定的權限」（§3 的集合），D239 的政策切換前後照 `effect` 算得出來。
- 建立 token：誰可以建立（`permission`）、不能用 token 建立 token（`permission`）、封存中不能發 token（`condition` 讀專案 Lifecycle 的狀態，這份 Lifecycle 不是建立 token 觸發的那一份）。
- 「合併遇到衝突」：§1.7。
- 對已 merge 的變更集再 merge：回 `whenUnavailable` 宣告的結果。
- RFC 11 的 `write_semantic_nodes`：失敗的結果是各個拒絕代碼（`code`），79 條文字 Rule 裡可以改成 `condition` 的部分改寫。

## 2. 時間：duration 和 instant〔草案〕（題 3、Q6）

- 名詞的 `type` 加兩種：
  - `duration`：單位是秒，比照 decimal 帶 `scale`（預設 0；寫 3 就到毫秒）。
  - `instant`：UTC 的時間點，整數秒。
- 字面值：
  - `duration` 寫 ISO 8601 的期間，只收日、時、分、秒，秒可以有小數（`P30D`、`PT12H`、`PT0.2S`），小數位數不能超過 `scale`。
  - `instant` 寫 ISO 8601 的 UTC 時間（`2026-12-18T00:00:00Z`）。
  - 月和年的長度不固定，不收。
- 運算（型別規則，錯誤時是 `TYPE_MISMATCH`）：

  | 運算 | 結果 |
  | --- | --- |
  | instant − instant | duration |
  | instant ± duration | instant（duration 的小數部分照 `rounding` 捨入到秒） |
  | duration ± duration | duration（不同 `scale` 照 decimal 的規則） |
  | duration × 無單位的數值、duration ÷ 無單位的數值 | duration（帶 `scale`、`rounding`，照 `mul`、`div`） |
  | duration ÷ duration | decimal |
  | 同型別的比較、`min`、`max` | 照舊 |

- `min`、`max` 照舊是閉區間。「大於 0」寫最小的格點（`scale` 0 時是 `PT1S`）。轉移紀錄「不到 1 天的 token 寫不出來」「沒有開區間的下限」（`01a2843d`）就解決了。
- 「現在」是普通的 `instant` 名詞，當操作的 `params` 或例子列的輸入。「已到期」是 Predicate `now ≥ expiresAt`。
- Lifecycle 照舊不含時間：「到期」仍是具名的環境事件，它的 condition 照舊寫成決策表加 `guards[]`，輸入欄是 Predicate `now ≥ expiresAt`。事件和資料由同一條規則連起來，D243、D416 的「時間用具名事件」不變。
- 證據：加減、比較、乘以常數在線性片段裡（`linear.ts`），可以到 `proved`。duration 乘以名詞（「效期 × 次數」）是變數相乘，不在片段裡，只到 `examples` 或 `sampled`。
- 不和自訂單位混用：`duration` 不能乘除帶 `unit` 的數值（D359 沒有隱含換算）。
- 不做：月曆運算（「每月 1 日」）、時區、閏秒。

## 3. 有限集合：enum 值的集合〔草案〕（題 4）

- 名詞的 `type` 加 `set`：`{ type: "set", of: <enum 名詞 ID> }`，值是那個 enum 的值組成的集合。list 的欄位也可以是 `set`。
- 運算：
  - 兩個集合之間：`contains(集合, 值)`、`union`、`intersect`、`difference`、`subset(a, b)`、`isEmpty`、`count`。
  - 對 list 聚合：`unionOver(list, 欄位)`、`intersectOver(list, 欄位)`，例如「所有職責的權限的聯集」（`01a2819b`）。
  - 字面值寫成 enum 值的陣列。
- 編譯：每個集合拆成「每個 enum 值一個 0/1 的值」。`contains`、`subset`、`isEmpty` 和二元的 `union`、`intersect`、`difference` 逐值變成 boolean 的 and、or、not。
- 寫得出的例子：
  - 「實際權限 = 選定的 ∩ 本人的上限 ∩ 政策」。
  - 「職責的聯集」。
  - 「至少一個權限」寫成 `not isEmpty(...)`。
- 證據：
  - 逐值的 boolean 組合（包含、子集合、是否為空、二元運算）是命題邏輯，可以到 `proved`。36 個權限就是 36 組 boolean，規模要量過（§11 第 1 步）。
  - `count` 是 0/1 值的加總，`unionOver`、`intersectOver` 對 list 展開，代價和 §5 的量詞同一類；D420、D421 量過帶篩選的 `sum` 大約 5 筆以上就證不出來。超過證明上限時照實回報，只到 `examples` 或 `sampled`。
- 修訂 D451 (2)：不再教作者把集合拆成布林值，skill 改教集合；D451 (2) 的「通用的項目加純量名詞」照舊是一條 Rule 對每一筆各自成立時的寫法。
- 決策表的輸入欄照舊是純量：集合先用 Predicate（`contains`、`subset`）變成 boolean 再進表。
- `in` 照舊是「等於幾個值之一」；字面值陣列和 `set` 型別共用同一種寫法，是實作細節。

## 4. 定義的組合〔草案〕（題 5）

### 4.1 由定義算出的名詞

- 名詞加選填的 `definedBy`：`{ formula }`、`{ predicate }` 或 `{ output }`（決策表的輸出）。型別要和定義一致：Predicate 對 boolean，公式對公式宣告的型別，輸出對輸出的型別。
- 有 `definedBy` 的名詞不是自由的輸入：
  - 例子表裡它只能是預期欄（修訂 RFC 11 §2「預期欄指向公式、Predicate 或決策表的輸出」，多一種 `{ noun }`），值是照定義算出來的 actual 和作者填的 expected 比對；當輸入欄是 validate error。
  - 下游的公式、決策表用照定義算出來的值。
  - 操作的 `effect` 不能寫它，改它要改它依賴的名詞。
- 寫得出的例子：第 12 章的名詞「Design System 版本可用」由第 13 章的 Predicate「版本符合 G1」定義（`01a28647`）。名詞給各章一個穩定的名稱，定義放在真正管它的那一章。
- 一個名詞最多一個 `definedBy`，所以同一個名詞不會有兩種定義（§1.5）。

### 4.2 決策表的輸出當輸入（修訂 D326 (4)）

- 公式、Predicate 的運算式和決策表的輸入欄可以引用 `{ output: <輸出 ID> }`。
- 循環依賴是 B 級（§13）：不擋寫入，擋 merge，不管閉包在不在同一條 Rule 裡。
- 檢查：每張表各自檢查完整性、重疊和矛盾；下游的表把上游輸出的值域當成輸入的值域。交接的假設說明照舊寫「決策表的欄各自獨立取值，不推論公式之間的關聯」，上游的輸出也照這一條。
- 例子列求值時沿依賴一路算下去。

### 4.3 Impact 和交接（推得：D330、D362）

依賴圖多這幾種邊，值的語意改變照 D330 沿它們遞移，交接照 D362 遞移展開：

- 名詞到它的 `definedBy`。
- 引用方到 `{ output }`。
- `set` 名詞到它的 `of`（enum 名詞）。
- `ref` 欄位到它指向的 list 名詞。
- 操作到它的 `params` 和結果 `changes` 列的名詞；錨在操作上的 Rule 到操作。

## 5. ref 和量詞〔草案〕（題 6，修訂 D313、D420）

- 名詞的 `type` 加 `text`（QC）：一行文字，可以帶 `maxLength`，只能比 `eq`、`neq`，沒有串接和大小比較；證明時當成不透明的值。識別欄位、i18n 的變數（§7）、範例資料都用得到。
- list 名詞可以宣告識別欄位：`identity: <欄位 ID>`（`text`、`integer` 或 `enum`），值在 list 裡不重複。
- list 的欄位可以是 `{ ref: <list 名詞 ID> }`，值是對方 list 裡某一筆的識別值。
- list 維持平的，不做巢狀。一對多的關係用「子 list 的 ref 欄位指向父 list」表達（關聯式的寫法）。
- 運算：
  - `forall(list, 對每一筆的 Predicate)`、`exists(...)`、`count(list, where)`。
  - 沿 ref 讀對方的欄位，例如 `w.view.partition.designSystem`。
- 參照完整性：ref 一定要指到存在的那一筆。範例資料和例子列違反時是 validate error，D333 的「值符合名詞」包括這一條。
- 寫得出的例子：「View 的 widget 都來自 Partition 的 Design System」寫成 `forall(widgets, w => w.designSystem = w.view.partition.designSystem)`（`01a28647`）。2026-12-19：D475 拿掉 Partition、改成應用，這個例子現在讀成「View 的 widget 都來自應用的 Design System」，`partition` 讀成 `app`。
- 證據層級照實標（owner 的選擇）：
  - 例子列一律精確求值，到 `examples`。
  - PBT 產生符合參照完整性的資料，可以到 `sampled`。
  - 證明要把量詞展開到 `maxItems`，在證明上限內才到 `proved`。D420、D421 量過帶篩選的 `sum` 大約 5 筆以上就證不出來，`forall` 的規模相近。超過時報告寫明「超過證明上限」，不靜靜降級。
- D420 的「筆數等於 0」寫法改成 `forall`、`exists`，編譯結果相同。

## 6. 畫面和模型對齊〔草案〕（題 9，第 2 階段 UI 設計）

Variant 是一組外部設定的 widget state（D108），這一項讓它宣告「這組 state 呈現的是模型裡的哪個情況」。

- Variant 加 `represents`，每一項是下面三種之一：
  - `{ lifecycleId, member?, state }`：主體在這個狀態。
  - `{ operationId, outcome }`：剛做完這個操作、得到這個結果。
  - `{ predicate, value }`：這個 Predicate 成立或不成立。
- 合併照 D108：子 Variant 合併父節點的 `represents`；同一個 Lifecycle member、同一個操作或同一個 Predicate，子節點寫的取代父節點的。
- Flow 的轉場和 View 的動作（D105 的導覽）加 `operation`：這個 widget 事件呼叫哪個語意操作（§1.8）。轉場可以依結果分流：`next: { <結果 ID>: <步驟> }`。這修訂 D105 和 14 章的 Flow 格式。backlog 的「依 payload 條件分流的轉場」（依列表的哪一列分流）不在這一項的範圍，照舊留著。
- 檢查：
  1. **範例資料符合 represents**：Variant 的範例資料拿 `represents` 的 Predicate 求值，不符是已知矛盾（§13 的 C 級）。這樣畫面上的假資料不會和它聲稱的狀態矛盾。
  2. **結果都有畫面**：View 裡呼叫的操作，每個結果都要有轉場的去處，或有 Variant 呈現它（例如拒絕時的錯誤狀態），否則是 UI 的覆蓋缺口。
  3. **狀態都有畫面**：Variant 提到某份 Lifecycle 的 member 時，那個 member 可達的狀態都要有 Variant 呈現，否則是 UI 的覆蓋缺口。
  4. **Flow 走得通**：Flow 經過的操作和事件照 Lifecycle 重放，走不通是已知矛盾，比照 `eventPath`（RFC 11 §7.5）。這擴充 D276 已知矛盾的範圍。
- 缺口的性質（Q4）：第 2、3 項只是報告，不擋 G2 和 merge，比照 D455 (1)。各項的級別見 §13.3。
- `realizes` 照舊。`represents` 是結構性引用，不是新的關係。

## 7. i18n 的變數〔草案〕（題 8，修訂 D53、D157、D160，第 2 階段 i18n 設計）

- 語法由 Design System 宣告（D15：訊息語法由 renderer 選用的框架決定）：manifest 宣告字典用 ICU MessageFormat 時，specdesk 才解析；宣告別的語法或沒有宣告時，值照舊是不透明的文字，不做變數檢查。
- 解析的子集：簡單變數 `{name}`、`{n, number}`、`{n, plural, ...}`、`{x, select, ...}`。子集以外的 ICU 語法（日期、時間格式，`selectordinal`）照舊當成不透明的文字，報 warning 說明這個值沒有檢查。
- 字典的 key 加 key 層級的變數宣告：`params: { 變數名稱: { noun } }`，所有語系共用。這是 D53 資料模型的修改（從「key → 文字」改成「key → 變數宣告和各語系的文字」），也修訂 D157「第一版不存 key 層級的中繼資料」。
- 檢查：
  - 每個語系的值用到的變數和宣告的完全一致：用了沒宣告的、名稱拼錯（引用不存在）是 B 級；宣告了但某個語系沒用到（漏翻）是 C 級。
  - `select` 的變數綁 enum 名詞時：分支的名稱不是 enum 值是 B 級（引用不存在）；分支沒有涵蓋全部 enum 值、又沒有 `other` 是 C 級。
  - `plural` 的變數要綁 integer 或 decimal 名詞，綁錯是 B 級（型別）；簡單變數可以綁任何型別，最常見的是 `text`（§5）。
  - widget 的綁定 `{ "$i18n": key, "params": … }` 要給齊宣告的變數，型別來自範例資料或 widget 的 state。
- 錯誤的性質（Q5）：和 D160 的 key 集合比對一樣列進 G2。

## 8. 非功能需求〔草案〕（題 10）

不加新格式，用前面幾節的東西寫，寫進 skill：

- 指標寫成名詞：延遲是 `duration`（`scale` 3），吞吐量是帶單位的數值（`req/s`）。
- 門檻寫成常數公式（例如 `p95LatencyLimit = PT0.2S`），要求寫成 Rule 的 Predicate（`p95Latency ≤ p95LatencyLimit`）。
- 門檻之間的一致性寫成作者撰寫的性質，例如「逾時上限 > 重試間隔 × 重試上限」。門檻都是常數公式時，乘法是常數相乘，證得出來；寫成自由的名詞就是變數相乘，證不出來，也不該對所有輸入成立。
- 實測照舊是「其他、人接受」（D264），之後接上測試結果（backlog §11）。
- 修訂 D267 的寫法：非功能需求照舊寫成 Rule，改成結構化；驗證依據不變。

## 9. 各項怎麼搭配〔草案〕

| 這一項 | 用到 | 被誰用 |
| --- | --- | --- |
| 操作（§1） | 名詞、Predicate、決策表、`followUp`、Lifecycle 的狀態 | Lifecycle 事件、例子表、API operation、UI 的轉場和 Variant、結論衝突的比對 |
| 時間（§2） | 名詞、公式、證明 | 環境事件的條件（到期）、非功能需求 |
| 集合（§3） | enum 名詞 | 權限的條件、操作的 `effect`、例子列 |
| 定義組合（§4） | 公式、Predicate、決策表 | 跨章的名詞、操作的結果決策、交接 |
| 文字、ref、量詞（§5） | list 名詞、Predicate | 跨 aggregate 的 invariant、範例資料、i18n |
| UI 對齊（§6） | Lifecycle、操作、Predicate、範例資料 | UI 覆蓋 |
| i18n 變數（§7） | 名詞、enum、文字 | G2 |
| 非功能需求（§8） | 時間、單位、性質 | 覆蓋 |

### 9.1 證據層級

| 新的主張 | 最高層級 | 條件 |
| --- | --- | --- |
| 操作的結果決策（§1.4） | `proved` | 和決策表相同 |
| 例子列的結果和 after 比對（§1.7） | `examples` | 逐列求值 |
| 結果之後的 invariant（§1.5 第二列） | `proved` | D361 的性質：條件和 before 的 invariant 當前提、`effect` 當 `followUp`，在線性片段和 D421 的上限內；超過時 `sampled` |
| 時間的公式和 Predicate | `proved` | 只有加減、比較、乘除常數 |
| 集合的逐值運算 | `proved` | 命題邏輯，規模要量 |
| 集合的 `count`、`unionOver`，`forall`、`exists` | `proved` 到 `examples` | 照 §3、§5 依規模，超過上限照實回報 |
| UI 的 represents（§6 第 1 項） | `examples` | 範例資料求值 |

### 9.2 Impact 和交接（推得：D147、D330、D362）

- 操作的 `params`、結果、`changes`、`events`、`creates`、`code` 改了，是值的語意改變，沿依賴遞移到錨在它上面的 Rule、經過它的 Scenario、實現它的 API operation、呈現它的 Variant。
- 只改 `title`、`notes` 照 D147。
- 交接以 View、Flow、API operation 為範圍時，沿 `represents`、轉場的 `operation`、API operation 的 `operation` 找到語意操作，再反查一步找到錨在這個操作上的 Rule（取代 D156 用 `governedBy` 反查），從這些 Rule 照 18 §2 展開；操作本身照 D362 展開。
- 範圍是 Feature 時，錨在同一個操作上、但屬於別的 Feature 的 Rule 只列參照，比照錨在同一份 Lifecycle 上的 Rule（18 §2 的 `lifecycle.anchor`）。

## 10. owner 的回答（2026-12-18）

| # | 問題 | 回答 |
| --- | --- | --- |
| Q1 | 操作是新的節點種類，還是擴充 Lifecycle 的事件 | 新的節點種類 |
| Q2 | 由操作觸發的事件，錨點寫在哪裡 | 只寫在操作上；環境事件照舊錨在事件上 |
| Q3 | 好幾條 Rule 給出不同的失敗結果 | 照結果的順序取第一個，列成資訊 |
| Q4 | UI 的「結果都有畫面」「狀態都有畫面」缺口 | 只報告，不擋 G2 和 merge |
| Q5 | i18n 的變數不一致 | 列進 G2 |
| Q6 | 時間的精度 | duration 比照 decimal 帶 `scale`；instant 是整數秒 |
| QA | 語意操作和 16 章的 API operation | 語意操作是權威，API operation 引用它 |
| QB | 條件通過、但觸發的事件在目前狀態不可用 | 操作宣告這時回哪個失敗結果 |
| QC | 文字型別 | 加 `text`，只能比相等 |

## 11. 實作順序〔草案〕

排在第 1 階段佇列的 #263–#269 之後（題 2）。每一步是一個工作項目，各自附回歸測試，照 RFC 和這份文件的例子推驗收條件：

0. **分級統一**（§13）：寫入時只拒絕 A 級，B 級改由 validate 擋 merge；merge 擋新造成的已知矛盾（用 D459 的 base 比對）；覆蓋缺口的 Workspace 設定；§13.4 列的程式和條文修正。後面每一步的新檢查都照這套分級，所以先做。
1. **型別**：`duration`、`instant`、`text`、`set`（bedrock/expression、名詞的型別、MCP、例子表、範例資料）。改動最局部，後面幾步都會用到。同時量集合的證明規模（36 個值的逐值運算、`count`）。
2. **定義組合**：名詞的 `definedBy`、`{ output }` 引用、例子表的 `{ noun }` 預期欄、依賴圖和 Impact。
3. **ref 和量詞**：list 的識別欄位、`ref`、`forall`、`exists`、`unionOver`、參照完整性、證明上限的回報。
4. **操作**：節點、結果、四種錨點、合成和它的檢查、`{ operation: true }` 輸入欄、Predicate 讀 Lifecycle 狀態。
5. **例子表的結果和 after**：`{ outcome }`、`{ after }` 欄，接 D455 的報告。
6. **Lifecycle**：結果觸發事件、`whenUnavailable`、`creates`、由操作推出 guard 的區域、guard 抽象的「值會被操作改」標記。
7. **結論衝突的比對**（§1.5）。
8. **skill 和規格**：skill 的寫法（集合、時間、文字、非功能需求、操作）；specdesk-spec 裡受影響的章節開新的變更集改寫（79 條平台 Rule、token、13 章的跨章名詞、D262 的權限矩陣）。
9. **跟著模組實作**：API operation 的 `operation` 和結果對應（16 章的 API 模組），UI 對齊（第 2 階段 UI 模組），i18n 變數（第 2 階段 i18n 模組）。

工作量現在沒有估，排進計畫時逐項估。

### 11.1 要修訂的決定和章節

- 決定：D53、D79、D80、D81、D84、D95、D105、D110（軟刪除的目標歸 F 級，§13）、D139、D141、D147（`governedBy` 改成操作的雙向 Impact）、D156（交接的起點改成反查錨在操作上的 Rule）、D157、D160、D231、D232（permission Rule 也算條件事件的 condition Rule）、D250（寫入時拒絕的原則，§13）、D262、D263（交接的假設說明）、D264（錨在操作上的 invariant 怎麼算驗證依據，比照狀態和事件上的 invariant 錨點）、D265（已知矛盾擋 merge，§13）、D267、D276（已知矛盾多 Flow 走不通）、D313、D324 (3)（操作的 `key` 進名稱空間）、D326 (4)、D333 (2) 和 D358（由名詞產生 JSON Schema 和 OpenAPI 時新型別的對應）、D336、D349、D355、D361（`effects` 重用 `followUp`）、D365、D396、D405 (3)（補「值會被操作改」的標記和 `params` 的投影）、D406、D408、D420、D451 (1)、(2)、(3)、(4)、(5)、D455（P2-15「只做設計」）。
- 章節：01 §3（G2 的檢查項目）；02 §1、§2、§3（第 1 層加操作，拿掉 `governedBy`、`invokes`）；RFC 11 §2（名詞的型別、例子表的欄、運算式的節點、寫入時拒絕的清單、追溯矩陣）、§6（覆蓋、D455 的目標）、§7（錨點、guard、衍生物、四種診斷）、§8（決策表的輸入欄）；14 章（Variant、Flow）；15 章（字典的資料模型和檢查）；16 章（API operation）；18 §2（範圍的起點、`readiness` 照級別列）、§2.1（假設說明）；20 §2（操作檔案的資料夾）；21 章（關係詞彙、依賴圖、§4 驗證的分級）；22 §1、§3（權限的理由、merge 的 gate）；24 §1（寫入工具的拒絕範圍、操作的寫入）；26 §2（模組表裡提到 `governedBy` 的地方）。
- 計畫：第 2 階段的 P2-15、P2-16 移出第 2 階段；§11 的第 0–8 步加進 [phase-1](../../plan/phase-1.md) 的「之後的工作」，排在 #263–#269 之後，照 AGENTS.md 的規定由計畫授權實作；第 9 步留在各模組的階段。backlog §11 的 Operation Contract、跨 Rule 的決策組合、ref 和 forall、時間的結構化表示、可量測的非功能需求、兩條 Rule 結論不同，這六項改成指向這份設計。

## 12. 不做的〔草案〕

2026-12-22 由 D496 補充：其中跟邏輯有關的項目（會看資料的 model checking、巢狀 list、可空值、文字的串接和比較、月曆運算、時區）在盤點之後重新評估，由 owner 決定；在那之前照舊不做。

- 會看資料的 model checking：照舊不做（D405 (5)、D419）。guard 抽象的值照舊在整張圖上固定，§1.6 只加標記。
- 巢狀 list、可空值、文字的串接和比較。
- 月曆運算、時區。
- 依列表的哪一列分流的轉場（backlog）。
- 規格層級的測試執行（D90）。

## 13. 問題擋在哪個階段：統一的分級〔草案〕

owner 2026-12-18 要求把「哪些矛盾、衝突擋在哪個階段」統一。這一節依 main `080ba930` 的盤點（條文和程式）整理現況，提出一套依**問題的性質**分級的規則，再把擴充的新檢查和現有不一致的地方放進去。

### 13.1 現況

- 條文有兩條原則，各管一段：
  - 寫入 vs validate（D250，RFC 11 §2）：資源本身看得出來的錯誤寫入時拒絕；牽涉其他資源的只產生診斷，照 D110 處理。
  - merge vs G2（D81、D110、D265、D393）：merge 只擋資料完整性（schema、圖完整性、目標不存在、G1）；D276 的四種診斷都不擋 merge，其中只有已知矛盾擋 G2，也只有它可以豁免。
- 兩條原則都看「錯誤在哪裡看得出來」或「錯誤是哪一種」，不看問題本身的性質。結果是同一種問題會因為寫法、位置或閉包有沒有跨資源而落在不同階段。盤點找到 14 處，例如：
  - 型別、單位、循環錯誤：閉包在同一條 Rule 裡寫入拒絕，跨資源時擋 merge。
  - Lifecycle 的引用：用 `key` 寫、解析不到時整批拒絕；用 ID 寫、ID 不存在時寫入成功、擋 merge。
  - FSM 沒用到的事件寫入拒絕（D349）；`define()` 報的「沒有用到的宣告」是未完成。
  - 覆蓋類的缺口各有各的規則：測試依據覆蓋由設定決定，UI 需求覆蓋直接擋 G2，其他 Locale 缺翻譯可以設定，正規化是資訊，D455 的缺口只是報告。
  - 交接過期只回報，UI 的正式證據過期擋 G2。
- validate 的 `error`、`warning`、`advisory` 三級和 merge 的對應只寫在程式和 21 §4 的表，條文沒有統一的定義。

### 13.2 依性質分級

| 級 | 性質 | 例子 | 寫入 | merge | G2 | 豁免 |
| --- | --- | --- | --- | --- | --- | --- |
| A 無法存放 | 資源讀不懂、存不成：形狀錯、字面值解析不了、`key` 解析不到 ID、超過存放的大小上限、同一個資源內部的結構錯誤（裡面的重複、欄位組合不允許、引用同一個資源裡不存在的元素、必填的部分是空的；型別、單位、循環這類語意錯誤即使在同一個資源裡也是 B）、這次寫入新加、會讓 Workspace 名稱空間的名稱解析不唯一的重複（之後用這個名稱寫的引用都存不成 ID，D324、D453） | JSON 形狀、ISO 8601 寫錯、同一條 Rule 裡兩個公式同名、`keyScenarios` 重複 | 拒絕 | 擋（繞過服務寫進 Git 的檔案） | 擋 | 不能 |
| B 資料不一致 | 規格讀得懂，但自己或和別的資源對不起來：目標不存在、種類不對、型別、單位、循環、兩個變更集各自加的名稱空間重複（merge 時才出現）、值不符合名詞的型別、型別定義自己矛盾（`min > max`、enum 沒有值）、`constrains` 指向自己、`ref` 指到不存在的一筆、例子列缺輸入欄或步驟引用的預期欄的值、`effect` 改了 `changes` 沒列的名詞、API operation 沒有對到某個結果、i18n 的變數引用不存在 | — | 不擋，附診斷（QG1） | 擋 | 擋 | 不能 |
| C 已知矛盾 | 規格各處都寫得對，但互相衝突，或例子和模型算的不符 | 例子列不符、assertion FAIL、`eventPath` 走不通、兩個 `effect` 給同一個名詞不同的值、i18n 的語系漏了宣告的變數、`select` 沒涵蓋 enum 值、Variant 的範例資料不符合它的 `represents`、Flow 走不通 | 不擋 | 擋新造成的（QG2） | 擋 | 可以 |
| D 未完成、檢查沒有完成 | 還缺東西，或檢查器沒有檢查完 | 沒有 Rule 給出的失敗結果、缺預期值、超過證明上限 | 不擋 | 不擋 | 建議 | 不需要 |
| E 覆蓋缺口 | 有規則，但證據或畫面不夠 | 測試依據、UI 需求、UI 的結果和狀態、D455 的目標、其他 Locale 的翻譯、UI 正式證據過期 | 不擋 | 不擋 | 預設不擋，可以設定（QG3） | `accept_as_evidence` 等 |
| F 交付條件 | 草稿階段可以，交接時才必須滿足 | 引用已軟刪除的目標（D110）、範圍內的 Flow 連到草圖而不是正式 View（D94）、正式 View 的 i18n 欄位直接寫文字（D49） | 不擋 | 不擋（軟刪除的目標照 D110 警告） | 在交接範圍內擋 | 不能 |
| 資訊 | 不是問題，只是讓人知道 | 兩條 Rule 給出不同的失敗結果、guard 讀的值會被操作改、沒有任何 View 用到的 key；正規化提示（D402）和探索性 assertion 的 FAIL（D277）照舊是資訊、照舊列進 `advisory` | 不擋 | 不擋 | 不列（兩種例外照舊） | — |

規則：

- **級別由性質決定，不由在哪裡看到決定。** 同一種問題不管閉包在哪裡、用什麼形式寫，都是同一級。
- 「值不符合名詞的型別」是 B，「值符合型別，但落在 Rule 宣告的不可能的組合或違反 Predicate」是 C。這是性質上的差別，不是不一致：前者是資料本身錯，後者是兩處規格說的話衝突（盤點的第 1 處就是這兩種）。
- 寫入的回應照舊附上所有級別的診斷，作者寫完就看得到；分級只決定「擋不擋、在哪裡擋」。
- 顯示提示引用別的資源時（`keyScenarios`、`chapter`），目標不存在或種類不對一律是 warning，因為它們不參與語意（D439 (4)、D460）；`keyScenarios` 的目標種類不對原本寫入拒絕，改成 warning（修訂 D439 (4)、D453 (5)）。引用同一個資源裡的元素時（`decisionTableExample` 指向同一張表的規則）照 A 級，寫入拒絕。同一個清單裡重複是 A 級（D460 (1) 的寫入拒絕照舊）。
- `readiness` 照級別列：B、C（沒有豁免的）、F 是 `blocking`，D 是 `advisory`，E 照 QG3，資訊不列（正規化提示和探索性 assertion 的 FAIL 兩種例外照舊列 `advisory`，不改 D277、D402）。

### 13.3 擴充的新檢查放在哪一級

| 檢查 | 級 |
| --- | --- |
| `effect` 改了結果的 `changes` 沒列的名詞；`definedBy` 的型別不符；有 `definedBy` 的名詞當輸入欄；`ref` 指到不存在的一筆；API operation 沒有對到某個結果 | B |
| 兩個 `effect` 對同一個名詞給不同的值；`effect` 之後違反 invariant；例子列的結果或 after 不符；Variant 的範例資料不符合 `represents`（第一版寫成 validate error，改正）；Flow 走不通；i18n 的語系漏了宣告的變數、`select` 沒涵蓋 enum 值 | C |
| 沒有 Rule 給出的失敗結果、被完全蓋掉的失敗結果；事件不可用又沒有 `whenUnavailable`；「已表達、模型不可驗」；需要證明才算完成的檢查證不出（宣告的主張超過證明上限照 D360 只標證據層級、不產生診斷） | D |
| UI 的結果和狀態沒有畫面（Q4）；D455 的目標缺口 | E |
| 兩條 Rule 給出不同的失敗結果；guard 讀的值會被操作改 | 資訊 |

### 13.4 現有不一致的處理

| 盤點的項目 | 照分級的處理 |
| --- | --- |
| 型別、單位、循環、名稱重複、種類不對的關係：同一條 Rule 內寫入拒絕，跨資源擋 merge | 同一個資源裡的重複是 A；這次寫入新加、會讓 Workspace 名稱空間的名稱解析不唯一的重複也是 A，照舊寫入拒絕（D324、D453）；兩個變更集各自加的名稱空間重複和其餘的是 B，不擋寫入（QG1） |
| Lifecycle 引用用 `key` 解析不到整批拒絕、用 ID 不存在擋 merge | `key` 解析不到是 A（存不成 ID），ID 不存在是 B；性質不同，維持 |
| FSM 沒用到的事件寫入拒絕（D349）；`define()` 沒用到的宣告是未完成 | 都是 D（宣告了但沒用到，是還沒寫完），修訂 D349 |
| `guards[].event` 不是 condition 錨點的事件寫入拒絕；condition 錨定的事件不是條件事件擋 merge | 都是 B；寫入擋不擋照 QG1 |
| 步驟引用預期欄但列沒寫、列缺輸入：寫入拒絕；guard 需要的輸入列沒給：未完成 | 缺欄位宣告要的值是 B（擋 merge，匯出不會缺值，11 §2 的理由照舊）；guard 需要、但不是欄位的輸入沒給照舊是 D |
| 上限：存放的大小上限寫入拒絕；分析、證明、編譯的工作量用完是檢查沒有完成 | 存放的上限是 A，工作量是 D；Lifecycle 的上限在寫入時是存放的大小上限（A），探索時用完是檢查沒有完成（D）；程式把同一條 Rule 內公式編譯超過上限當成寫入拒絕（`expression-compile.ts:245-256`）要修，照 D |
| 覆蓋類的缺口各有各的規則 | 都是 E，照 QG3 |
| 交接的 `stale` 只回報；UI 正式證據過期擋 G2 | `stale` 是給讀交接的人的狀態，不是規格的問題，不分級；正式證據過期是 E |
| View 引用字典裡沒有的 key（15 §4 只寫擋 G2） | 目標不存在，B |
| Flow 引用 catalog 沒宣告的事件「寫入時驗證」（14 §2） | 目標在 Design System，B；寫入擋不擋照 QG1 |
| 範例資料「指定 schema 時寫入驗證」（24 §1）和 D333 的 validate error | 已由 D333 定為 B，修 24 §1 的舊句子 |
| manifest 驗不過（24 §1 沒說拒不拒絕） | 讀不懂是 A；內容不合 manifest schema 是 B，由 G1 擋 merge |
| 同一筆 assertion FAIL，寫入回應用原本的分析、validate 用 guard 抽象之後的結論 | 寫入回應改用和 validate 相同的結論，同一筆問題只有一個級別 |
| 01 §3 的 G2 表只寫 Lifecycle 和決策表的四種診斷 | 改成照級別列 |
| 11 §2 還寫「決策表 `when` 用了不在自己 domain 裡的值」寫入拒絕 | D343 之後表沒有 domain，劃掉 |
| 覆蓋缺口的 Workspace 設定程式沒有實作 | 照 QG3 實作 |

現況〔實作：#288〕（建模擴充第 0 步，逐項對上表）：

- 型別、單位、循環、名稱重複、種類不對的關係：已做。同一個資源裡的重複和這次寫入新加的名稱空間重複照舊寫入拒絕，其餘由 validate 報 error。
- Lifecycle 引用的 `key` 和 ID：不需要改，程式本來就是這樣。
- FSM 沒用到的事件：已做，`lifecycle.unused_event` 是 advisory 的未完成；`define()` 沒用到的宣告本來就是未完成。
- `guards[].event`：已做，寫成 ID 時寫入不擋，validate 報 error；寫成 key 時照 11 §7.3 解析，解析不到照舊是 A 級。
- 例子列缺欄位要的值：已做；guard 需要、但不是欄位的輸入照舊是未完成。
- 上限：已做，同一條 Rule 裡編譯的工作量用完報 `expression.limit`；存放的上限和 Lifecycle 的上限沒有改。
- 覆蓋缺口和 QG3 的設定：已做 `handoff.blockingCoverageGaps`（D482，[20](../cross-cutting/20-storage-identity.md) §2 的現況）；第 1 階段查得出來的只有測試依據和 D455 的目標。
- `stale` 和正式證據過期、View 的字典 key、Flow 的事件、manifest：第 1 階段沒有這些程式，跟著各自的模組；範例資料的 24 §1 舊句子已由 D472 改正，程式本來就是 validate 報 error。
- 寫入回應的 assertion 結論：已做，改用和 validate 相同的 guard 抽象結論。
- PR #288 review 之後的補充（D483）：已刪除資源上的 B 級一律只警告；新已知矛盾的比對用列 ID；任一邊預算用完的例子表不算新造成的；交接讀不到設定時照預設並提醒。細節見 [21](../cross-cutting/21-relations.md) §4、[20](../cross-cutting/20-storage-identity.md) §2 的現況。
- 01 §3 的 G2 表、11 §2 的 domain 句子：條文已在 D472 改了，這一步不需要再改。

### 13.5 owner 的回答（2026-12-18）

| # | 問題 | 回答 | 修訂 |
| --- | --- | --- | --- |
| QG1 | B 級在寫入時擋不擋 | 只在 merge 擋；寫入時只拒絕 A 級，寫入回應照樣附上所有診斷 | D250 的寫入原則、RFC 11 §2 寫入時拒絕的清單、D349 |
| QG2 | 已知矛盾擋不擋 merge | 擋這個 merge 新造成的；新的可以豁免 | D265、D81 的「merge 只擋資料完整性」 |
| QG3 | 覆蓋缺口 | 一律只報告；每一種缺口都可以由 Workspace 設定改成擋 G2，預設不擋 | D84（UI 需求覆蓋）、01 §3 的 G2 表、15 §4 的其他 Locale、正式證據過期 |

QG2「新造成的」怎麼認定：

- 比對的對象是 merge 目標分支在 merge 前的狀態：merge 結果裡有、目標分支上沒有的已知矛盾就是新造成的。22 §3 的四種 merge（變更集、分支合併、合併變更集、系統歸檔）都照這一條；變更集先同步到目標分支的最新狀態，所以等於 D459 的 base。分支合併時，來源分支上已經有、目標分支上沒有的矛盾，對目標分支來說都是新的。
- 診斷用診斷碼、節點和位置比對，不比訊息。已知的漏洞：變更集改了節點的語意，但矛盾的診斷碼、節點、位置都沒變時，算成既有的，不擋；G2 照樣擋。
- 抽樣找到的反例不擋 merge，只擋 G2：抽樣的種子來自定義本身（`sampling.ts`），不相關的修改也會換掉整組樣本，比對不出是不是新的。（2026-12-23 由 D505 修訂：改用重放判斷之後比得出來，新造成的也擋 merge。）
- 成本：merge 時要有目標分支的完整分析（Lifecycle、證明）；目標分支的結果在上一次 merge 時已經算過，由衍生索引快取，merge 只多算一次結果。

照這三個回答，§13.2 的表定成：

| 級 | 寫入 | merge | G2 | 豁免 |
| --- | --- | --- | --- | --- |
| A 無法存放 | 拒絕 | 擋（繞過服務寫進 Git 的檔案） | 擋 | 不能 |
| B 資料不一致 | 不擋，附診斷 | 擋 | 擋 | 不能 |
| C 已知矛盾 | 不擋，附診斷 | 擋新造成的 | 擋 | 可以 |
| D 未完成、檢查沒有完成 | 不擋 | 不擋 | 建議 | 不需要 |
| E 覆蓋缺口 | 不擋 | 不擋 | 預設不擋，可以設定成擋 | `accept_as_evidence` 等 |
| F 交付條件 | 不擋 | 不擋（軟刪除的目標警告） | 在交接範圍內擋 | 不能 |
| 資訊 | 不擋 | 不擋 | 不列 | — |
