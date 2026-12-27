# 21 跨區塊關聯

[← 索引](../README.md)

## 1. 原則〔共識：D95〕

1. **每個關聯都存在來源資源上**，跟著來源資源一起寫入、一起刪除；關聯一律用目標的內部 ID（D57）。
2. **關係種類固定而且很少**，每一種都有明確語意。
3. **反向關聯只靠可重建的衍生索引計算**，不寫進任何權威檔案。
4. **有關聯不代表通過驗證**：關聯只是宣告，和審查、測試是兩回事。
5. **不假設一對一**：不是每個 Feature 都有 UI，也不是每個 UI 動作都有 API。

不建立中央關聯檔，原因有三：多人修改時容易 Git 衝突；刪除資源後會留下殘骸；同一個事實會存在兩個地方。

## 2. 關聯和結構性引用〔共識：D95〕

| | 關聯（§3 的關係詞彙） | 結構性引用 |
| --- | --- | --- |
| 性質 | 跨區塊的語意宣告，例如「這個 View 實現了這條 Rule」 | 資源內容的一部分，少了它資源就不完整 |
| 例子 | `realizes`、`verifies`~~、`governedBy`~~（2026-12-18 由 D463 拿掉） | Flow 步驟 → View、Variant；轉場的 `(widgetId, event)`；View 的導覽：widget 事件 → View、Variant（D105）；`behaviors` 的 `elaborates` 和 widget（D104）；測試案例的步驟 → Flow、API operation；View → ~~Partition~~ 應用；~~Partition~~ 應用 → Design System、字典（2026-12-19 由 D475 修訂）；Scenario、Variant、API operation 的範例、測試案例 → 範例資料（D91） |
| 共通點 | 都用內部 ID；都檢查目標是否存在、是否已軟刪除；都進衍生索引，做影響分析 | 同左 |
| 差別 | 用來算需求覆蓋和測試依據覆蓋（D84、D90），並作為交接的展開規則 | 不參與覆蓋率計算 |

Review 的錨點（[27](27-review.md) §3）兩者都不算，由審查機制自己處理。

**第 1 階段新增的結構性引用**〔共識：D250〕：

| 來源 → 目標 | 存放位置 | 說明 |
| --- | --- | --- |
| Rule~~、Clause~~ 的 statement → Rule~~、Clause~~、名詞 | Rule~~、Clause~~ | 文字裡互相引用的規則（見下方；名詞是 2026-12-08 加上的目標） |
| Rule~~、Clause~~ 的 `anchors` → Lifecycle 的公開事件或狀態 | Rule~~、Clause~~ | 錨點（[11](../domains/11-semantic-spec.md) §7.3，D231） |
| 決策表的條件 → Lifecycle 的 member（單一 FSM 時是 Lifecycle 本身） | Rule~~、Clause~~ | 條件的 domain 是那個 member 的狀態（D235） |
| Scenario 的 `eventPath` → Lifecycle 的事件 | Scenario | 手寫 Scenario 在模型上重放的路徑（[11](../domains/11-semantic-spec.md) §7.5） |

- 引用 Lifecycle 的錨點、決策表條件、`eventPath` 在 D323 之後存元素的內部 ID〔共識：D323〕。
- **W-03 新增的結構性引用**〔共識：D324、D333〕：公式、Predicate、例子表裡的引用存內部 ID（D324）；例子列引用範例資料、範例資料以名詞當型別（D333）。
  - ~~決策表引用名詞、公式時是否同樣存內部 ID，statement 的引用片段能不能指向名詞，由 F-00 和 W-03 的設計定案〔待討論〕。~~ 2026-12-08 照 [F-00 設計提案](../research/f00-foundation.md) §3：決策表引用名詞、公式、Predicate 時同樣存定義的內部 ID〔推得：D324〕；statement 的引用片段可以指向名詞（下方「Rule、Clause 之間的文字引用」）。
  - 存 ID 的引用留在 SpecDesk 的格式裡；分析時編譯成 bedrock 的輸入，引用換成 ID 衍生的名稱，診斷再對回 ID〔共識：D343〕。
  - **F 之後的結構性引用**〔推得：D321、D323、D324、D336〕：

    | 來源 → 目標 | 存放位置 | 解析 |
    | --- | --- | --- |
    | Rule 的 `parent` → Feature | Rule | 一般規則（D110）：不存在或不是 Feature 擋 merge；Feature 軟刪除時 Rule 算已刪除（[11](../domains/11-semantic-spec.md) §2） |
    | 名詞 `definition` 的引用 → Rule、名詞 | 名詞 | 一般規則 |
    | Scenario 步驟的引用 → 名詞 | Scenario | 一般規則 |
    | `anchors`、決策表的 Lifecycle 條件、`eventPath` → Lifecycle 和裡面的元素 | Rule、Scenario | 兩層解析：存 `lifecycleId` 加上元素 ID（狀態另外加 member 路徑，[11](../domains/11-semantic-spec.md) §7.2） |
    | `guards[].event` → 事件元素 | Rule | 寫入時檢查要是同一條 Rule 的 condition 錨點的事件（[11](../domains/11-semantic-spec.md) §7.3）（2026-12-18 由 D472 修訂：不是時是 B 級，不擋寫入、擋 merge）；D274 的同名歧義不再存在（D323） |

    - 帶 ID 的內嵌元素（Lifecycle 的機器、member、狀態、事件、signal、observable、assertion；W-03 的公式、Predicate、決策表和它的輸出、名詞的欄位和 enum 值、例子表的欄和列）都是衍生索引的節點，記下所在的資源，所以 D110 的「目標不存在、已軟刪除」對它們用一般規則判斷：元素不在了就是不存在，所在的資源軟刪除了就是已刪除〔推得：D110、D323〕。
    - 引用其他資源裡的公式、Predicate、決策表只存定義的 ID，由索引找出它在哪個資源；引用 Lifecycle 的內部元素照下方的兩層解析存 `lifecycleId` 加上元素 ID，因為 Lifecycle 是自成一體的模型〔推得：D250、D324〕。
  - ~~完整的來源 → 目標表、存放位置和解析方式由 W-03 的設計定案〔待討論〕；W-03 設計第二版 §4.1 是草案。~~ 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §4.1 定下〔推得：D95、D110、D324、D333、D358〕：上表之外，W-03 加上這些結構性引用。

    | 來源 → 目標 | 存放位置 | 解析 |
    | --- | --- | --- |
    | 運算式的 `noun`、`formula`、`predicate`、`sum.list` → 名詞、公式、Predicate | Rule | 一般規則；種類不對是 error |
    | 運算式的 `field`、enum 字面值 → 名詞的欄位、enum 值（D358） | Rule | 兩層：名詞，加上裡面的元素 |
    | 公式和決策表輸出的 `type: { noun }` → 名詞 | Rule | 一般規則；不是純量名詞是 error |
    | 決策表輸入欄的 `source` → 名詞、公式、Predicate | Rule | 一般規則；list 名詞是 error |
    | 決策表輸入欄的 `source` → Lifecycle 的 member | Rule | 兩層（和現在的條件相同） |
    | 決策表的儲存格 → enum 值、Lifecycle 的狀態 | Rule | 兩層 |
    | invariant 錨點的 `predicate` → Predicate | Rule | 一般規則 |
    | invariant 錨點的 `assume` 的引用 → 名詞、公式、Predicate | Rule | 一般規則（[11](../domains/11-semantic-spec.md) §6，D368） |
    | 形狀的錨點 `nounId` → 名詞 | Rule | 一般規則；`fields` 的欄位不存在是 B 級（[11](../domains/11-semantic-spec.md) §7.3） |
    | 作者撰寫的性質的引用 → 名詞、公式、Predicate | Rule | 一般規則 |
    | 例子表的欄 → 名詞、公式、Predicate、決策表的輸出、Lifecycle 的 member | Scenario | 一般規則；輸出和 member 是兩層 |
    | 例子列的值 → enum 值、名詞的欄位、範例資料 | Scenario（列） | 兩層；範例資料是一般規則，它的名詞和欄的名詞不同是 error |
    | 步驟的值佔位 → 例子表的欄 | Scenario | 同一個資源，寫入時檢查（[11](../domains/11-semantic-spec.md) §2） |
    | 範例資料的 `noun` → 名詞 | 範例資料 | 一般規則 |

    - 下表的內嵌元素照上面「帶 ID 的內嵌元素」的規則判斷不存在和已刪除；例子列拿掉就是刪除，不留刪除標記〔推得：D110、D356〕。

- **建模擴充新增的結構性引用**〔共識：D463、D464、D466、D467、D468、D469、D470〕：照 [research/modeling-extension](../research/modeling-extension.md) §0.4，上面兩張表之外加上這些。它們都用內部 ID，解析照一般規則（D110）；目標不存在、種類不對是 B 級（§4）；引用同一個資源裡的元素（`whenUnavailable`、`whenExists` → 同一個操作的結果、Flow 的轉場依結果分流的 `next`）不存在是 A 級〔推得：D472〕。

  | 來源 → 目標 | 存放位置 |
  | --- | --- |
  | Rule 的 `anchors` → 操作和它的結果（D463） | Rule |
  | 運算式 → 決策表的輸出（D468）、Lifecycle 的狀態（D463）、沿 `ref` 讀對方的欄位（D467） | Rule |
  | 決策表的輸入欄 → 決策表的輸出（D468）、錨定的操作 `{ operation: true }`（D463）；輸出的型別 → 操作的結果（D463） | Rule |
  | 名詞的 `definedBy` → 公式、Predicate、決策表的輸出（D468）；`set.of` → enum 名詞（D466）；欄位的 `ref` → list 名詞（D467） | 名詞 |
  | 操作的 `params`、結果的 `changes`、`returns`、`choices` → 名詞；`events` → Lifecycle 的事件；`whenUnavailable` → 同一個操作的結果；`creates` → Lifecycle（D463） | 操作 |
  | 結果的 `returns` → 名詞〔推得：D515〕 | 操作 |
  | Scenario 的 `when` → 操作；預期欄 `{ outcome }`、`{ after }`、有 `definedBy` 的名詞（D464、D468） | Scenario |
  | Variant 的 `represents` → Lifecycle 的狀態、操作的結果、Predicate；Flow 的轉場和 View 的動作的 `operation` → 操作，`next` 依結果（D469） | View、Flow |
  | API operation 的 `operation` → 操作，結果 → response（D463） | OpenAPI 文件 |
  | 字典的 key 的 `params` → 名詞（D470） | 字典 |
  | 名詞的 `per` → Lifecycle、名詞；`initial` 的值 → enum 值、清單的一筆（D560，**還沒實作**） | 名詞 |
  | Lifecycle 的 `per` → 名詞、另一份 Lifecycle（D560，**還沒實作**） | Lifecycle |
  | 結果的 `whenExists` → 同一個操作的結果（D557，**還沒實作**） | 操作 |
  | `expression.claims` 的運算式、`for`、`with` → 名詞、公式、Predicate；`{ state }` → Lifecycle 和裡面的元素；`{ happens }` → 操作和它的結果（D560，**還沒實作**） | Rule |
  | 錨點 `mustRun` 的 `each` → 名詞、Lifecycle（D560，**還沒實作**） | Rule |

  - 操作的現況〔實作：#292〕：衍生索引的關係名稱是 `operation.params`、`operation.changes`、`operation.events`（指到 Lifecycle，事件在同一個位置的 `event` 由 validate 對那份 Lifecycle 檢查）、`operation.creates`，Rule 的錨點是 `anchor.operation`，運算式讀 Lifecycle 狀態是 `expression.state`；結果是元素（種類 `outcome`），錨點和效果的 `outcome` 指到同一個操作的結果，由 validate 檢查。錨點清單是集合，只換順序不算修改；結果的順序有意義（合成的優先順序）〔推得：D147、D254、D463〕。`params`、`changes`、`returns`、`events` 的順序見 §5〔共識：D516〕。結果的 `choices` 是 `operation.choices`，也是集合〔推得：D516、D524〕。`whenUnavailable` 是同一個資源裡的引用，寫入時檢查（A 級，D489 (3)）。
    - `returns`〔推得：D515〕：關係名稱是 `operation.returns`。

- **Rule~~、Clause~~ 之間的文字引用**：
  - 現況〔背景〕：前一份評估在 dogfood 規格裡數到約 40 處 statement 直接寫另一條 Rule 的 UUID。這些引用沒有被解析，目標刪掉或軟刪除時沒有人知道，Impact 也算不到。
  - ~~statement 裡用 `{{ref:<內部 ID>}}` 標記引用〔共識：D243〕。~~ 2026-12-07 由 D324 修訂成下一條。
  - **statement 存成片段陣列**〔共識：D324〕：文字片段和引用節點，不用字串裡的標記。讀取回傳片段陣列和顯示用的字串，顯示規則照下面的 D258；文字片段裡出現像內部 ID 的字串時產生提示；MCP 可以接受字串再轉換成片段，解析只在輸入邊界，不進儲存格式。下面關於標記、跳脫和近似標記的規則（D259、D272、D273）不再適用。
    - ~~片段的形狀、引用目標可以是哪些種類（例如能不能指向名詞）、MCP 接受的字串寫法、大綱和搜尋怎麼比對，由基礎重構的設計（F-00）定案〔待討論〕。~~ 2026-12-08 照 F-00 設計提案 §3.2–§3.4 定下如下。
    - **片段的形狀**〔推得：D324〕：每個片段是只有一個欄位的物件，`{ text }` 或 `{ ref: <內部 ID> }`。寫入時相鄰的文字片段合併、空字串的文字片段拿掉；至少要有一段去掉空白後不是空的文字。一段 statement 最多 100 個不同的引用。
      - **數值片段和純文字片段**〔共識：D413〕：Rule 的 statement 多一種數值片段，標出有意義的數值（例如 `10,000`、`2 秒`、`30%`）；另有一種標示，把刻意不是數值的數字（例如 `§7.4`、`D405`、`第 3 點`）標成「只是文字」。
        - 形狀〔推得：D324、D413〕：數值片段是 `{ number: <原文> }`，「只是文字」的標示做成純文字片段 `{ plain: <原文> }`。用途見 [11](../domains/11-semantic-spec.md) §6「正規化覆蓋率」；實作在 W-08（[plan/phase-1](../../plan/phase-1.md)），在那之前 statement 只有文字片段和引用片段。
        - 名稱不用 `value`：Scenario 步驟的值的佔位已經是 `{ value: <欄 ID> }`，字串寫法是 `{{value:<欄的名稱>}}`（11 §2）；同一個名稱在兩個位置有兩種意思，讀片段陣列的地方就要看位置才知道怎麼解讀〔推得：D324、D413〕。
        - 純文字片段是另一種片段，不是文字片段上的旗標：片段只有一個欄位（上一條），旗標還要讓相鄰文字片段的合併多一條例外〔推得：D324、D413〕。
        - 兩種片段都只存作者寫的原文，不存解析出來的數值或單位〔推得：D261、D359、D413〕：statement 是摘要，結構化內容才是權威（D261）；statement 裡的「秒」「元」對不到名詞型別的單位（單位名稱是作者自訂的開放詞彙，D359）；和 Predicate 比對時才從原文取數值（11 §6），比對的規則之後可以改，不動存放的格式。
        - 原文去掉前後的空白之後不能是空的，也不能有換行字元：數值和引用是一行裡的一段。不要求含阿拉伯數字，「一萬」也可以標成數值片段。不和相鄰的片段合併，順序就是句子的順序〔推得：D324、D413〕。
        - 只有 Rule 的 statement 可以有這兩種片段；名詞的 `definition`、Scenario 的步驟、決策表的 `why` 寫在片段陣列裡是寫入拒絕〔推得：D413〕：正規化覆蓋率只算 Rule（11 §6），和值的佔位只在 Scenario 的步驟相同（11 §2）。之後別的位置需要時再放寬，是相容的擴充。
        - 「至少要有一段不是空的文字」只算文字片段：和引用一樣，只有數值片段或純文字片段的 statement 不是一句話〔推得：D324、D413〕。
        - Workspace 的 `schemaVersion` 照舊是 1，不寫升級程式：既有的檔案沒有這兩種片段，照舊合法〔推得：D112、D413〕。
    - **引用目標**〔推得：D280、D321、D324〕：Rule 和名詞。名詞要能引用：D280 讓定義類 Rule 可以被引用，D321 把定義移到名詞之後，不允許引用名詞就失去這個能力。Feature、Lifecycle 元素和公式不開放：Feature 是容器，Lifecycle 的關係由錨點表達，公式在 Rule 裡，引用那條 Rule 即可（D261）。種類不對、不存在擋 merge，已軟刪除只警告（§4）。
    - **顯示**〔推得：D258、D324〕：Rule 的引用顯示目標 statement 顯示字串的第一行（截短，裡面的 Rule 引用顯示成「…」，名詞照樣顯示 title）；名詞的引用顯示名詞的 `title`。讀取回傳片段陣列和顯示字串；輸出的引用片段另外帶 `kind`、`key`（名詞）、`display`、`status`，原樣送回時這些欄位被忽略。
      - 顯示字串不帶狀態的字樣，狀態只在引用片段的 `status`（上面的旗標），由 Workbench 翻譯；目標存在但種類不對時（validate 會報 error），`kind` 是它實際的種類，顯示它的 title，沒有 title 時顯示 ID〔推得：D258〕。
      - 數值片段和純文字片段在顯示字串裡就是原文，不加標記；被引用時的第一行（D258）也照原文。讀取的片段陣列照存放的原樣，不加輸出欄位，原樣送回時不變。所以標不標示，顯示字串都相同〔推得：D258、D324、D413〕。Workbench 怎麼標出數值片段是實作細節。
    - **MCP 的字串寫法**〔共識：D342〕：字串裡的 `{{ref:<X>}}` 換成引用片段，`<X>` 可以是內部 ID、同一批的 `tmp:` 代號或名詞的 `key`（只解析沒刪除的名詞）。字串沒有跳脫：要寫字面的 `{{ref:`，就送片段陣列。看起來像標記但不完全符合的寫法照文字存，另外帶一則提示，不拒絕。
      - **`key` 的寫法和解析**〔推得：D250、D324、D341、D342〕：`<X>` 是 ASCII 英文字母開頭、只有英文字母和數字的名稱時是名詞的 `key`，比對和名稱空間相同，不分大小寫（D341）。解析看整批套用之後的狀態，和寫入時的名稱檢查相同：同一批建立或改名的名詞也算，不論操作的先後。找不到沒刪除的名詞（包括只有已刪除的名詞用這個名稱）、同名的沒刪除的名詞超過一個，或那個名稱不是名詞時，整批拒絕：和 24 §1「引用了這一批沒有定義的代號時整批拒絕」相同，沒有 ID 就存不成引用片段，照文字存會讓引用默默失去追蹤，也不能替呼叫端挑一個。
      - **哪些算近似的寫法**〔推得：D342〕：`{{ref:` 後面不是三種目標之一（例如 `{{ref:Order-1}}`、`{{ref:}}`、全形的英文字母），或沒有接著 `}}`；大小寫不同（`{{REF:`）、中間有空白或零寬字元、全形的冒號或大括號的開頭。標記裡不能有大括號，所以巢狀的 `{{ref:{{ref:<ID>}}}}` 裡面那個是引用，外面多出來的是文字並附提示。
      - 片段陣列的引用片段 `ref` 寫內部 ID 或同一批的 `tmp:` 代號（24 §1），不寫 `key`：片段的 `ref` 是內部 ID，用名稱引用要寫成字串〔推得：D250、D324〕。
      - **提示**〔推得：D276、D324、D342〕：近似的寫法附在寫入回應的診斷（`semantic.text_looks_like_ref`）；文字片段裡像內部 ID 的字串（8-4-4-4-12 個十六進位數字，不分大小寫和版本）由 validate 回報（`semantic.text_looks_like_id`），寫入回應的驗證結果也帶。兩者都是建議性診斷，種類是資訊，不屬於 D276 的四種，不擋寫入和 merge。
      - **數值和純文字的標記**〔推得：D342、D413〕：Rule 的 statement 寫成字串時，`{{number:<原文>}}` 換成數值片段，`{{plain:<原文>}}` 換成純文字片段。原文不含大括號和換行，去掉前後的空白之後不是空的；長度上限沿用 `{{ref:` 的實作上限。照 D342 沒有跳脫；近似但不合法的寫法（大小寫不同、中間有空白或零寬字元、全形的冒號或大括號、沒有收尾的 `}}`、原文是空的）照文字存並附提示，和 `{{ref:` 相同。
        - 不能有這兩種片段的位置（名詞的 `definition`、Scenario 的步驟、決策表的 `why`），寫了合法的 `{{number:…}}`、`{{plain:…}}` 也照文字存並附提示，不拒絕：照文字存不會讓任何引用失去追蹤，和找不到名詞 `key` 時整批拒絕的理由不同〔推得：D342、D413〕。
        - 標記裡的原文照寫的存，前後的空白也留著（`{{number: 2 秒 }}` 存成 `{ number: " 2 秒 " }`）：顯示字串才會和標示前相同。這幾種照文字存的提示都用 `semantic.text_looks_like_ref`，訊息說明是哪一種標記〔推得：D342、D413；W-08 實作〕。
        - statement 裡的 `{{value:…}}` 照文字存並附提示，提示說數值要寫 `{{number:…}}`：`{{value:` 是 Scenario 步驟的值的佔位，在 statement 裡容易寫錯〔推得：D342、D413〕。
    - **大綱和搜尋**〔推得：D324〕：回傳顯示字串，不回傳片段陣列；搜尋比對文字片段，也比對引用目標的顯示文字，不分大小寫。D272 回傳原文是因為換成顯示文字要另外讀目標；現在大綱和搜尋本來就讀了全部的 Rule 和名詞，顯示文字在同一次讀取裡算，不逐一另外讀目標，而且沒有標記可以回傳了（D324 修訂 D272）。數值片段和純文字片段照原文比對（上面「顯示」），搜尋 `10,000` 照樣找得到標成數值的 10,000〔推得：D324、D413〕。
    - 名詞的 `definition` 用同一種片段陣列（[11](../domains/11-semantic-spec.md) §2「名詞」）；Scenario 的步驟也是片段陣列，但只能引用名詞（[11](../domains/11-semantic-spec.md) §2「內部模型和 Gherkin 分開」）〔推得：D324、D331〕。
  - ~~寫入工具把標記解析出來，當成結構性引用存放和檢查。~~這不是新的關係：它不表達跨區塊的語意，只是內容的一部分（D95 對結構性引用的定義）〔共識：D250〕。2026-12-07 由 D324 修訂：儲存片段陣列，MCP 寫入時把字串的標記換成片段（D342）。
  - ~~讀取工具和 Workbench 把標記換成目標的 title 和連結；目標已軟刪除時照樣顯示，並加上標示〔共識：D250〕。~~ D324 之後讀取照樣附上目標的顯示文字和連結，已軟刪除的目標加上標示〔推得：D250、D324〕。
    - ~~只有讀取單一節點和 Workbench 把標記換成顯示文字；大綱和搜尋回傳原始的 statement，因為它們是用來找節點的〔共識：D272〕。~~ D324 修訂：沒有標記要替換。
    - ~~「title」用目標 statement 的第一行，截短，裡面的引用不再展開〔共識：D258〕；目標不存在時顯示 ID 並標成「不存在」〔推得：D250、D258〕。讀取回應保留原始標記，供寫回使用。~~ 顯示文字的規則（目標 statement 的第一行、截短、裡面的引用不再展開、目標不存在時顯示 ID 並標成「不存在」）照 D258 保留，用在片段的顯示〔共識：D258、D324〕。
    - API 回傳的狀態標示可以是英文的旗標（`missing`、`deleted`），由 Workbench 翻成「不存在」「已刪除」〔推得：D258〕。
  - ~~`\{{ref:` 表示字面文字；其他以 `{{ref:` 開頭但格式不對的標記，在寫入時拒絕〔共識：D259〕。~~
    - ~~跳脫的細節〔共識：D273〕：只有緊接在 `{{ref:` 前面的反斜線有特殊意義。數量是奇數時，最後一個反斜線跳脫這個標記，標記是字面文字；數量是偶數 2n 時，標記是真的引用，顯示成 n 個反斜線。所以 `\{{ref:` 是字面文字，要在真的引用前面放一個字面的反斜線，寫成 `\\{{ref:<id>}}`。~~
    - ~~很像標記的寫法也在寫入時拒絕〔共識：D273〕，理由和 D259 相同：不讓打錯的引用默默失去追蹤。包括大小寫不同（`{{REF:`）、裡面有空白（`{{ ref:`）、全形冒號（`{{ref：`）或全形大括號（`｛｛ref:`）、大括號和 `ref` 之間有零寬字元。真的要寫字面文字時，用同樣的反斜線規則跳脫。~~ 2026-12-07 由 D324 拿掉上面三條：片段陣列沒有跳脫的問題，近似標記不可能出現〔共識：D324〕。
  - Impact 暫時照 D147：被引用的 Rule~~、Clause~~ 改了，引用它的一方受影響（§5）〔共識：D243〕。
- 引用 Lifecycle 內部元素（事件、狀態、member）的結構性引用，目標分兩層解析：Lifecycle 本身，和裡面的名稱（D323 之後是元素的 ID〔推得：D250、D323〕）。Lifecycle 存在但名稱不存在，算「目標根本不存在」；Lifecycle 已軟刪除，算「目標已被軟刪除」（§4）〔共識：D250〕。
- 錨點是結構性引用，原則上照上表「不參與覆蓋率計算」〔推得：D95、D264〕。
- ~~**例外**〔D242〕：錨定在轉換上的 permission、invariant Rule，以及錨定在狀態上的 invariant Rule（D248），可以由衍生路徑示範，顯示成「衍生」~~：2026-12-03 依 D264 改成下一條。
- **例外**〔共識：D264〕：G2 的測試依據覆蓋承認 invariant 錨點當驗證依據：錨點所在的 Lifecycle 檢查通過時算；和 merifold assertion 的精確連結照 D261 的時機決定，在那之前只對錨定在狀態或事件上的 invariant Rule，描述成「衍生路徑的證據」（見 [11](../domains/11-semantic-spec.md) §6）。permission Rule 不再算，錨定的事件可達只顯示「事件可達」。上表「不參與覆蓋率計算」在這個情況有例外。
  - 錨在名詞上的 `shape` 錨點也是例外：指到的欄位都存在時算「形狀」的依據（[11](../domains/11-semantic-spec.md) §6「形狀的錨點」）〔推得：D264、D496〕。
  - 通過檢查器的決策表也是一種驗證依據（D264），但決策表是 Rule~~、Clause~~ 本身的內容，不是結構性引用，所以不是這一點的例外〔推得：D95、D264〕。
- 檢查標示（[11](../domains/11-semantic-spec.md) §6）也用到錨點、`eventPath` 和決策表，但它不影響覆蓋算不算通過，所以不是這一點的例外〔共識：D250、D265〕。
- **交接的展開**〔共識：D250〕：上表說關聯「作為交接的展開規則」，但結構性引用也能帶進交接內容，例如範例資料（`fixtures[]`，D93）。第 1 階段新增的結構性引用怎麼展開，見 [18](../domains/18-handoff.md) §2.1。

## 3. 關係詞彙〔共識：D95〕

| 關係 | 來源 → 目標 | 存放位置 | 語意 |
| --- | --- | --- | --- |
| `motivates` | Story → Feature | Story | 沿用 spec-tool |
| `demonstrates` | Scenario → Rule、~~Clause、~~Feature~~、Contract~~ | Scenario | 沿用 spec-tool；D336 之後目標是 Rule、Feature |
| `constrains` | ~~Contract／Clause → Feature／Rule~~ Rule → Feature、Rule | ~~Contract／Clause~~ Rule | 沿用 spec-tool；D336 之後從 Rule 出發，表示除了所屬的 Feature 也約束這些地方，不能指向自己的 Feature |
| `realizes` | View／Variant／Flow → Rule、~~Clause、~~Feature | View、Flow | 這個 UI 實現了該行為義務；View 上的 `realizes` 可以限定在某些 Variant 或 widget（D104） |
| `illustrates` | Flow → Scenario | Flow | 這條 Flow 是該 Scenario 的互動版本 |
| ~~`invokes`~~ | Flow 轉場、View 動作 → API operation | View、Flow | ~~這個操作會呼叫該 API（選用）；目標用通用的「文件內部 ID 加 operation」引用（D80）~~ 2026-12-18 由 D463 修訂：拿掉，改由轉場、View 動作的 `operation` → 語意操作 → 實現它的 API operation 推出來 |
| ~~`governedBy`~~ | Rule~~、Clause~~ → API operation | Rule~~、Clause~~ | ~~這條規範約束該 API 的行為~~ 2026-12-18 由 D463 修訂：拿掉，Rule 錨在語意操作上，API operation 指向它實現的語意操作 |
| `derivedFrom` | 資源 → 主題、草圖、View | 來源資源 | 來源和理由（D63）；大改正式 View 時，新草圖指向原本的 View（D94） |
| `verifies` | 測試案例 → Rule、~~Clause、~~Scenario | 測試案例 | 這個測試案例驗證該行為義務（D92，見 [19](../domains/19-test-cases.md)） |
| （衍生） | View → Widget 類型、i18n key、Asset | 不存，從 IR 計算 | 由 IR 決定 |

~~這九種之外~~這七種之外（2026-12-18 由 D463 修訂：拿掉 `invokes`、`governedBy`）不再新增，除非有新的跨區塊語意無法用既有的關係表達〔共識：D463〕。引用範例資料是結構性引用，不是關聯（§2）。

## 4. 驗證〔共識：D95、D110、D165〕

- **問題的分級**〔共識：D472〕：級別由問題的性質決定，不由在哪裡看到、閉包在哪裡決定。細節、例子和現有不一致的處理見 [research/modeling-extension](../research/modeling-extension.md) §13。

  | 級 | 性質 | 寫入 | merge | G2 | 豁免 |
  | --- | --- | --- | --- | --- | --- |
  | A 無法存放 | 形狀、字面值、`key` 解析不到 ID、存放的大小上限；同一個資源內部的結構錯誤（裡面的重複、欄位組合不允許、引用同一個資源裡不存在的元素）；這次寫入新加、會讓 Workspace 名稱空間的名稱解析不唯一的重複 | 拒絕 | 擋（繞過服務寫進 Git 的檔案） | 擋 | 不能 |
  | B 資料不一致 | 目標不存在、種類不對、型別、單位、循環（即使在同一個資源裡）、兩個變更集各自加、merge 時才出現的名稱空間重複、值不符合型別、型別定義自己矛盾、例子列缺欄位要的值等 | 不擋，回應附診斷 | 擋 | 擋 | 不能 |
  | C 已知矛盾 | 規格各處都寫得對，但互相衝突，或例子和模型算的不符 | 不擋，回應附診斷 | 擋這個 merge 新造成的 | 擋 | 可以 |
  | D 未完成、檢查沒有完成 | 還缺東西，或檢查器沒有檢查完 | 不擋 | 不擋 | 建議 | 不需要 |
  | E 覆蓋缺口 | 測試依據、UI 需求、UI 的結果和狀態、D455 的目標、其他 Locale、正式證據過期或從來沒有擷取過（D549） | 不擋 | 不擋 | 預設不擋，每一種都可以由 Workspace 設定改成擋 | `accept_as_evidence` 等 |
  | F 交付條件 | 引用已軟刪除的目標、範圍內 Flow 連到草圖、正式 View 直接寫文字 | 不擋 | 不擋（軟刪除照 D110 警告） | 在交接範圍內擋 | 不能 |
  | 資訊 | 不是問題，只是讓人知道 | 不擋 | 不擋 | 不列 | — |

  - 「新造成的」是 merge 結果有、目標分支 merge 前沒有，用診斷碼、節點和位置比對，不比訊息；22 §3 的四種 merge 都照這一條〔共識：D472〕。位置上沒有的，把反例拿到目標分支重放，那裡也不成立就不是新的（[11](../domains/11-semantic-spec.md) §6）；那裡算完了、只是分不出反例走不走得到時算新的〔共識：D527〕；那裡檢查到的輸入太少（D526）、但沒有反例時，也算查完了〔共識：D529〕；~~抽樣找到的反例只擋 G2~~抽樣找到的反例和證明找到的一樣擋〔共識：D505〕。
  - 寫入的回應照舊附上所有級別的診斷；分級只決定擋不擋、在哪裡擋〔共識：D472〕。
  - 資訊不列進 G2，正規化提示（D402）和探索性 assertion 的 FAIL（D277）兩種例外照舊列 `advisory`〔共識：D472〕。~~顯示提示（`keyScenarios`、`chapter`、`decisionTableExample`）的引用問題一律是 warning；~~顯示提示引用別的資源（`keyScenarios`、`chapter`）時，目標不存在或種類不對一律是 warning；引用同一個資源裡的元素（`decisionTableExample` 指向同一張表的規則）照 A 級；同一個清單裡重複照舊是 A 級〔共識：D472〕。
  - D265 的四種診斷對應：未完成和檢查沒有完成是 D，已知矛盾是 C，覆蓋缺口是 E（[11](../domains/11-semantic-spec.md) §7.4）〔推得：D265、D472〕。
  - 現況〔實作：#288〕（建模擴充第 0 步）：語意節點的寫入只跑 A 級的檢查，B 級由 validate 報 error（全部檢查減掉 A 級檢查的差）。資源實際上已刪除時，它的 B 級問題一律只警告，不擋 merge 和 G2，復原後回到 error（D483 (1)）。從寫入拿掉的有：關係目標的種類不對（validate 的 `validation.target_kind`）、`constrains` 指向自己的 `parent` 或自己（`semantic.constrains_own_parent`、`semantic.constrains_self`）、`guards[].event` 寫成 ID 時不是 condition 錨點的事件（寫成 key 時照 [11](../domains/11-semantic-spec.md) §7.3 在 condition 錨點的事件裡找，找不到照舊是 A 級、整批拒絕）、例子表的欄寫成 ID 時來源的種類不對（例如輸入欄指向公式；寫成名稱時照 11 §7.3 解析，輸入欄的名稱解析不到公式，照舊整批拒絕）、同一條 Rule 裡的型別、單位、循環和性質的錯誤、名詞的型別定義自己矛盾（包括範圍不在 `scale` 的格點上）、決策表的值不合型別、例子列缺欄位要的值、FSM 沒用到的事件（改成 D 級的 `lifecycle.unused_event`）。同一條 Rule 裡編譯的工作量用完改報 `expression.limit`（D）。變更集 merge（包括合併變更集）和分支合併擋新的已知矛盾（`merge.new_contradiction`、`branch_merge.new_contradiction`，後面列出還沒豁免的每一筆）：和目標分支 merge 前的全部診斷逐筆比，比對鍵沿用 D459 的那一組（級別、診斷碼、檔案、位置、節點、目標；D482 記下的推得），位置裡例子表的列索引換成列 ID 再比，診斷本身的位置不變（D483 (2)；`validate_change_set` 和交接 `readiness` 的 `preExisting` 也這樣比；2026-12-22〔實作：#299〕起錨點另外換成錨點內容的 digest、操作的結果換成結果 ID，見 [11](../domains/11-semantic-spec.md) §7.4「結論衝突的比對」）；任一邊有一次 validate 共用的預算用完、沒查完的例子表（`example.evaluation_incomplete` 帶 `example.budgetExhausted`），那張表上的矛盾不算新造成的，只擋 G2（D483 (3)）；同一個診斷碼來自每一列決定性的上限（`maxListItems`、編譯和求值的上限）時兩邊算出來相同，照樣比。兩邊的驗證結果依衍生索引快取，和 `validate_change_set`、交接、豁免共用（22 §3）；豁免看錨在那些節點上、算進這次 merge 的留言串的 `waive` Decision，在 merge 的結果上判斷效力。算進來的留言串是在長期分支內容上開的、屬於這個變更集的，以及屬於已經 merge、而且這次 merge 的結果包含那次 merge 的變更集的（D394、D482 (4)：變更集 merge 看變更集的 head，合併變更集另外看它 pin 的來源分支 commit（head 重放在目的分支上，歷史裡沒有來源分支），分支合併看目的分支和來源分支；commit 不在 clone 裡或 git 答不出來時不算）。覆蓋缺口的設定見 [20](20-storage-identity.md) §2 的現況。Lifecycle 寫入回應的 assertion 診斷改用和 validate 相同的 guard 抽象結論；只有某條沒刪除的 Rule 用帶 `guards` 的決策表錨定在這批的 Lifecycle 上時才建整份索引。Gherkin 匯出照分級：只因 A 級和 [11](../domains/11-semantic-spec.md) §2 寫明的例子列缺值（列缺少輸入欄的值、步驟的值佔位指向的預期欄有列沒寫）拒絕，其他 B 級（例如同一條 Rule 裡的單位錯誤）不擋匯出。
- **確定性的結構檢查**：目標存在、種類符合關係的允許範圍、沒有重複。
  - 兩種情況都產生診斷，不擋寫入〔共識：D110〕（2026-12-18 由 D472 補充：目標根本不存在是 B 級，目標已被軟刪除是 F 級）：

    | 情況 | merge | G2 |
    | --- | --- | --- |
    | 目標根本不存在（解析不到任何資源，代表有人繞過工具改檔案或有 bug） | 擋 | 擋 |
    | 目標已被軟刪除（例如變更集 A 刪除 X，變更集 B 同時新增指向 X 的引用，D58） | 只警告 | 在交接範圍內就擋 |

  - 結構性引用（§2）套用同樣的規則。結構性引用的目標種類不對（例如 Scenario 的範例資料引用指向 Rule）也照這張表處理：寫入成功，validate 回報 error 擋 merge〔推得：D110、D250〕。
  - 來源節點本身已軟刪除時，它持有的引用指向不存在的目標只警告，不擋 merge；來源復原後照上表檢查〔共識：D257〕。已刪除來源持有的其他引用問題（種類不對、Lifecycle 名稱不存在）也一樣只警告〔推得：D257〕。
  - ~~種類不對的關係：寫入時只拒絕新加的（[11](../domains/11-semantic-spec.md) §2），既有的照 [20](20-storage-identity.md) §7「關係合法」和 [22](22-access-approval.md) §3 的圖完整性擋 merge〔推得：D110、D250〕。~~ 2026-12-18 由 D472 修訂：種類不對的關係是 B 級，新加的也不擋寫入，照 [20](20-storage-identity.md) §7「關係合法」和 [22](22-access-approval.md) §3 的圖完整性擋 merge；同一個資源裡重複的關係是 A 級，寫入時拒絕〔共識：D472〕。
  - ~~目標分支上存在的資源檔，在 merge 結果裡整個不見（不是軟刪除，例如繞過服務直接刪檔）時擋 merge，和內嵌節點 ID 一樣（D58、D252）〔推得：D58、D252〕。Asset 的資料夾 `assets/<id>/` 也算資源；讀不懂的檔案算存在，但本身是 error。內嵌節點 ID「仍然存在」指仍是 Rule 或 Clause（兩者互轉可以），變成其他種類的節點算不見；資源也一樣，同一個 ID 換成另一種資源（例如 Story 檔刪掉、同 ID 的 Feature 檔出現）算不見，因為 ID 由工具配發、種類不會改變（D134）。~~ 2026-12-07 D321 之後改成下一條。
  - 目標分支上存在的資源檔，在 merge 結果裡整個不見（不是軟刪除，例如繞過服務直接刪檔）時擋 merge（D58）。D321 之後 Rule、Clause 是自己的資源檔，原本內嵌節點 ID 的檢查併進這一條〔共識：D321〕。Asset 的資料夾 `assets/<id>/` 也算資源；讀不懂的檔案算存在，但本身是 error。同一個 ID 換成另一種資源（例如 Story 檔刪掉、同 ID 的 Feature 檔出現）算不見，因為 ID 由工具配發、種類不會改變（D134）；~~Rule 和 Clause 互轉（換 `parent`）不算不見〔推得：D58、D134、D321〕。~~ Rule 換 `parent`（搬移）不算不見〔推得：D58、D134、D321、D336〕。
  - Workspace 的語意資料夾和 `assets/` 底下不符合版面的檔案，validate 回報 error、擋 merge（merge 結果要通過全部驗證，[22](22-access-approval.md) §3）〔推得：D250、22 §3〕。範圍是語意集合資料夾，以及其他登記的集合資料夾（例如範例資料的 `fixtures/`），裡面不是 `<集合>/<UUIDv7>.json` 的任何項目；集合資料夾本身變成一般檔案或符號連結也算（README、`.gitkeep`、子資料夾、符號連結、gitlink 都算），和 `assets/` 底下不是 `<UUIDv7>/asset.json`、`<UUIDv7>/content` 的項目。
  - 繞過服務的內容可能很大或很深：單檔大小、巢狀深度和一次驗證的總量都有上限，數值在實作時決定；超過上限的檔案回報成讀不懂的 error，驗證本身不能因此崩潰或耗盡記憶體（fail closed，[22](22-access-approval.md) §3）〔推得：D250、22 §3〕。
  - merge 的驗證看整個結果：目標分支上本來就有的 error 也會擋住這次 merge，和 Workspace 設定一致（[22](22-access-approval.md) §3「merge 結果要通過全部驗證」）〔推得：D250、22 §3〕。
- **語意一致性**：由 Agent 審查，結果標為 review finding，不算驗證結果。

## 5. Semantic Diff 和 Change Impact〔共識：見各條〕

- 擴充 P1 的「Changes since Git base」〔已接受：#491 P1〕：語意檔案、View、Flow、OpenAPI、Design System 都用語意層級呈現差異。
- **Impact**〔共識：D95、D165〕：從變更的資源出發，沿衍生索引列出受影響的關聯和結構性引用的另一端。
  - **以應用或服務為範圍**〔共識：D475〕：2026-12-19 起，Impact 的範圍可以是應用（第 2 階段）或 API 的服務（第 4 階段），範圍照 [18](../domains/18-handoff.md) §2 第 0 步從應用的 View、Flow 或服務的 API operation 推出來，不另外記錄。
- **誰算受影響**〔共識：D147〕：
  - 原則是「引用被改資源的一方受影響」。例如改了 Rule，用 `realizes`、`demonstrates`、`verifies` 指向它的 View、Flow、Scenario、測試案例受影響；改了 API operation，~~`invokes` 它的 View、Flow 受影響~~（2026-12-18 由 D463 修訂：見下一條）；改了 widget、範例資料或 Asset，用到它的資源受影響（Asset 見 D154）。
  - ~~`governedBy` 兩個方向都算：Rule 改了，後端也要知道。~~ 2026-12-18 由 D463 修訂：錨在操作上的 Rule 改了，引用這個操作的 API operation、轉場、View 的動作、Variant 受影響；API operation 改了，錨在它實現的操作上的 Rule 也受影響〔共識：D463〕。操作的 `params`、結果、`changes`、`events`、`creates`、`code` 改了，是值的語意改變（下面「值的語意改變沿依賴遞移」）〔推得：D330、D463〕。
    - 結果的 `returns` 改了也是值的語意改變〔推得：D515、D463〕。`choices`（包括 `fresh`）也是；`choice` Rule 或它的 Predicate 改了，錨在同一個結果上的 `effect`、`invariant` 受影響，因為證明拿它當前提〔推得：D495、D524〕。
    - 操作的清單只換順序〔共識：D516〕：`params`、`changes`、`returns` 是集合，只換順序不算修改。`events` 裡不同 Lifecycle 的事件之間沒有先後，換了不算；同一份 Lifecycle 的事件先後有意義，換了就是修改。例如把 `changes: [庫存, 訂單]` 改寫成 `[訂單, 庫存]`，引用這個操作的 Rule 不會被標成受影響。
      - 語意 diff、Impact、值的語意改變、交接是否過期、Decision 的綁定用同一個正規化〔推得：D516、D247〕。`whenUnavailable` 跟著它的事件，結果的順序照舊有意義。存的內容照作者寫的順序，不重排。
      - 比對「原本就有的診斷」時，這些清單裡的位置換成它指的名詞或事件，換順序不會讓同一筆診斷變成新的〔推得：D483 (2)、D516〕。
      - 上線後 digest 的算法改變，既有的交接可能顯示一次過期〔共識：D516〕。綁定操作 digest 的 Decision 也可能因此失效一次，要重新記錄〔推得：D329、D516〕。清單原本就照比對的順序寫的操作，digest 不變。
  - 不算：`derivedFrom`（只記來源）；主題和草圖（不是權威內容）。
  - 只改 `notes` 不讓引用方受影響；只調整 Rule~~ 或 Clause~~ 的順序也不算〔共識：D254〕（D321 之後是只改 `rank`〔共識：D321〕）；只改節點的 `derivedFrom`（來源主題）也不算〔共識：D271〕；其他任何修改都算，改動者不能宣告「不影響下游」。
  - 細節〔推得：D147、D247、D254、D271〕：比對的單位是節點（D247），所以 Rule 搬到另一個 Feature、內容不變時不算修改（~~D321 之後搬移是改 `parent`，算不算修改由 F-00 確認〔待討論〕~~ D321 之後搬移是改 `parent`，照樣不算修改；交接的範圍成員因此改變，要由交接另外比對展開的節點清單〔推得：D147、D247、D321〕）；~~Rule 和 Clause 互轉算修改（種類變了）~~ D336 之後沒有互轉。關係目標的清單是集合，只換順序不算修改。Asset 只改名稱算修改（排除的只有 notes、順序和 `derivedFrom`）。已軟刪除的引用方照樣列出並標明；引用方以變更集 head 的內容為準。Feature 裡新增、刪掉或搬走 Rule，不算 Feature 本身修改（Rule 是獨立的節點）。~~`governedBy` 被拿掉、或持有它的一方被刪掉時，原本的目標也算受影響（兩個方向都要知道）。~~（2026-12-18 由 D463 拿掉 `governedBy`）
  - 顯示提示（`keyScenarios`、`decisionTableExample`；D440、D460）比照 `notes`，只改它不讓引用方受影響；語意 diff 在 `hintsChanged` 列出改了哪幾個，`notesChanged` 只看備註〔共識：D534〕。
  - D149「這個變更集也改到它」照核准規則判斷：只改 notes、顯示提示~~、順序~~（2026-12-08 由 D346 修訂）或 `derivedFrom` 也算改到（檔案改了，要核准，D254、D271）。
    - 只改 Rule 的 `rank`（包括工具機械地重新配發同值的鍵）不算「這個變更集也改到它」：`rank` 由工具配發，呼叫端只說位置，改了 `rank` 不代表作者看過、調整過那條 Rule，受影響的一方照常要開影響確認串；檔案改了照樣要核准〔共識：D346〕。搬到另一個 Feature 照樣算改到。
  - Rule 的 `parent` 不算 Impact 的關係：只改 Feature 自己的欄位時，它的 Rule 和 Rule 的引用方不受影響（引用 Feature 本身的一方照常受影響）；Feature 軟刪除或復原時，它的 Rule 透過「實際上已刪除」（[11](../domains/11-semantic-spec.md) §2）在 diff 裡算刪除或復原〔推得：D247、D321〕。
  - D152「自上次確認以來」只看這個變更集自己的修改：中間同步帶進來的目標分支修改不算〔推得：D147、D149、D152〕。
  - Lifecycle 在交接 `pinned.resources` 用 [18](../domains/18-handoff.md) §2.1 只算 `model` 的 digest（D323 之後是行為投影的 digest〔推得：D281、D323〕）；Impact 照 D147 看整個檔案（只排除 notes 和 `derivedFrom`，D271），所以只改說明會讓引用方受影響，但不會讓交接過期（D323 之後說明寫在元素上，不在外殼〔推得：D147、D323〕）。
- **事先知道**〔共識：D147〕：變更集撰寫期間，Workbench 的變更集頁和 MCP 都能隨時查詢目前的 Impact。skill 教 Agent 改上游前先查 Impact，再決定一起修改下游，或開影響確認串（見 [27](27-review.md) §3.1）。
- **納入 Design System 的變更**〔共識：D95〕：例如新版本刪掉一個 widget，列出用到它的 View（從 IR 計算，見 [13](../domains/13-design-system.md) §6）。切換 Design System 版本時，指定它的 ~~Partition~~ 應用底下所有正式 View 都算受影響，因為從 manifest 看不出哪個 widget 的實作改了（D161）。~~Partition~~ 應用指定 Design System 和字典是結構性引用，照 D147 一樣算受影響：切換 Design System 版本或修改字典時，指定它的 ~~Partition~~ 應用算受影響，開 `config` 分類的影響確認串（D172）。2026-12-19 由 D475 修訂：Partition 改成應用。D475 修訂 D172 只換主詞，這串照舊用 `config` 分類〔推得：D172、D475〕；應用本身的寫入屬於哪個權限分類，跟著 [14](../domains/14-ui-spec.md) §2 的權限分類一起定（[13](../domains/13-design-system.md) §6）。結構性引用也一起納入，例如刪掉一份範例資料時，列出引用它的 Scenario 和 Variant。
- **值的語意改變沿依賴遞移**〔共識：D330〕：擴充 D147：名詞的型別、公式或 Predicate 的運算式和型別、決策表的規則改變時，依賴它的公式、Predicate、決策表、例子列和持有它們的節點都受影響；只改說明文字照 D147 只算直接引用；只改 `notes`、順序、`derivedFrom` 照舊不算。~~依賴圖怎麼算、例子列以列還是 Scenario 為單位，由 W-03 的設計定案〔待討論〕。~~ 2026-12-09 定下：
  - **建模擴充的邊**〔共識：D468〕：依賴圖多這些邊，值的語意改變照 D330 沿它們遞移，交接照 D362 遞移展開：名詞到它的 `definedBy`；引用方到 `{ output }`；`set` 名詞到它的 `of`；`ref` 欄位到它指向的 list 名詞；操作到它的 `params` 和結果 `changes` 列的名詞；錨在操作上的 Rule 到操作（[research/modeling-extension](../research/modeling-extension.md) §4.3）。
  - **依賴圖**〔推得：D330、D359〕：節點是名詞、公式、Predicate、決策表、例子列；邊來自編譯後的依賴（`getExpressionDependencies`）、決策表輸入欄的來源和輸出的名詞型別、例子表的欄、Scenario 的 `eventPath` 經過的 guard 所在的決策表（指向那個 Scenario 的每一列，列的 guard 檢查讀它，[11](../domains/11-semantic-spec.md) §2「例子表」，〔推得：D330、D357〕）、例子列給齊了全部輸入的決策表（指向那一列，不可能的組合的檢查讀它，〔推得：D330、D357、D380〕）、invariant 錨點的 Predicate、作者撰寫的性質的引用。整個 Workspace 一張圖，從衍生索引算，可以重建。值的語意改變包括：名詞的 `type`（包括單位）；公式或 Predicate 的運算式和型別；決策表的欄、輸出、規則、不可能的組合、hit policy、guard。只改 `key`、`title`、statement、理由是說明文字。
    - guard 和「給齊輸入」的決策表取改之前和改之後的聯集：新建、刪除、拿掉 guard 或改輸入欄的表，原本或之後讀它的列都受影響〔推得：D330、D357〕。
    - **受測的操作**〔推得：D330、D357、D463、D464、D490〕：帶例子表的 Scenario 的 `when` 指到操作時，列另外依賴那個操作、錨在它上面的 Rule 在這個操作上的錨點連到的 Predicate、condition 和 permission Rule 的決策表，以及 `effect` 的 `set` 引用的名詞和定義（結果的合成、after 和錨在操作上的 invariant 都讀它們）。錨在這個操作上的 Rule 在這個操作上的部分（錨點、`expression.effects`、決策表）改了，或這條 Rule 刪除、復原，測這個操作的每一列都受影響；改之前查（沒有 base）時，給的 Rule 錨在哪個操作上，測那個操作的列都受影響。現況〔實作：#296〕；只看幾個資源的驗證和交接沿新的結構性引用 `examples.operation`（帶例子表的 Scenario 的 `when` 的每個 ref）讀受測的操作和錨在它上面的 Rule。
      - 2026-12-21 補充 Lifecycle 的接合〔推得：D330、D357、D463 (4)、D493〕：列另外依賴受測的操作觸發或建立的 Lifecycle（事件可不可用、操作後的快照讀它）；`eventPath` 經過被操作觸發的事件時，列依賴觸發它的操作和錨在上面的 Rule（推出的 guard 讀它們），它們改了，路徑經過那個事件的列受影響。現況〔實作：#298〕。
    - **結論衝突的比對**〔推得：D330、D357、D464 (2)、D493 (2)、D494、D495〕：錨在一個操作上的 condition、permission Rule 和它們的決策表（結果的合成，[11](../domains/11-semantic-spec.md) §7.4「結論衝突的比對」的前提讀它們）、這個操作的結果觸發或建立的 Lifecycle（前提照它的可達快照判斷事件可不可用、換成哪個結果）、這些 Rule 讀到的決策表（遞移）的 Lifecycle 欄讀的 Lifecycle（前提裡的狀態只取可達的，可達狀態變了結論就可能變，和 Predicate 用 `{ state, in }` 讀同一個狀態時相同；2026-12-22，#299 第五輪 review），或同一個結果上的 `effect` Rule 改了（錨點、`expression.effects`、決策表和改之前不同，或沒有改之前的版本時是給的 Rule；它們讀的 Predicate、決策表和 `effect` 引用的值沿依賴被波及也算），錨在同一個操作、同一個結果上的 invariant 和 `effect` 的 Rule 受影響；合成或 Lifecycle 改了時這個操作的每個結果都算。`effect`、invariant 自己讀到的決策表有 Lifecycle 欄時，那份 Lifecycle 改了只影響讀它的那個結果、那條 invariant。被改的 Rule 自己不另外列。現況〔實作：#299〕：relation 是 `anchors.dependency`，位置是錨點。
    - **Scenario 共用的部分**〔推得：D327、D330、D354、D355、D357、D383〕：Scenario 的 `eventPath`（列的位置，D354、D355）、`demonstrates`（錨點的範圍，D327、D383）或例子表的欄（輸入欄、狀態欄、預期欄）改了，每一列的檢查都用它們，所以那個 Scenario 的每一列都受影響；和「`eventPath` 用的 Lifecycle 改了，每一列受影響」同一個道理。只換欄的順序、`demonstrates` 的順序不算（D254、D330）；只改標題或步驟文字也不在這裡。
      - 2026-12-21 補充〔推得：D330、D357、D490〕：D490 之後 `when` 的 ref 決定受測的操作，結果、after 和錨在操作上的 invariant 的檢查都讀它，所以改了 `when` 指到的操作（換成別的操作、多指或少指一個），每一列都受影響；只改步驟的文字、不改它指到的操作照舊不在這裡。現況〔實作：#296〕：共用的部分多受測的操作（`when` 的 ref 裡是操作的那些，當集合；改之前和改之後的 Workspace 都查）。
    - **invariant 錨點的 Predicate 的終點**〔共識：D383〕：Predicate 或它依賴的公式、名詞的值改變時，持有錨點的 Rule 和那個錨點範圍內的例子列（[11](../domains/11-semantic-spec.md) §6，D327、D355：落在錨定處的列，加上依 `demonstrates` 進來的列）受影響；新增、修改或拿掉錨點（包括改 `predicate`）時，改變前和改變後範圍內的列都受影響（取聯集）。範圍和一致性檢查用同一份判斷。
    - **作者撰寫的性質和錨點的 `assume` 的終點**〔推得：D330、D361、D368、D383〕：性質是終點，沒有東西依賴它；性質的 `assume`、`followUp`、`holds` 引用的名詞、公式、Predicate 或它們依賴的公式、名詞的值改變時，持有性質的 Rule 受影響（性質的證明、抽樣結果可能跟著變）。錨點的 `assume` 引用的名詞、公式、Predicate 或它們依賴的值改變時，持有錨點的 Rule 受影響；`assume` 只決定抽樣的樣本（D368），例子列的檢查不讀它，所以範圍內的例子列不因為 `assume` 的依賴受影響。
    - Lifecycle 的行為改變（行為投影的 digest 改變，或刪除狀態改變）時，`eventPath` 用那份 Lifecycle 的 Scenario 的每一列受影響：列共用的 `eventPath` 改了值；狀態欄引用那份 Lifecycle 的列受影響。只改 `key` 和用語照 D147 只讓直接引用的 Scenario 受影響〔推得：D323、D330、D339、D354、D357〕。
  - **以例子列為單位**〔共識：D357〕：Impact 列出受影響的列和它的 Scenario；D149、D152 以列判斷，這個變更集也改到的列算改到，同一個 Scenario 裡其他受影響的列照常要開影響確認串；交接的 `pinned.resources` 每一列一筆 digest；Review 可以錨定在列上；Scenario 本身的 digest 不含 `examples.rows`，含欄的清單。
  - 決策表的修改另外附 `compareDecisionTables` 的行為差異，只是附加資訊，不縮小受影響的範圍〔推得：D243、D326〕。
- **第 1 階段新增的引用怎麼算**〔推得：D147、D243〕：引用方受影響。改了 Rule，在 statement 裡引用它的 Rule~~、Clause~~ 受影響；改了 Lifecycle，錨定到它的 Rule~~、Clause~~ 受影響；改了名詞，在 statement、`definition` 或步驟裡引用它的一方受影響〔推得：D147、D324〕。
  - 決策表的條件和 Scenario 的 `eventPath` 也是結構性引用（§2），照同一個原則：改了 Lifecycle，引用它的決策表所在的 Rule~~、Clause~~，以及帶它 `eventPath` 的 Scenario 也受影響〔共識：D250〕。
- ~~**內嵌節點的粒度**〔共識：D247〕：Rule 內嵌在 Feature、Clause 內嵌在 Contract（[11](../domains/11-semantic-spec.md) §2），revision 是整個檔案一個。Impact、D149 的「這個變更集也改到它」、D152 的「上游又被修改」、Review 的錨點和交接的 pin 都以節點（Rule、Clause）為單位：比對檔案裡每個節點的內容，只有引用到改過的那個節點（或引用 Feature、Contract 本身，而它自己的欄位改了）的一方受影響；`pinned.resources` 除了檔案的 revision，另外記每個節點的 digest。~~ 2026-12-07 由 D321 修訂：每個 Rule、Clause 一個檔案，節點粒度就是資源粒度，`pinned.resources` 每個節點一筆〔共識：D321〕。
- **有模型時的行為差異**〔共識：D250〕：
  - 被改的資源是 Lifecycle 時，Impact 和影響確認串另外附上 merifold `compareBehavior` 的結果：可用事件和轉換的增減、一條走得到差異的見證路徑，以及哪些錨點落在有變化的事件或狀態上。新增 member、狀態或事件時，用 merifold 0.2.0 `compareBehavior` 的 `alignment: 'project'` 對齊比較（D234）：根的 id 和種類要相同，舊的形狀要包含在新的裡面；新版的觀察投影到舊版上，新增的名稱不顯示，刪掉的名稱算差異，只走舊版有的事件。它檢查的是保守擴充（舊的行為有沒有被改變），不是細化。試作的 C3（新增一個排序條件）這樣比較的結果是「相同」，68 個案例都沒變。
  - ~~改名時先對舊的 Config 套用同樣的 `renameConfig`，再比較（[11](../domains/11-semantic-spec.md) §7.6）。套用的依據是變更集資料庫裡的改名紀錄（Lifecycle ID、`renames`、改名前後的 `model` digest），依序套用；只看 git diff 分不出改名和「刪掉舊名稱、加上新名稱」〔共識：D287〕。測試路徑的影響用 `analyzeTestPlanImpact`，同樣接受 `alignment: 'project'` 和依事件效果的測試計畫。~~ 2026-12-07 由 D323 修訂：元素以 ID 對齊，改名只改 `key`，不需要先套用改名，也不需要改名紀錄；測試路徑的影響仍用 `analyzeTestPlanImpact`〔共識：D323〕。
  - 實作時的判讀（P1-24，2026-12-15）〔推得：D243、D250、D323〕：行為差異附在 `get_impact` 的 `lifecycles` 和影響確認的讀取（`get_impact_confirmations` 的 `lifecycles`）上，讀的時候算，不存進影響確認串、不進封存。每份改到的 Lifecycle 一筆，行為相同的也列（`same`），讓確認的人看得到「只改了字」。以元素 ID 對齊，所以只改 `key` 的結果是相同；刪掉一個元素、再加一個同 `key` 的新元素算差異。只有新增了名稱或形狀變大時才用 `alignment: 'project'`，其他用完全對齊；兩種都對不齊（例如刪掉 member）時回報無法比較和原因，不算相同。一邊沒有這份 Lifecycle、已軟刪除、編不過或模型檢查超過預算時回報沒有結果。錨點只看新版裡沒有軟刪除的 Rule，分成落在有變化的元素上和落在見證上（見證路徑的最後一個事件、走完之後前後不同的狀態）兩種。測試路徑的影響照 `analyzeTestPlanImpact` 逐步比整份觀察，所以經過「可用事件有變」的狀態的舊路徑都算有變；另外標出每條路徑在新版還走不走得完。超過檢查預算時回報沒有完成，不當成相同。
  - 目的是讓確認的人分得出改字和改行為：試作時觀察到，只看資源層級的 Impact，確認串可能變成例行公事。
  - 這只是附加資訊，不縮小受影響的範圍〔共識：D243〕：錨定到這個 Lifecycle 的 Rule~~、Clause~~ 都算受影響，不只是錨點落在有變化元素上的那些。
  - 只改 title、敘述這類用語欄位也算影響，因為排除的只有 `notes`、順序和 `derivedFrom`（D147、D254、D271）〔推得：D147、D243〕。

## 6. 問題紀錄

1. ~~關係詞彙是否足夠，或有沒有多餘的~~：固定為九種（D95）。2026-12-18 由 D463 改成七種（拿掉 `invokes`、`governedBy`）。
2. ~~Design System 的變更要不要也納入 Impact~~：要，結構性引用也一起納入（D95）。
3. ~~Rule、Clause 之間文字引用的標記寫法和 Impact~~：用 `{{ref:<內部 ID>}}`；Impact 暫時照 D147，引用方受影響（D243）。2026-12-07 由 D324 改成片段陣列。
4. ~~Lifecycle 的 Impact 要不要依行為差異縮小範圍~~：不縮小，行為差異只是附加資訊；只改用語欄位也算影響（D243、D147）。
5. ~~內嵌的 Rule、Clause 在 Impact、影響確認、Review 錨點和交接裡的粒度~~：以節點為單位，`pinned.resources` 另外記節點的 digest（D247）。2026-12-07 由 D321 改成每個 Rule、Clause 一個檔案，節點就是資源。
