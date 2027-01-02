# 11 語意規格〔已轉移、待同步：specdesk-spec 81a7114〕

[← 索引](../README.md)

## 1. 定位〔共識：2026-11-18〕

- 新工具直接內建語意規格，**重用 spec-tool 的模型**，不再依賴 spec-tool 套件。
- 新工具完成後，spec-tool 標註為已併入並 archive。
- ~~語意檔案保留 spec-tool 的 Markdown + frontmatter 和 Gherkin 格式~~：2026-11-19 改成和其他資源一樣用 pretty-printed JSON 儲存；Gherkin 透過 API 匯出，給需要 `.feature` 檔的測試工具使用；原本 Markdown 內文的備註改成 `notes` 欄位（D59）。

## 2. 重用的模型〔共識：D165；沿用 spec-tool #65 Thread 4〕

細節和證據見 [research/spec-tool.md](../research/spec-tool.md)。

| 節點 | 欄位 | 存放（spec-tool 現況；新格式一律是 JSON，見 D59、[20](../cross-cutting/20-storage-identity.md) §2） |
| --- | --- | --- |
| Story | title、actor、goal、value | 自己的檔案 |
| Feature | title、summary；~~選填的 `mainScenario`（D436）~~ 選填的關鍵情境清單 `keyScenarios` 和所屬的章 `chapter`；由工具配發的 `rank`（D457~~，欄位名稱和存法設計時定~~；欄位見 D460） | 自己的檔案；~~Rule 內嵌在裡面~~ Rule 各自一個檔案（D321） |
| Rule | statement；「不需要 UI」標示（D84，UI 模組的需求覆蓋用；多個 ~~Partition~~ 應用時的寫法見 D334、D407；2026-12-19 由 D475 修訂）；~~領域定義標示 `definition`（D280）~~（D321 拿掉）；選填的 `constrains`（D336，原本只有 Clause 有）；選填的 `decisionTableExample`（D440） | ~~內嵌在 Feature~~ 自己的檔案，帶 `parent` 和 `rank`（D321） |
| Scenario | title、~~Gherkin 步驟~~ `given`、`when`、`then` 三段步驟（D331，見下方「內部模型和 Gherkin 分開」）；引用的範例資料（D91） | ~~`.feature` 檔，一個檔案可以放多個~~ 自己的檔案（D59） |
| ~~Contract~~ | ~~title、summary~~ | ~~自己的檔案；Clause 各自一個檔案（D321）~~（D336：Contract 拿掉，改寫成 Feature） |
| ~~Clause~~ | ~~statement~~ | ~~自己的檔案，帶 `parent` 和 `rank`（D321）~~（D336：Clause 拿掉，改寫成 Rule） |
| 名詞（D321） | ~~名稱、文字定義、選填的型別~~ `key`、`title`、`definition`、選填的 `type`（見下方「名詞」） | 自己的檔案 |
| Lifecycle（D231） | 見 §7 | 自己的檔案 |
| 操作（D463） | `key`、`title`、`params`、`outcomes`（見下方「操作」） | 自己的檔案 |

- **只有 Feature 和 Rule**〔共識：D336〕：Rule 和 Clause 合併成一種節點，容器只有 Feature。Rule 可以帶選填的 `constrains`（Feature 或 Rule），表示除了所屬的 Feature 之外，這條 Rule 也約束這些地方；不能指向自己所屬的 Feature，有寫就不能是空的；沒有預設範圍。原本的 Contract 改寫成 Feature（介面 Feature 或共用政策 Feature，見下方「Contract 的使用時機」），Clause 改寫成 Rule。
  - 讀法〔推得：D336〕：本章和其他各章在 D336 之前寫「Rule、Clause」的地方，讀成 Rule；寫「Feature、Contract」或「Feature 或 Contract」的地方，讀成 Feature。各章的規範段落已經逐一改寫，劃線的是原本的文字。

- ~~**Feature 的主情境**〔共識：D436〕：Feature 可以帶選填的 `mainScenario`，寫一個 Scenario 的 ID，Workbench 的閱讀模式拿它當這個 Feature 第一個完整的例子（§6「節點檢視的分層」）。沒有寫或寫的 Scenario 用不了時，用示範這個 Feature 或它的 Rule 的 Scenario 裡，第一個重放走到 final 狀態、沒有被拒絕的。~~ 2026-12-18 由 D457 取代：只能放一個的 `mainScenario` 換成關鍵情境清單，後備取消，見下一條。
  - ~~細節〔推得：D439〕：`mainScenario` 是顯示的提示，和 `notes` 一樣不算進 digest；只改它不讓引用方受影響（D147）、不讓交接過期；它不是關聯，Impact 不沿它擴散。寫入時目標存在卻不是 Scenario 拒絕；目標不存在、已軟刪除，或不是示範這個 Feature 或它的 Rule 的 Scenario 時，validate 給 warning、不擋 merge，閱讀模式改用後備。後備的「第一個」照 Scenario 的 ID 排序；「走到 final 狀態」指 `eventPath` 重放走完、最後的快照是 final，「沒有被拒絕」指重放沒有走不通；沒有這樣的 Scenario 時用 ID 最小的那一個。沒有 Scenario 時主情境這一段寫「還沒有情境」〔共識：D439〕。~~
    - ~~目標已軟刪除、而且不是 Scenario 時，寫入拒絕：目標存在，只是種類不對，和沒有刪除時相同；上面給 warning 的「已軟刪除」指已軟刪除的 Scenario〔共識：D453〕。~~
- **Feature 的關鍵情境**〔共識：D457〕：Feature 可以帶一份有順序的關鍵情境清單，每一項是一個 Scenario，不限數量；工具不自動挑選。Feature 頁的情境切換器（§6「Feature 頁」）把關鍵情境各做成一個分頁，沒有設定時只顯示「全部」。同一個 Scenario 可以是 Feature A 的關鍵情境、不是 Feature B 的。它是顯示提示，不算進 digest；改了時語意 diff 列在 `hintsChanged`，不算備註〔共識：D534〕。~~欄位名稱和存法設計時定。~~
  - 欄位〔共識：D460〕：選填的 `keyScenarios`，是 Scenario 內部 ID 的陣列，取代 `mainScenario`。同一個 Scenario 在清單裡出現兩次，寫入拒絕。失效的項目（下面「細節」的 warning）在切換器裡跳過，作者模式顯示那筆 warning，閱讀模式不提。
  - 既有的 `mainScenario`〔共識：D460〕：新欄位上線之後，讀取把舊的 `mainScenario` 當成只有一項的 `keyScenarios`；寫入只收 `keyScenarios`，帶 `mainScenario` 時拒絕，訊息指向新欄位。`specdesk-spec` 的資料由 homelab 用變更集改成新欄位，全部改完之後拿掉讀取的相容。2026-12-29 已移除（[spec-migration-record](../../plan/spec-migration-record.md) §4.8）：`mainScenario` 是不認得的欄位，存著的由 validate 報 error，寫入拒絕。
  - 細節〔推得：D439、D453、D457〕：清單的每一項照原本 `mainScenario` 的規則（D439 第 (4) 點、D453 第 (5) 點）：只改清單不讓引用方受影響（D147）、不讓交接過期；它不是關聯，Impact 不沿它擴散。~~寫入時目標存在卻不是 Scenario 拒絕，目標已軟刪除、而且不是 Scenario 時也一樣；~~目標不存在、已軟刪除，或不是示範這個 Feature 或它的 Rule 的 Scenario 時，validate 給 warning、不擋 merge。2026-12-18 由 D472 修訂：目標存在卻不是 Scenario（包括已軟刪除的）也改成 warning，不擋寫入；顯示提示引用別的資源時，目標不存在或種類不對一律是 warning〔共識：D472〕。
  - 現況〔實作：#283〕：Feature 帶 `keyScenarios`，重複的項目寫入拒絕；失效的項目是 validate 的 `semantic.key_scenario_unusable`（warning），Feature 頁的切換器跳過它、作者模式列出原因。讀取把舊的 `mainScenario` 當成一項的 `keyScenarios`（節點讀取、交接材料、Workbench；大綱和搜尋不帶這個欄位），寫入帶 `mainScenario` 時拒絕（`semantic.main_scenario_replaced`）。這些讀取和拒絕是暫時的相容，程式裡標明 `specdesk-spec` 改完之後移除（owner 2026-12-19 要求記下來、不要殘留）。變更集衝突的 `ours`、`theirs` 是檔案原文，照舊帶 `mainScenario`。2026-12-29 已移除：讀取不再轉換，`semantic.main_scenario_replaced` 拿掉，`mainScenario` 一律是 `semantic.unknown_field`。D439 第 (5) 點的後備拿掉了。MCP 工具說明和 `specdesk-semantic-spec` skill 一起更新。
- **每個 Rule、Clause 一個檔案**〔共識：D321〕：Rule、Clause 不再內嵌在 Feature、Contract 的檔案裡。每個節點一個檔案，帶所屬 Feature 或 Contract 的內部 ID（`parent`）和只在同一個 parent 內比較的排序鍵 `rank`；ID 就是檔名，節點的種類由 parent 決定；每個節點有自己的 revision，是衝突的單位（D176），刪除照 D58。Feature、Contract 的檔案只放自己的欄位，新增、刪除、搬移、重排 Rule 都不改到它們。D336 之後只有 Rule，`parent` 一律是 Feature〔共識：D336〕。
  - ~~檔案的欄位、`rank` 的寫法和同值時的排序由基礎重構的設計（F-00）定案〔待討論〕。~~ 2026-12-08 照 [F-00 設計提案](../research/f00-foundation.md) §1 定下如下。
  - **Rule 檔的欄位**〔推得：D321、D324、D336〕：`parent`、`rank`、`statement`（片段陣列，見 [21](../cross-cutting/21-relations.md) §2）、選填的 `constrains`、`uiNotNeeded`、`anchors`（§7.3）、`decisionTable` 和 `guards`（§8）、`notes`、`derivedFrom`；W-03 加上 `expression`；W-07 加上 `normalizationNotNeeded`（「不需要正規化」，只存 `true`，§6〔推得：D402〕）。檔案裡沒有 `kind`，種類只有 Rule。
  - **`rank`**〔推得：D321、D57〕：只在同一個 `parent` 底下比較；同值時依 ID 排序（UUIDv7 依建立時間遞增）。`rank` 和 ID 一樣由工具配發，呼叫端不寫：建立和搬移時只說位置（最前、最後、某條 Rule 之前或之後），工具算出夾在鄰居之間的鍵。兩個變更集在同一個位置各插一條 Rule，各自只寫新 Rule 的檔案，同步時不衝突，同值就依 ID 決定先後；兩個變更集重排同一條 Rule 改的是同一個檔案，照 D176 是衝突。鍵的字元集、長度上限和用完時重新配發的做法是實作細節（D54），見設計提案 §1.5。
  - **`parent`**〔推得：D110、D321、D336〕：D336 之後節點的欄位不依賴容器的種類，`parent` 就是指向 Feature 的結構性引用，照 D110 處理：寫入時不檢查目標是否存在；目標不存在擋 merge；目標是別種資源是種類不對，同樣擋 merge（[21](../cross-cutting/21-relations.md) §4）。
    - 照 D110 的結果：在已軟刪除的 Feature 底下建立或復原 Rule，寫入成功，這條 Rule 實際上算已刪除（下一條），merge 只警告，不擋〔推得：D58、D110〕。
  - **實際上已刪除**〔推得：D58、D321〕：所屬的 Feature 軟刪除時，它的 Rule 也算已刪除（指向它們的引用照 D110 只警告，讀取和交接預設排除），Rule 的檔案不動；復原 Feature 時，沒有自己帶刪除標記的 Rule 跟著回來。這延續內嵌時「所在的資源已軟刪除就算已刪除」的規則。
  - **`derivedFrom`**〔推得：D95、D321〕：Rule 是自己的資源，和其他資源一樣可以用 `derivedFrom` 指向主題（[21](../cross-cutting/21-relations.md) §3）。
  - ~~Rule 和 Clause 要不要合併成一種節點，基礎重構期間用小型對照取得證據後由 owner 決定（§9 第 12 條）〔時機已定：D322〕。~~ 2026-12-08 由 D336 決定合併（上面「只有 Feature 和 Rule」）。
- **名詞**〔共識：D321〕：名詞是獨立的語意節點種類，一個名詞一個檔案；可以帶型別（D306 的欄位、型別、單位、範圍、精度、列舉），也可以只有文字定義。名詞不是需求，不進測試依據覆蓋和 UI 需求覆蓋（§6）；Rule 不再有 `definition` 欄位。
  - ~~名詞檔案的欄位、型別的寫法、要不要分組（例如歸在某個 Feature 底下）由 F-00 和 W-03 的設計定案〔待討論〕。~~ W-03 設計第二版的「詞彙表」（條目內嵌在一個資源裡）是在 D321 之前提出的草案，沒有採用。2026-12-08 照 F-00 設計提案 §2 定下欄位和分組，型別的寫法仍由 W-03 定：
  - **欄位**：`key`（英文識別名稱，小寫開頭的 camelCase，在名稱空間裡唯一）；`title`（一行，給人看的詞，statement 和步驟裡的引用顯示它）；`definition`（文字定義，必填，片段陣列，可以引用其他名詞或 Rule）〔共識：D340〕；選填的 `type`（D306 的欄位、型別、單位、範圍、精度、列舉），寫法照 `bedrock/expression` 的型別~~，由 W-03 的設計定案〔待討論〕~~（2026-12-09 定下，見下面「`type` 的寫法」）；`notes`、`derivedFrom`。
    - `key` 只用 ASCII 英文字母和數字，小寫字母開頭（`^[a-z][A-Za-z0-9]*$`），所以 D341 的 ASCII 小寫比較涵蓋所有寫得進去的名稱，全形字母、Kelvin 符號這類看起來像 ASCII 的字元繞不過重複的判斷；長度上限（64 字元）是實作的上限，不是規格〔推得：D340、D341〕。
  - **`type` 的寫法**（2026-12-09，照 [W-03 設計第三版](../research/w03-design-v3.md) §2.1）：
    - 型別的種類〔推得：D306、D326〕：`boolean`、`integer`、`decimal`（`scale`）、`money`（`currency`、`scale`）、`enum`，以及 record 的 `list`（`fields`，`maxItems` 選填）；數值可以有 `min`、`max`（十進位字串）。純量型別和 `bedrock/expression` 共用 core 的那一套。
      - **時間**〔共識：D465〕：加 `duration`（單位是秒，比照 decimal 帶 `scale`，預設 0）和 `instant`（UTC，整數秒）。字面值寫 ISO 8601，期間只收日、時、分、秒。instant − instant 是 duration；instant ± duration 是 instant；duration 加減 duration、duration 乘除無單位的數值是 duration；duration ÷ duration 是 decimal；不和帶 `unit` 的數值混用。「現在」是普通的 `instant` 名詞。乘以常數之內在證明的片段裡，duration 乘以名詞只到 `examples` 或 `sampled`。不做月曆運算、時區。細節和例子見 [research/modeling-extension](../research/modeling-extension.md) §2。
        - 寫法〔共識：D551〕：duration 只有秒可以帶小數，`PT0.5H` 拒絕，要寫 `PT30M`；instant 不收 `24:00:00`，寫隔天的 `00:00:00`。同一個值少一種寫法。
        - 加法和乘法前後可以對調，例如 duration + instant 和 instant + duration 都收；沒有列的組合（例如兩個 instant 相加）是型別錯誤〔共識：D551〕。
        - 金額不能直接乘或除 duration〔共識：D551〕：先把期間除以一小時變成數值再乘，單位才清楚。
      - **enum 值的集合**〔共識：D466〕：加 `set`（`of` 指向 enum 名詞），list 的欄位也可以是 `set`。運算：`contains`、`union`、`intersect`、`difference`、`subset`、`isEmpty`、`count`，對 list 聚合的 `unionOver`、`intersectOver`。編譯成每個 enum 值一個 0/1 的值；逐值的組合可以證明，`count` 和聚合依規模，超過證明上限照實回報。決策表的輸入欄照舊是純量（[research/modeling-extension](../research/modeling-extension.md) §3）。
        - **兩邊的值要有交集**〔推得：D375、D466〕：enum 值的集合，`union`、`intersect`、`difference`、`subset` 的兩邊沒有任何共同的值是型別錯誤（`TYPE_MISMATCH`），空的字面值除外。
        - **兩個字面值的聯集例外**〔共識：D537〕：`union` 的兩邊都直接寫成字面值時不用有交集，結果的型別包含兩邊的值。兩邊仍然要是同一種元素：文字和整數、不同 enum 名詞的值照舊是型別錯誤。一邊是 `if` 或另一個運算時照舊，訊息會說怎麼改寫。
        - **不能一起算的集合**〔共識：D551〕：不同列舉的兩個集合、指到不同清單的兩個識別值集合，不能一起算聯集、包含這類運算，是型別錯誤（B 級）；拿一個識別值去問另一份清單的集合有沒有它，也一樣。例子：技能的集合和專案的集合混在一起會擋 merge；真的要比時，改用一般文字的集合。由 `loosen` 放寬而來的清單名詞，識別值和最原本的那個清單名詞算同一份，所以可以寫「送來的每一筆技能都在已經有的技能裡」；代價是分不出這兩份，混用時不會報。
      - **文字、整數、識別值的集合**〔共識：D514〕〔推得：D466、D467、D472、D497 (1)〕（補格式組 2d）：`set.of` 也可以直接寫每一個值的型別：`{ type: "text", maxLength?, pattern? }`、`{ type: "integer", min?, max?, unit? }` 或 `{ type: "ref", list: <list 名詞> }`（那份清單的識別值），這時可以有 `maxItems`。名詞、欄位、公式的型別都可以用。例：「這個人會的技能」是 `{ type: "set", of: { type: "ref", list: "skills" } }`，「會的技能涵蓋需要的技能」寫成 `subset`。
        - 寫法：`optional`、`onlyIf` 寫在集合上，不寫在 `of` 裡；enum 名詞的集合不寫 `maxItems`（個數本來就不會超過 enum 的值）。元素不收其他型別。寫法不對是 A 級（寫入拒絕）；`list` 指錯、清單沒有識別欄位、沒有值放得進範圍是 B 級，和 ref 欄位、純量相同。
        - 字面值寫出元素的型別：`{ literal: { type: "set", of: "text" | "integer", values: ["urgent"] } }`；整數的值是沒有小數的字串，不寫單位，所以有單位的整數集合不能和它一起算（空的除外）。沒有 `of` 的照舊是 enum 值的集合。識別值的集合用識別欄位的型別的字面值。
        - 運算和 enum 值的集合相同；元素的型別要能一起算（文字和文字、單位相同的整數、識別值和識別欄位的型別）。`intersectOver` 先不收，寫成 `forall` 加 `contains`：空的清單的交集是「全部的值」，文字沒有這種集合。
        - 值：例子列、範例資料、試算和 JSON Schema 都是不重複的陣列，不看順序；整數依數學上的值比（`1` 和 `1.0` 相同，存正規形式）。超過 `maxItems` 和 list 一樣是超出範圍。例子列的識別值照 D487 對同一列裡那份清單檢查，沒有給那份清單時不檢查；識別欄位是 enum 時存 enum 值的 ID。
        - 公式的值有放不進元素範圍的，或個數超過 `maxItems` 時求不出值（`RESULT_OUT_OF_RANGE`），和 text 超過 `maxLength` 相同。前提裡的「求得出值」（D495 (1)）逐一問不到集合裡的值，所以看值從哪裡來：同樣範圍的來源一定放得進，其他的只在來源是空的時候算放得進，只會多說求不出。
        - 限制（先收緊，之後放寬不會破壞既有的定義）：公式宣告成識別值的集合時，值只能取自同一份清單的識別值集合；識別欄位是 enum 的集合不能和那個 enum 名詞的集合一起算，只能和字面值一起算；清單公式和 `collect` 的欄位不能是文字、整數、識別值三種集合的任何一種〔共識：D551〕；`map` 改這種欄位只能照抄自己或改成沒有值。
        - 證明〔實作：組 2d〕：展開之前改寫成只有識別欄位的清單，求值、值域、證明和抽樣都用清單的做法；`bedrock/expression` 格式版本 15。平台的預設上限內，兩個集合的聯集、包含到 35 個值，`count` 到 17 個值左右證得完；三個集合之間的遞移律只到 2–3 個值。沒有 `maxItems` 而且元素沒有上下界時，只做到限定大小的檢查。
      - **文字**〔共識：D467〕：加 `text`：一行文字，可以帶 `maxLength`，只能比 `eq`、`neq`，證明時當成不透明的值（2026-12-22 由 D497 修訂：加樣式、不分大小寫和先後，見下一條）。
      - **文字的樣式、不分大小寫和先後**〔推得：D497〕（補格式組 1 的基本文字，照 [research/logic-extension](../research/logic-extension.md) §5、§1.6）：
        - 型別的 `pattern` 和 Predicate 的 `{ op: "matches", args: [<文字>], pattern }`：整段文字符合樣式。樣式收字元類別、重複（最多 100 次）、選擇和命名的一段；不收往前看、往後看、反向引用。例如 key 的寫法是 `[a-z][A-Za-z0-9]*`，`why` 不能是空白是 `.*\S.*`。
        - `{ op: "foldCase", arg: <文字>, letters: "ascii" | "unicode" }`：不分大小寫的寫法，兩邊都換過再比。`letters` 必填，因為兩種結果不同：`ascii` 只有 A–Z，`unicode` 是 Unicode 完整的 case folding，不是轉小寫（`ΟΔΟΣ` 和 `οδοσ`、`STRASSE` 和 `straße` 相同）。
        - `gt`、`gte`、`lt`、`lte` 也可以比文字，照碼位的先後，不看語系。`in` 照舊不收文字（D484）。
        - 比對時間固定〔推得：D415、D497〕：和文字長度成正比，不用 JavaScript 的 RegExp。產生例子和抽樣比對樣式的步數也有固定的上限，不看時間；用完時照實寫檢查沒有完成（§7.4）。
        - Unicode 的資料放在 `bedrock/expression` 裡，版本跟著 specdesk；用到 `unicode` 的結果和交接寫出版本〔共識：D500〕。
        - 決策表照舊不收文字，先用 Predicate 變成 boolean（D484 (4)）。
        - 現況〔實作：#301〕：`bedrock/expression` 的 wire format 升到格式版本 5。樣式寫法的完整清單在 `packages/bedrock/docs/expression/wire-format.md`「文字的樣式」；設計沒寫、實作先採用比較窄的〔推得：D497〕：`\p{...}` 不收（要另外帶一份 Unicode 字元類別的資料），`^`、`$`、`\b` 不收並提示拿掉，括號最多 50 層、展開後最多 2,000 步。之後放寬是相容的改變。
          - 分級〔推得：D472、D484、D497〕：樣式的寫法不收、`foldCase` 沒寫 `letters` 是寫入拒絕（A 級）；沒有文字同時符合 `pattern` 和 `maxLength` 是型別自己矛盾（B 級，和 `min` 大於 `max` 相同）。`pattern` 和 `maxLength` 是同一種東西，值不符合時照既有的規則：例子列的輸入是 `example.input_out_of_range`，範例資料是 `fixture.value_mismatch`，公式算出來的是 `RESULT_OUT_OF_RANGE`（C 級的 `formula.result_out_of_range`），`followUp` 的是捨棄。
          - JSON Schema：`pattern` 寫成 `^(?:<樣式>)$`（標準的 `pattern` 不是整段比對），命名的一段拿掉名稱；不含換行字元的規則放在 `allOf`。
          - 抽樣從樣式反過來產生符合的、次數剛好在上下限的和差一個字的文字。證明只推「同一段文字、同一個樣式，結果相同」，加上 `foldCase` 換過再換不變、先後是全序；兩個樣式之間的關係不推，只到抽樣；反例湊不出實際的文字時是沒有確認（`unconfirmed`）。規模（specdesk 的預設上限）：list 的識別欄位有樣式時，「和某一筆相同就符合同一個樣式」證到 3 筆；兩邊都 `foldCase` 的 `exists` 只證到 1 筆，更多筆到抽樣。
          - 名詞、公式和 Predicate 的讀取和交接附 `patterns`：樣式的結構和工具產生的符合、不符合的例子；Workbench 用介面語言寫成一句話（「1 個小寫英文字母，接著任意個英文字母或數字（可以沒有）」）和例子一起顯示；意思不同的樣式寫出來的句子不同，空的一支和看不見的字元（tab、全形空白）都寫出來。
          - 用到 `unicode` 時附 `dataVersions`〔推得：D500〕：公式、Predicate、性質各自附，讀 Rule 和交接的 Rule 項目另外附整條的（包括效果和決策表），例子列的結果附在 `examples` 上，試算附在回應上。Workbench 寫在用到它的定義、性質和例子表旁邊，只有效果或決策表用到時寫在 Rule 上。
          - 步數的上限（數值是實作細節，見 `packages/bedrock/docs/expression/README.md`「上限」）：展開後最大的樣式，產生說明約 0.03–0.1 秒，抽樣一個主張約 0.3 秒；沒有抽完是 `formula.sampling_incomplete`（檢查沒有完成），規格 mutation 沒有判斷完的是 `unknown`。
      - **沒給的值**〔共識：D498 (1)〕〔推得：D498 (1)、D472、D485〕（補格式組 1，照 [research/logic-extension](../research/logic-extension.md) §2.2–§2.4）：純量名詞、list 的欄位（ref 也可以）和公式的型別可以加 `optional: true`，表示可以沒有值。沒有值和 `false`、`0`、空的文字、空的集合都不同。
        - **直接拿來算是求不出值，並提醒作者**：例如到期日可以不填，Predicate 只寫「現在早於到期日」時，沒填的那一張求不出值。作者先用 `{ op: "isPresent", args: [<運算式>] }` 問有沒有，或用 `{ op: "coalesce", args: [<運算式>, <預設>] }` 給替代的值；`all`、`any`、`if` 照寫的順序短路。`eq` 兩邊都沒給時也是求不出值；比兩筆完整的 `record` 時兩邊都沒給才算相同（組 1 的 1c）。
        - **逐筆的運算每一筆都求**：`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver` 有一筆求不出，整個就求不出（取第一筆的 `of` 只求排在最前面的，見下面），結果不隨清單的順序改變；好幾筆因為不同的原因求不出時，原因也照固定的順序取〔推得：D498 (1)〕。性質的 `map` 有一筆求不出時整個性質求不出，不管別筆有沒有超出範圍。先用 `where` 篩掉就求得出。
        - **提醒**是 D 級，和除以 0 相同，附一組會讀到沒有的值的輸入：`formula.value_absent`、`property.value_absent`、`effect.value_absent`、`anchor.value_absent`（錨點的 `assume`）。可能沒有的值放進必填的位置（必填的公式、`followUp` 或 `set` 改的必填名詞和欄位）是同一種提醒；一定沒有值的放進必填的位置、拿 `{ absent: true }` 比較或計算是型別錯誤（B 級）。訊息寫出沒有給的是哪個名詞或欄位（`<名詞>`、`<清單>.<欄位>` 的 `key`），Workbench 兩個語系的句子也寫出來。求值先因別的原因失敗時另外問一次，讀到沒有的值不會被除以 0 遮住；別的失敗還在、問不出有沒有時是檢查沒有完成（`formula.sampling_incomplete`、`property.sampling_incomplete`、`anchor.sampling_incomplete`、`effect.value_check_incomplete`），不能默默不報。取第一筆而一筆符合的都沒有也是這種提醒，訊息寫的是哪一份清單（下面「取第一筆」）。
          - 讀到的是別的定義、那個定義自己也報時不重複報，但自己直接讀到的一定要報，不看寫的順序〔推得：D498 (1)〕：`P1 = a < b`、`P2 = all(P1, c > 0)`，求值停在 `P1` 的 `a`，這時另外問「引用的定義讀到沒有的值時當成有任意的值，`P2` 自己還會不會讀到」，會就報 `c`。引用的定義先問過有沒有、`P2` 自己因此讀不到的不報。
        - `effect` 的提醒只看確定選到它的結果的輸入（D495 (1) 的前提）：condition 錨點的 Predicate 已經問過有沒有折價券時，用到折價券金額的 `effect` 不報。
        - **寫法**：運算式和決策表的儲存格寫 `{ absent: true }`；例子列和試算的一整欄寫 `null`，省略照舊是漏寫（B 級）；清單的一筆和範例資料裡省略那個欄位，寫 `null` 是寫錯。公式的型別可以寫 `{ noun, optional: true }`，沿用一個必填名詞的型別再加上可以沒有值。
        - 分級：`optional` 寫 `true` 以外的值、寫在 list 名詞或決策表的輸出、識別欄位可以不給是 A 級；例子列在一定有值的欄寫 `null`、決策表在一定有值的欄寫 `absent` 是 B 級。
        - 由定義算出的名詞的型別比對（D485）包括可不可以不給。決策表的輸出一定有值，`{ noun }` 沿用可以不給的名詞的型別時也是；沒有值的 ref 不查參照完整性，沿它讀是求不出值。
        - 兩個 `effect` 改同一個可以不給的名詞或欄位時，都設成沒有算一致，只有一個設成沒有算不同（D464 (2)、D495）。
        - JSON Schema：可以不給的欄位不列進 `required`；可以不給的名詞是「值的 schema 或 `null`」。Gherkin 匯出寫 `null`，Workbench 寫「沒有值」。
      - **`record`：把幾個欄位組成一筆**〔共識：D498 (3)〕〔推得：D467 (3)、D472、D485、D498〕（補格式組 1c-1，照 [research/logic-extension](../research/logic-extension.md) §2.2）：名詞、list 的欄位、另一個 `record` 的欄位和公式的型別可以是 `{ type: "record", fields: [{ key, title?, type }] }`，也可以加 `optional: true`。例如 API 回應是一個名詞，裡面有狀態碼和可以不給的 body，不必拆成好幾個名詞。
        - 欄位的型別可以寫 `{ noun: <名詞> }`，沿用另一個純量、集合、`record` 或清單名詞的型別（存名詞 ID，那個名詞改了就跟著改）；那個名詞可以不給時，欄位也可以不給。ref 只能是 list 每一筆裡面的欄位（包括那一筆裡的 `record`）。清單放進 `record` 或清單的每一筆見下面「裡面的清單」。
        - **讀和寫**：`{ noun, follow: [<欄位>, …] }`、`{ formula, follow }` 和逐筆運算裡的 `{ field, follow }` 讀裡面的欄位；`{ record: { <欄位>: <運算式> } }` 組一筆，省略可以不給的欄位就是沒有值，省略必填的、寫了不存在的欄位是型別錯誤。`effect` 設的是整筆，沒有變的欄位也要寫。
        - **求不出值**：讀可以不給的 `record` 裡的欄位，而那一筆沒有值時求不出值，和經過沒有值的 ref 相同，先用 `isPresent` 問那一筆。組出來的一筆有一個欄位求不出值，整筆就求不出值，讀別的欄位也是；兩個 `effect` 比對時，這樣的輸入不算不一致。
        - **比較**：`eq`、`neq` 比每一個欄位，兩邊都沒有的欄位算相同；兩邊整筆都沒有值時求不出值。`record` 不能排大小，不能用 `in`。決策表的欄和輸出照舊只收純量，要用 `record` 的欄位時先寫成公式。
        - 分級（D472）：形狀寫錯、欄位的 `key` 重複是寫入拒絕（A 級）。`{ noun }` 指到不存在的名詞（`noun.field_noun_missing`）、不是名詞或沒有型別（`noun.field_noun_kind`）、沿用的型別繞回自己（`noun.field_noun_cycle`）、展開之後超過 1,000 個欄位或 16 層（`noun.field_noun_limit`）是 B 級；指到已刪除的名詞是 warning（`noun.field_noun_deleted`，D110）。
        - **自己看得出來的寫入時拒絕，要查別處型別的 merge 時擋**〔共識：D551〕：
          - A 級：ref 寫在清單以外、在每一筆裡直接引用具名的 Predicate、筆數上限（`limit`）讀每一筆的欄位。
          - B 級：清單放錯位置、逐筆運算走到不是清單的欄位、識別欄位沿用可以沒有值的名詞、文字或整數的集合取交集（`intersectOver`）、經過 ref 讀另一筆裡的清單、排序或取出的欄位型別不對。
        - 例子列、範例資料、試算和 JSON Schema 裡是以欄位 `key` 為名的物件，沒有值的欄位省略。提醒和訊息寫完整的路徑，例如 `response.body.code`。
        - 做法（實作細節）：`bedrock/expression` 格式版本 7；型別檢查之後把 `record` 展開成純量的定義再求值、證明和抽樣，結果換回作者寫的位置。沒有 `record` 的定義不經過這一層。同一個 `if` 或比較展開成很多份時，走不走得到最多逐份證明 8 次，更多時合成一個問題。
        - 型別相同〔共識：D504〕：兩個名詞各自寫了相同欄位的 `record` 是不同的型別，比較或互相代入是型別錯誤，訊息提示把共用的形狀寫成一個名詞、兩邊用 `{ noun }` 引用。`{ noun }` 可以指到 list 名詞（組 1c-2 起）。
      - **裡面的清單：`record` 的欄位、清單的每一筆的欄位可以是清單**〔共識：D498 (3)、D508〕〔推得：D467、D472、D485、D498〕（補格式組 1c-2）：例如「訂單」是一筆 `record`，裡面有總額和明細的清單。欄位直接寫 `{ type: "list", fields, maxItems?, identity? }`，或寫 `{ noun: <清單名詞> }` 沿用；都可以加 `optional: true`，沒有值和空的清單不同。清單名詞自己照舊不能不給。
        - **只屬於那一筆**：識別值在那一份清單裡不重複，兩張訂單可以有同樣的明細編號；別的地方的 ref 不能指進去。裡面的清單的欄位可以有 ref，指到別的 list 名詞。要被別處引用的，照舊寫成一個 list 名詞加 ref 欄位。
        - **逐筆讀**：`count`、`sum`、`unionOver`、`intersectOver`、`forall`、`exists` 的 `list` 除了 list 名詞，也可以寫 `{ noun: <record 名詞>, follow: [<欄位>, …] }`，走到的要是清單。清單或它外面的 `record` 可以不給時先用 `isPresent` 問，沒有值時求不出值。由 `definedBy` 算出的名詞裡面的清單不能這樣讀，是種類錯（`expression.reference_kind`）：去讀公式取得清單的那個名詞。
        - **清單的每一筆裡面的清單**：範例資料和例子列檢查它的值，`isPresent` 可以問〔共識：D508 (1)〕；巢狀的逐筆運算讀它的每一筆，`list` 寫 `{ field, of?, follow? }`（下面「代號和巢狀」）〔推得：D487、D508〕。補格式組 2a 之前它只有宣告、公式讀不到，讀名詞時的 `declaredOnly` 列出它們；讀得到之後這個欄位拿掉了。
        - **整筆比**〔推得：D498 (2)、D508 (2)〕：清單，和裡面有清單的 `record`，可以用 `eq`、`neq` 比，規則見下面「順序和相同」。補格式組 2b 之前是型別錯誤〔共識：D508 (2)〕，因為順序算不算還沒有定。
        - **組一筆**：`{ record }` 的清單欄位的值是同一種型別的整份清單：list 名詞、`{ noun, follow }`、`{ formula, follow }`，或包在 `if`、`coalesce` 裡。除了這裡、`eq` 和 `neq` 的一邊、`isPresent`，整份清單不能放在別的地方。
        - **`effect` 和 `followUp` 不改裡面的清單**：清單欄位只能照抄同一個名詞的同一個欄位，或把可以不給的設成沒有值；寫別的是型別錯誤。list 名詞的 `map` 也一樣：每一筆裡面的清單照抄寫 `{ field, follow? }`，不寫那個欄位就是照舊。操作會改每一筆的，寫成自己的 list 名詞。兩個 `effect` 的清單欄位因此只差有沒有值，其他欄位照逐欄比；比不完時列檢查沒有完成。
        - **型別相同**〔共識：D508 (3)〕：引用同一個 list 名詞才相同；兩份清單各自寫了一樣的欄位是不同的型別，訊息提示寫成一個 list 名詞、兩邊用 `{ noun }` 引用。
        - 大小：`record` 和裡面的清單合起來最多 16 層、1,000 個欄位（`noun.field_noun_limit`）。最外面算第 1 層，最外面是 list 名詞時也一樣，整個結構最多 16 層〔共識：D551〕。
        - 現況〔實作：組 1c-2〕：`bedrock/expression` 格式版本 8；`record` 名詞裡的清單在求值、證明和抽樣之前換成自己的清單輸入，沒有裡面的清單的定義不經過這一步。
        - 現況〔實作：#304〕：`bedrock/expression` 的 wire format 升到格式版本 6，`bedrock/decision` 的決策表格式升到版本 2，舊的內容照樣讀得進來、結果不變。證明的「求值不失敗」包括讀到沒有的值；抽樣讓可以不給的值有時不給，縮小先試不給。
      - **`onlyIf`：某種情況才有的欄位**〔共識：D498、D509〕〔推得：D358、D472、D485、D498〕（補格式組 1c-3，照 [research/logic-extension](../research/logic-extension.md) §2.2）：list 或 `record` 的欄位的型別可以寫 `onlyIf: { <欄位>: [<值>, …] }`，表示同一筆的那個 enum 欄位是這幾個值時才有這個欄位，而且必填；其他時候不能給，那個 enum 欄位自己沒有值時也是。例如折扣的種類是百分比時才有 `percent`，是定額時才有 `amount`。
        - **寫法**：剛好一個欄位，寫 `key` 和傳輸值，存欄位 ID 和 enum 值 ID，所以改名不影響。看的欄位可以沿用 enum 名詞（`{ noun }`）。沿用的名詞可以不給時，欄位有 `onlyIf` 就照 `onlyIf`。
        - **讀**：前面問過條件（例如 `if` 種類是百分比）就一定有值；沒有問過時和其他可以不給的值一樣是「直接用了沒有的值」（D 級）。
        - **算出的一筆**（公式、`effect`、`followUp`）：條件成立而沒有那個欄位是求不出值；條件不成立卻有是超出宣告的型別，公式是 `formula.result_out_of_range`（C 級，擋 merge、可以豁免）；`effect` 和算出其他超出範圍的值相同，例子列碰到時是 `example.effect_out_of_range`，模型上找到時是 `effect.result_out_of_range`（D519，§7.4）。`map` 只改了看的欄位時，照改完的那一筆看；同一個結果的好幾個 `effect` 分開改這些欄位時，照合起來的那一筆看（D495 (2)）。
          - 抽樣時，性質的 `followUp` 算出的一筆有不該有的欄位，丟掉那個樣本，不影響其他樣本；寫錯時只會看到有效的樣本變少〔共識：D551〕。
        - 分級（D472）：形狀不對、看的欄位不在同一筆、直接寫的 enum 沒有那個值、和 `optional` 一起寫、寫在名詞或公式型別的最外層、寫在識別欄位、繞回自己是寫入拒絕（A 級）。沒有列出任何值也是寫入拒絕〔共識：D551〕。看的欄位不是 enum、沿用的 enum 名詞沒有那個值是 B 級（`noun.only_if`），修好之前那個欄位當成可以不給。例子列和範例資料不符合條件是 `example.value_invalid`，位置是那個欄位。
        - 型別相同（D485）也比條件，值不算順序。由名詞產生的 JSON Schema 用 `if`／`then` 表示。Workbench 在欄位旁寫「『種類』是 PERCENT 時才有」。
        - 現況〔實作：組 1c-3〕：`bedrock/expression` 格式版本 9。
      - **`loosen`：收進來的資料**〔共識：D498 (4)〕〔推得：D313、D472、D504 (1)、D508 (3)〕（補格式組 1d，照 [research/logic-extension](../research/logic-extension.md) §2.2）：規則說「少了理由就拒絕」時，被拒絕的輸入也要寫得進例子，但是嚴格的型別會擋掉它。名詞的型別寫 `{ noun, loosen: [<欄位>, …] }`，和那個名詞相同，只有列出的欄位可以不給，也不檢查樣式和範圍。例如 `writtenTable` 是 `{ noun: "decisionTableFile", loosen: ["infeasible.why"] }`。不用寫兩份名詞，嚴格的改了，寬鬆的跟著改。
        - **寫法**：`loosen` 至少一個，每一個是從那個名詞往下的欄位路徑，寫法和存法與 `shape` 錨點的 `fields` 相同（§7.3），改名不影響。欄位沿用名詞時也可以寫：`{ noun, loosen, optional? }`。只寫 `{ noun }` 的名詞不收：直接用那個名詞。公式的型別不能直接寫 `loosen`，把寬鬆的寫成名詞再引用。
        - **放寬什麼**：可以不給（有 `onlyIf` 的欄位也是，什麼時候都可以給或不給）、不檢查 `pattern`、`min`、`max`、`maxLength`、`maxItems`。型別的種類、`scale`、單位、enum 的值照舊。放寬一筆 `record` 或清單只放寬它自己，裡面的欄位要另外列。
        - **同一種型別**：欄位的 ID 沒變，寬鬆的和嚴格的可以比、可以代入；代入必填的位置時照 D498 查「會不會沒有值」。清單例外：放寬過的清單（自己或裡面的欄位）不是原本那份清單，不能整份代入或放進嚴格的 `record`，要逐筆讀；放寬過的 `record` 裡有放寬過的清單時，整筆也不能和嚴格的比較或代入〔共識：D551〕；之後開放不影響已經寫好的規格。
        - 分級（D472）：形狀不對、寫入時解析不到的欄位是寫入拒絕（A 級）。欄位之後被拿掉、放寬清單的識別欄位是 B 級（`noun.loosen`），修好之前那一項不放寬。`{ noun }` 指錯、繞回自己照沿用名詞的欄位。
      - 現況〔實作：#289〕：`bedrock/expression` 的 wire format 升到格式版本 3，加上 `duration`、`instant`、`text`、`set` 的型別、字面值和運算（`union`、`intersect`、`difference`、`count`，Predicate 的 `contains`、`subset`、`isEmpty`）；`unionOver`、`intersectOver`、識別欄位和 ref 留到建模擴充第 3 步。名詞的型別、公式宣告的型別、試算、範例資料、由名詞產生的 JSON Schema 和例子表都收這四種：時間寫 ISO 8601，照寫的存；集合存 enum 值 ID 的陣列，MCP、JSON Schema 和範例資料寫傳輸值的陣列；`of` 在 MCP 可以寫名詞的 `key`、`tmp:` 代號或 ID，存 ID。
        - 分級（D472）：形狀和字面值寫錯是寫入拒絕；`min` 大於 `max`、端點不在格點上是 B 級；`of` 指到不存在的資源、不是 enum 的名詞是 validate 的 error（`noun.set_of_missing`、`noun.set_of_kind`），指到已刪除的名詞是 warning（`noun.set_of_deleted`），這樣的名詞在公式裡當成沒有型別。公式直接寫的集合型別 `of` 指錯時是同樣的判斷和說明（`expression.reference_missing`、`expression.reference_kind`，已刪除時 `expression.reference_deleted`）：兩者都依衍生索引的資源判斷種類，指到 Feature、Rule 等其他資源是種類錯，公式、enum 值這類內嵌元素的 ID 不是資源，當成不存在；`of` 指錯的公式不編譯，Rule 已刪除時也一樣。存放的集合值（例子表）裡不在 enum 的 ID 是值不合型別。`of` 是結構性引用（名詞的 `type.setOf`、公式的 `expression.setOf`）：只看幾個資源的驗證（寫入回應的 `validation`）讀到集合名詞時一起讀它指的 enum 名詞，結果和整個 Workspace 的驗證相同；enum 名詞改了，Impact 列出用它的集合名詞和 Rule。寫到 enum 名詞時，寫入回應只報寫到的檔案，集合名詞的問題由整個 Workspace 的 validate 報（和其他引用相同）。例子表的值寫入時不知道欄的型別，所以任何字串都收，合不合型別由 validate 檢查；十進位字串的正規化（D369）只套用在數值欄，text 欄的值照寫的存。
        - 決策表的欄和輸出只收 boolean、integer、decimal、money、enum：直接寫成新型別的輸出寫入拒絕，讀到新型別的欄或 `{ noun }` 輸出是 `decision_table.source_kind`。
        - 集合的證明規模（36 個值，預設的證明上限）：逐值的主張（每個值都在上限之內、`contains` 推出另一個集合也有、聯集對交集的分配、差集和另一個集合不相交、`count` 不超過值的個數、`count(a ∪ b) ≤ count(a) + count(b)`）每個 4–97 毫秒證明（`linear`），需要的變數 108–288 個（上限 2000），每次證明的 heap 增加不到 22 MB；反例 5–19 毫秒找到。`count(a ∪ b) + count(a ∩ b) = count(a) + count(b)` 這種計數的恆等式用完工作量（約 1.1 秒，`incomplete`、`budget`），照實回報，沒有改上限。
        - 照 D484：instant ± 帶小數的 duration 是 `SCALE_MISMATCH`，要先 `round`（D484 (1)）；ISO 8601 照寫的存，比較依秒數（D484 (2)）；`maxLength` 算 Unicode 碼位，在求值時檢查，超過是 `RESULT_OUT_OF_RANGE`（D484 (3)）；決策表的輸入欄和輸出都不收新型別（D484 (4)）；text 不收 `in`（D467 (1)）；集合不能用 `eq`、`neq`、`in` 比較（D466）。
        - 負的期間（D484 (5)）：字面值、輸入、`min`、`max` 都收前置負號（`-P1D`）；試算和例子表 actual 的輸出用正規形式（`P1DT1H1M1.5S`，0 寫 `PT0S`），超出範圍的訊息寫實際的範圍（instant 沒寫端點時是 0001–9999 年）。
        - JSON Schema（D484 (6)）：duration、instant 的範圍只在 `x-bedrock-min`、`x-bedrock-max`，pattern 不檢查日期是否存在；schema 的 `description` 寫明標準驗證器不檢查這些，所以擋得比 specdesk 鬆，範例資料的檢查（`fixture.value_mismatch`）照 specdesk 的規則補上。
        - 證明：text 的「其他的值」用的內部標記撞到字面值時跳過，`eq(x, "\u00000")` 這類字面值不會被誤證。兩邊都是同一份值的清單上的變數時（名詞和欄位的 enum、可能的值相同的 text），相等寫成兩個變數相等，三個變數的遞移律在 `linear` 證得出來；值的清單不同（例如 text 的 `maxLength` 不同）時照逐值的寫法。公式宣告的 `maxLength` 比它讀的文字短時，超過的輸入求不出值（D484 (3)），`range`、`defined` 會找到反例（#301 修正：之前把和字面值都不同的文字一律當成放得進，會誤證）。duration 乘以名詞在線性片段之外，只到 `examples` 或 `sampled`；乘以常數證得出來。
        - mutant：duration、instant 的字面值也移一個格點（秒），寫成正規的 ISO 8601；instant 移出 0001–9999 年的那一邊不產生。既有型別的 mutant 不變。
      - **識別欄位和 ref**〔共識：D467〕：list 名詞可以宣告識別欄位 `identity`（`text`、`integer` 或 `enum`）；欄位可以是 `{ ref: <list 名詞> }`；list 維持平的，一對多用子 list 的 ref 欄位表達。運算 `forall`、`exists`、`count(list, where)`，可以沿 ref 讀對方的欄位。ref 指到不存在的一筆是 B 級的資料不一致（下面「寫入時就拒絕的錯誤」）。例子列精確求值到 `examples`，PBT 產生符合參照完整性的資料到 `sampled`，在證明上限內才到 `proved`，超過時照實回報（[research/modeling-extension](../research/modeling-extension.md) §5）。
        - **例子列和範例資料的 ref 檢查**〔共識：D487〕：例子列裡的 ref 對同一列裡目標 list 名詞的值檢查（直接寫的值或 `{ fixture }`）；這一列沒有給目標的值時不檢查這個 ref。運算式沿 ref 讀對方的欄位時，目標本來就是要的輸入，沒給是既有的「例子列缺欄位要的值」（B 級）。範例資料單獨存在時只檢查識別值重複和指向自己這個 list 的 ref；指向別的 list 的 ref 等被例子列引用時才在那一列檢查。不加持久欄位。例：範例資料只有 `widgets`（`view: "v9"`），沒有 `views` 的資料，單獨存在時不報；例子列同時給了 `widgets` 和 `views`、`views` 裡沒有 `v9` 時報。
          - 沿 ref 讀時目標沒給〔推得：D487、D312〕：目標 list 不是這張例子表的欄時，照 D312 第 5 點是未完成（`example.not_evaluable`，D 級），和閉包裡其他不是輸入欄的名詞一樣；目標是這張表的輸入欄、這一列沒給值時，才是「例子列缺欄位要的值」（B 級）。
        - ~~**這一步量詞不巢狀**〔共識：D487〕~~（補格式組 2a 照 D487 (2) 預留的方式加上代號之後可以巢狀，見下一點）：`forall`、`exists`、`count(list, where)`、`sum` 都不能放在另一個量詞的每一筆 Predicate 裡，也不能放在另一個 `sum` 的 `of` 裡。
        - **代號和巢狀**〔推得：D487 (2)〕（補格式組 2a）：逐筆的運算（`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver`）都能放在另一個的每一筆裡。`as` 替這一筆取代號，欄位的 `of` 說讀的是哪一筆。例：「每個 View 至少有一個 widget」寫成 `{ op: forall, list: views, as: v, holds: { op: exists, list: widgets, as: w, holds: { op: eq, args: [{ field: view, of: w }, { field: id, of: v }] } } }`。
          - 只讀得到一筆時，`as` 和 `of` 都可以不寫，既有的寫法、存的內容和 digest 不變。讀得到不只一筆時，每個欄位都要寫 `of`。
          - 代號的寫法和 `key` 相同，只在那個運算裡有效，不能和外面的代號相同，只差大小寫也算相同（ASCII，和欄位的 `key` 一樣）〔共識：D551〕。代號重複、不存在、沒寫是哪一筆，寫入就拒絕（A 級）。
          - 一筆裡面的清單寫 `list: { field, of?, follow? }`，`follow` 只能往 `record` 裡面走，不能經過 ref。`loosen` 放寬過的名詞裡面的清單也讀得到。
          - `effect` 和性質的 `followUp` 的 `map` 也可以寫 `as`。好幾個 `effect` 改同一個 list 時各取各的代號，比對看內容，不看代號叫什麼。
          - 每一筆裡照舊不能直接寫具名的 Predicate。
          - 不重複的寫法是「和它一樣的只有一筆」：每一筆 `a`，同一個 list 裡和 `a` 相同的 `b` 有 1 筆。
          - 現況〔實作：組 2a〕：`bedrock/expression` 格式版本 10；「三份清單巢狀三層」的主張在平台的預設上限內，每份清單 4 筆以上可以查完。每一筆裡讀由 Predicate 算出的名詞照舊可以。
        - **順序和相同**〔推得：D498 (2)、D508 (2)〕（補格式組 2b，照 [research/logic-extension](../research/logic-extension.md) §3.3）：清單預設沒有順序。順序有意義的寫 `ordered: true`，名詞和裡面的清單都可以。例：流程的步驟有順序，訂單的標籤沒有。
          - **位置**：`{ position: <代號> }` 是那一筆在它自己那份清單裡的第幾筆，從 1 起算，一定要寫代號。清單沒有宣告順序卻讀位置是型別錯誤（B 級）；代號不存在是寫入拒絕（A 級）。例：「步驟照順序編號」是每一步的編號等於它的位置。
          - **兩份清單相同**：有宣告順序的，筆數相同而且每個位置的那一筆相同。沒有宣告的，內容和次數相同：同樣的一筆出現兩次和一次不相同，所以「送兩次等於送一次」沒有防重複時找得到反例。一筆相同是每個欄位相同，裡面的清單照它自己的宣告；沒有值和空的清單不同。求值、抽樣和證明用同一個定義。
          - 有沒有宣告順序是型別的一部分：一份有、一份沒有的不是同一種型別（D508 (3)）。沿 ref 走到別的一筆時，那一筆裡面的清單不能整份比，和不能逐筆讀相同。
          - **例子列只差順序**：清單沒有宣告順序時算一致，另外列一筆資訊（`example.list_order`），提醒可能漏了宣告；有宣告時是不一致（`example.mismatch`）。list 名詞的「操作後的值」也照這樣比，組 2b 之前順序不同就是不一致。
          - 現況〔實作：組 2b〕：`bedrock/expression` 格式版本 11。平台的預設上限內，主張的每個部分都原樣寫在前提裡時（「相同時筆數也相同」就是，整份比會展開成筆數相同和內容相同）直接成立，不看筆數，清單沒有 `maxItems` 也一樣（#297）。其他的欄位愈多，查得完的筆數愈少；超過時，或清單沒有 `maxItems` 時，是限定大小或抽樣。
        - **取第一筆**〔推得：D498 (2)〕（補格式組 2c-1，照 [research/logic-extension](../research/logic-extension.md) §3.2、§3.4）：`{ op: "collect", list, first: true, as?, where?, orderBy?, of? }` 從一份清單挑出符合 `where` 的，照 `orderBy` 排好，取第一筆，結果是那一筆的 `of`（可以是 `record`；省略時是整筆）。例：有空的主持人裡，優先度最高的先，相同時選最久沒被預約的，結果是那個人的名稱。
          - **排序**：`orderBy` 是一層以上的 `{ by, direction? }`，前一層相同才看後一層，`direction` 是 `asc`（預設）或 `desc`。`by` 可以是數值、時間或文字，每一筆符合的都要有值；可以不給的先用 `coalesce` 說沒有值時排哪裡。有宣告順序的清單可以不寫 `orderBy`，取原本順序的第一筆；寫了但每一層都平手時，也照原本的順序取最前面的〔共識：D511〕；沒有宣告的不寫是型別錯誤（B 級）。
          - **一筆符合的都沒有**：沒有值，不是 0 或空的文字，所以公式的型別要 `optional`，或用 `coalesce` 給預設值。放進必填的位置是 `formula.value_absent` 這一組提醒（D 級），訊息寫是哪一份清單。
          - **並列**：沒有宣告順序的清單，排在最前面的有好幾筆，而且結果不同時，規格沒有說選哪一筆，求不出值，平台不替作者選。結果相同時不算並列。有宣告順序的清單不會並列（D511）。
          - **提醒**是 D 級，附一組會並列的輸入：`formula.order_tied`、`property.order_tied`、`anchor.order_tied`（錨點的 `assume`）、`effect.order_tied`。在 `orderBy` 補一層分得出先後的，通常是識別欄位，就沒有了。引用的公式自己會報時不重複報。一組輸入同時有並列和沒有的值時，先報問得出來的那一種，修好之後再問另一種。
          - 現況〔實作：組 2c-1〕：`bedrock/expression` 格式版本 12。平台的預設上限內，「沒有人比選到的更該被選」這種每一筆都和結果比的主張約查到 3 筆，排序用到時間或文字時少一些；超過時是限定大小或抽樣。
        - **清單公式**〔推得：D498 (2)、D511、D512〕（補格式組 2c-2，照 [research/logic-extension](../research/logic-extension.md) §3.2、§3.3）：公式的型別可以是 list，運算式是一個沒有 `first` 的 `collect`：`{ op: "collect", list, as?, where?, orderBy?, limit?, of? }` 挑出符合 `where` 的，照 `orderBy` 排好，留前 `limit` 筆，每一筆改寫成 `of`（一筆 `record`；省略時是整筆）。例：自動存的版本只留最新的 10 個，結果是那些版本的編號。
          - **型別**寫 `{ type: "list", identity?, ordered?, maxItems?, fields }`，或 `{ noun: <list 名詞> }` 沿用那個名詞的欄位、識別欄位、`maxItems` 和 `ordered`。清單公式一定有值，一筆都沒有就是空的清單，所以不能寫 `optional`：直接寫的型別加上它是寫入拒絕（A 級，和 list 名詞相同），`{ noun, optional: true }` 是 B 級。
          - 整個運算式只能是一個 `collect`，或接起幾個 `collect` 的 `concat`（下面），別的寫法是 B 級。沒有 `first` 的 `collect` 不能直接寫在別的運算裡（A 級），要用結果就引用公式。
          - **讀它**：`list: { formula: <名稱> }` 可以用在每一種逐筆的運算和另一個 `collect`。整份只能放在 `eq`、`neq` 的一邊，兩邊要出自同一個 list 名詞。例子列的預期值寫整份清單，順序照公式宣告的 `ordered` 比。
          - **`limit`** 是整數的運算式，在清單外面算（可以讀名詞，不能讀每一筆的欄位）。清單沒有宣告順序又沒寫 `orderBy` 時，沒有「前幾筆」，是 B 級；結果宣告 `ordered` 時也一樣。寫成負的字面值是 B 級。
          - **並列**：`limit` 切在分不出先後的幾筆中間，而且它們的結果不同時，求不出值，提醒和取第一筆相同（`formula.order_tied` 等）；結果都相同時不算〔共識：D512〕。公式宣告 `ordered` 時，留下的任何兩筆分不出先後、結果又不同，也求不出值。來源的清單有宣告順序時照原本的順序，不會並列〔共識：D511〕。
          - **超出宣告的範圍**（`formula.result_out_of_range`）：`limit` 算出負數、結果的識別值重複、筆數超過 `maxItems`、某個欄位超出範圍。訊息寫是哪一種。
          - **用筆數寫的排名**：逐筆讀一份清單時，數同一份清單裡同一個值比較大（或比較小）的有幾筆，例如「比它新的不到 10 個」。值相同的幾筆排名也相同，沒有說誰在前，可能多留或少留。求得出值，所以照寫法判斷，在公式、Predicate 是 `formula.rank_tied`，在效果是 `effect.rank_tied`，都是未完成（D 級）。比的是識別欄位，或同一個 `where` 裡另外比了識別欄位的大小或位置，就沒有。那個值在另一個方向也有界限，而且界限是別的一筆算出來的別的值時，數的是一段範圍（前 7 天內的、兩筆之間的），不是排名，也沒有。只認得直接這樣寫的：改用 `sum`、先相減再和 0 比的排名看不出來；範圍的界限寫成 `o.at + 7 >= v.at` 時仍然會報。性質不看：排名在那裡常是必要條件，同分沒有關係。
          - 還沒有開放：list 名詞的 `definedBy` 指到清單公式（`noun.defined_by_type`）、~~`effect` 和 `followUp`~~ `followUp` 把整個 list 名詞設成清單公式（`effect` 已由 D518 (1) 開放）。都是 B 級。
          - 現況〔實作：組 2c-2〕：`bedrock/expression` 格式版本 13。
        - **接起幾份清單**〔推得：D497 (1)〕（補格式組 2c-3，格式照 [research/logic-extension](../research/logic-extension.md) §3.2）：清單公式的運算式也可以是 `{ op: "concat", args: [<collect>, …] }`，把每一份的結果依序接起來。例：「寫入之後的定義」是這一批沒有碰到的，加上這一批新增和修改的。
          - 至少一份，每一份都是沒有 `first` 的 `collect`，寫法和規則與單獨一個相同（`where`、`orderBy`、`limit`、`of`、並列、排名的提醒）。整份照抄也寫成 `collect`。`concat` 只能是清單公式的整個運算式。放在別的運算裡、沒有任何一份，或某一份不是這種 `collect`，是寫入拒絕（A 級）；某一份的欄位放不進公式的型別是 B 級。
          - 不去掉重複：同樣的一筆在兩份裡就是兩筆。公式的型別有識別欄位時，重複的識別值和超過 `maxItems` 是超出宣告的範圍（`formula.result_out_of_range`，C 級），看的是接起來之後的整份。
          - 公式宣告 `ordered` 時，順序是先照 `args`，再照每一份自己的順序，所以每一份都要有順序。並列只在同一份裡面比。
          - 任何一份求不出值，整個公式就求不出值。
          - 現況〔實作：組 2c-3〕：`bedrock/expression` 格式版本 14。平台的預設上限內，上面的例子求得出值（包括識別值不重複）每份到 5 筆左右證得完（識別值的範圍很小時可以多幾筆）；同一件事用 `count` 寫成性質時只到限定大小 3 筆。
        - 現況〔實作：#291〕：`bedrock/expression` 的 wire format 升到格式版本 4。list 型別加 `identity`（欄位的名稱，欄位是 `text`、`integer` 或 `enum`），欄位型別加 `{ type: "ref", list }`；運算式加 `{ op: "count", list, where? }`（`{ op: "count", arg }` 照舊是集合的個數，兩種由形狀分辨）、`{ op: "unionOver" | "intersectOver", list, of }`（D466；空的 list 的交集是集合可以放的全部值），Predicate 加 `{ op: "forall" | "exists", list, holds }`，每一筆裡用 `{ field, follow: [...] }` 沿 ref 讀對方的欄位。`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver` 在格式版本 10 之前互相不巢狀，每一筆裡也不能直接寫具名的 Predicate（D487 (2)）。由定義算出的名詞（D468）和每一筆無關，公式算出的和 Predicate 算出的都可以在每一筆裡讀，它的定義照自己的規則檢查：specdesk 把 Predicate 算出的名詞在每一筆裡編譯成取值成 boolean 的隱藏公式（`if (Predicate) then true else false`），和公式算出的名詞一樣用公式引用。
          - specdesk 的存放：`identity` 存欄位 ID，ref 存 `{ type: "ref", list: <list 名詞 ID> }`（和 `set` 的 `of` 同一種寫法），`follow` 存欄位 ID；MCP 寫 key、`tmp:` 代號或 ID。讀回時名詞型別的 `identity` 和 ref 的 `list` 照存的寫 ID（和 `set` 的 `of` 一樣），運算式的 `field`、`follow` 寫 key；Workbench 的名詞型別畫面把 ref 寫成 list 名詞的 key（取自由名詞產生的 JSON Schema 的 `x-bedrock-ref`，拿不到時寫 ID）。ref 的值存對方識別欄位的值（enum 的識別欄位存值 ID，D358），範例資料、例子列和試算寫傳輸值。
          - 分級（D472）：`identity` 指到這個 list 沒有的欄位、ref 的形狀不對、最上層的名詞是 ref 是寫入拒絕（A 級）；`identity` 指到不是 text、integer、enum 的欄位是型別錯誤，寫得進去，validate 報 `noun.identity_type`（B 級），改好之前這個 list 照樣有型別、當成沒有識別欄位，指到它的 ref 照下面報 `noun.ref_kind`；ref 的 `list` 指到不存在的資源是 `noun.ref_missing`，不是 list 名詞或沒有識別欄位是 `noun.ref_kind`（B 級，擋 merge 和 G2），指到已刪除的 list 名詞是 warning（`noun.ref_deleted`），這樣的名詞在公式裡當成沒有型別（指到它的名詞也一樣，一路推到不再變）；讀它的公式、例子表的欄和範例資料報「沒有型別」（`expression.reference_kind`、`example.column_kind`、`fixture.noun_kind`）時，訊息加一句它的型別本身合法、是它的 ref 或集合指到的名詞有問題。識別值重複、ref 指不到任何一筆：範例資料是 `fixture.value_mismatch`，例子列是 `example.value_invalid`，訊息寫明是哪一種、哪一筆；整數的識別值依數值比（`1` 和 `1.0` 相同）。試算的輸入違反時是 `expression.input_invalid`。
          - 依賴圖（D468 (3)）：ref 到目標 list 是結構性引用（名詞的 `type.ref`）。公式的依賴、Impact、交接展開沿 ref 遞移到目標 list（讀 widgets 的公式在 apps 改了時也受影響）；名詞之間的 `type.ref` 和 `set.of` 一樣，Impact 只列直接引用的那一層名詞。目標的型別改變經 ref 或 `set.of` 傳到的名詞（一路遞移），以它為型別的範例資料也受影響（relation `fixture.dependency`），和那個名詞自己的型別改了時一樣；讀它的例子列照例子列的依賴受影響；只改說明文字不算〔推得：D330、D333〕。只看幾個資源的驗證讀到名詞時一起讀 ref 指的 list 名詞（一路遞移），結果和整個 Workspace 的驗證相同。交接展開的名詞的 ref 指到已刪除的 list 是 `noun.ref_deleted`，擋交接（D486 (3)）。
          - 證據層級（D467 (3)）：例子列精確求值，到 `examples`；抽樣先把樣本修成符合參照完整性（重複的識別值換成最近沒用過的值、換不到就拿掉那一筆，指不到的 ref 依筆的位置改指對方的某一筆，對方沒有任何一筆時拿掉），到 `sampled`；證明把識別值不重複寫成存在的筆依識別值遞增、ref 寫成每一筆一個 0/1 變數，在證明上限內到 `proved`。list 沒有 `maxItems` 時只到抽樣（「a list it reads has no maxItems」），超過上限是 `budget`（「the proof went over its limits」，讀 list 的主張另外加「with lists, only a few items per list are within them」）。性質的 `followUp` 改到第二次求值沿 ref 讀到的 list 或 ref 欄位時，證明照實回報沒有涵蓋（`unsupported`，抽樣照常）；`followUp` 改了識別欄位或 ref 而讓第二組輸入違反參照完整性時，那個樣本捨棄。
          - 證明的規模（specdesk 的預設上限，bedrock 預設的 4 倍；每個 list 的 `maxItems` 都設成 n 時能證明的最大 n）：`forall` 推出另一個 `forall`（蘊含）到 10 筆（約 75 毫秒）；`exists` 加 `count(list, where)` 到 9 筆；舊的「帶 `where` 的 `sum` 等於 0」寫法到 5 筆；沿 ref 讀（兩份各 n 筆的 list）到 6 筆（約 3.8 秒），7 筆用完工作量（約 6.8 秒）；識別值不重複本身到 40 筆都在 50 毫秒內。bedrock 自己的預設上限分別是 8、7、4、5 筆。2026-12-23 改良求解器之後（#313，同樣的上限重量）：蘊含和 `exists` 加 `count` 到 12 筆，帶 `where` 的 `sum` 等於 0 到 20 筆以上；沿 ref 讀的兩份清單，用「對方每一筆都大於 10 ⇒ 指過去的都大於 5」比，從 4 筆到 9 筆。這一章其他證明規模的數字（包括 §6「證明的上限」）是改良前量的；重量過的每一種都一樣或更多。
          - 沿 ref 讀的主張的證明成本〔共識：D488〕：照 specdesk 現在的證明上限（D421 (2)），不另設較小的上限，也不搬出寫入路徑。最慢的情況是三層的主張（views 跟 app、widgets 跟 view ⇒ widgets 跟 app）：每個 list 2 筆時證得出，約 2–2.5 秒；4–20 筆時用完工作量，約 5–8.5 秒，只到抽樣（2026-12-20 量了兩次：review 時約 2.5 秒和 5.4–8.5 秒，4 核的開發機上約 2.0–2.3 秒和 4.9–6.9 秒；都是組 0b 之前的數字，之後沒有重量）。寫入或 validate 讀到這種 Rule 時要等這段時間，期間佔著讀鎖（2026-12-22 由 D499 修訂：證明搬到背景，做到哪裡見 §6「證明和抽樣在哪裡算」）。沒有用 ref 的 Workspace 不受影響。
    - **由定義算出的名詞**〔共識：D468〕：名詞加選填的 `definedBy`（公式、Predicate 或決策表的輸出），型別要和定義一致。它不是自由的輸入：例子表裡只能是預期欄，下游用算出來的值，操作的 `effect` 不能寫它。一個名詞最多一個 `definedBy`（[research/modeling-extension](../research/modeling-extension.md) §4.1）。
      - **性質的 `followUp` 不能寫它**〔共識：D486〕：比照操作的 `effect`，性質的 `followUp` 寫有 `definedBy` 的名詞是 B 級（D472），擋 merge 和 G2；要改它就改它的定義讀的名詞。
      - **同一批寫入的名稱照整批套用後解析**〔共識：D486〕：`{ output: "表.輸出" }` 和 `definedBy` 一樣，照整批寫完之後的狀態對名稱：同一批新建、改名的表和輸出照寫完之後的名稱對到。例：同一批把輸出 `grade` 改名成 `level`、再新增一個 `grade`，`{ output: "表.grade" }` 指到新增的那個。
      - **型別要完全相同**〔共識：D485〕：名詞的型別和定義的型別（Predicate 是 boolean、公式是宣告的型別、決策表的輸出是輸出的型別）解析後的種類、scale、幣別、單位、`min`、`max`、`maxLength`、`pattern`（比寫法，寫法不同就算不同〔推得：D485、D497〕）、集合的 `of`、集合的 `maxItems`〔共識：D551〕、enum 值、可不可以不給〔推得：D485、D498 (1)〕、`onlyIf` 的條件〔推得：D485、D509〕都要相同；名詞沒有 `type` 也算不同。不同是 B 級（D472，`noun.defined_by_type`），擋 merge 和 G2，不能豁免。skill 教公式和輸出的型別寫 `{ noun: <這個名詞> }`，兩邊自然相同；例外是可以不給的名詞由決策表的輸出（或 Predicate）算出：它們一定有值，兩邊永遠不同，要拿掉名詞的 `optional`，訊息這樣寫〔推得：D485、D498 (1)〕。
      - 現況〔實作：#290〕：存放是 `definedBy: { formula | predicate | output: <ID> }` 其中一個；MCP 寫名稱（輸出寫 `<表的 key>.<輸出的 key>`）或 ID，存 ID，讀回時名稱解析得回同一個目標才寫名稱。形狀不對（`semantic.defined_by_invalid`）、名稱對不到或有歧義（`semantic.defined_by_unresolved`、`semantic.defined_by_ambiguous`）是寫入拒絕（A 級）。
        - 分級（D472）：指到不存在的東西（`noun.defined_by_missing`）、種類不對（`noun.defined_by_kind`）、型別不完全相同（`noun.defined_by_type`）是 validate 的 error；定義所在的 Rule 已刪除是 warning（`noun.defined_by_deleted`）；名詞本身已刪除時都降成 warning。比對 enum 值看值的 ID（各自寫一份同樣的值也不算相同），`min`、`max` 依數值或秒數比，scale 沒寫時當 0。
        - 求值：`definedBy` 指到公式或 Predicate、型別相同、不在循環上的名詞，編譯時換成那個定義，證明和抽樣看得到上下游的關聯；指到決策表輸出的名詞照舊是名詞，值域是輸出的型別（每張表各自檢查，D468 (2)），例子列求值時才照那張表在這一列的決定算。公式和 Predicate 讀 `{ output }` 也一樣：它們自己的檢查看輸出型別的整個值域，例子列用決定的值。作者寫的性質、錨點的 `assume` 和操作的結論不一樣，輸出照表由輸入決定〔共識：D542〕（§6、§7.4）。
        - 公式型別寫的 `{ noun }` 只是型別，不是值的依賴：試算和例子列求值不要求這個名詞的值（不然公式會要自己算出的值當輸入）。
        - 循環：經過名詞的 `definedBy` 或決策表輸出的依賴循環報 `semantic.dependency_cycle`（B 級，不論在不在同一條 Rule），在循環上的每個名詞和 Rule 各報在它持有的那個引用上；只經過公式和 Predicate 的循環照舊是 `expression.composition_invalid`。循環上的名詞不代換；例子列求值到循環時算不出值（`example.not_evaluable`，訊息指向循環）。
        - 只看幾個資源的驗證讀到名詞時，沿 `definedBy` 讀它指的定義和定義的閉包（`followedRelations`），名詞、公式、Predicate、決策表和循環的診斷和整個 Workspace 的驗證相同。範圍不含例子表「這一列給齊輸入的表」（D380）：只看幾個資源的驗證沒有讀進例子表沒有引用、但列給齊了輸入的表（不論直接讀輸入的名詞，或經過上游的輸出），這些表上的結果（例如 `example.infeasible`）只在整個 Workspace 的驗證出現。這是既有的限制，不是 `definedBy` 帶進來的，這次沒有修。
        - 同一批寫入（D486 (2)）：公式、Predicate 和決策表的欄先在改寫前的表上換一輪、配發 ID，再全部在第一輪換好的版本上換一次，所以同一批新建、改名的表和輸出照寫完之後的名稱對到；名詞的 `definedBy` 本來就在整批套用之後解析。
        - 性質的 `followUp` 寫由定義算出的名詞（D486 (1)）報 `property.follow_up_computed`（validate 的 error），這個性質不編譯、不證明、不抽樣，不會因為代換而把錯的主張證成成立。
        - 例子列在路徑上的第 k 步讀上游決策表的輸出（直接讀，或經過由輸出算出的名詞）時，上游的表用第 k 步的 Lifecycle 快照決定：路徑上 guard 的表、不可能組合的逐刻檢查都一樣；預期欄用路徑走完的狀態。
    - **欄位和 enum 值**〔共識：D358〕：list 的欄位 `{ id, key, title?, type }`、enum 的值 `{ id, value, title? }` 都是帶工具配發 UUIDv7 的元素，引用存 ID，改名只改名詞。欄位的 `key` 和名詞的 `key` 寫法相同；enum 值只有一個傳輸值 `value`，任意不空的一行字串（例如 `IN_PROGRESS`），MCP、儲存格的 key 檢視和 JSON Schema 都用它。
      - MCP 的 key 檢視寫欄位的 `key` 和 enum 的 `value`，enum 的值可以只寫字串；整份取代時元素依 `id` 對應，沒有 `id` 時沿用同一個名詞裡同 `key`（欄位）或同 `value`（enum 值）的元素的 ID〔推得：D342、D358〕。欄位只和同一層、同一筆裡的比，例如寄送地址的 `city` 只對到寄送地址的 `city`〔共識：D551〕。
        - 欄位的 `key` 用 ASCII 小寫比對：`orderId` 改成 `orderID` 沿用同一個欄位的 ID，是改名；enum 的 `value` 是資料，分大小寫比對〔共識：D374〕。
      - 欄位的 `key` 和 enum 的 `value` 是由名詞產生的 JSON Schema 和範例資料用的資料契約，所以名詞的 digest 包含它們〔推得：D340、D358〕。
      - enum 的值去掉前後的空白之後不能是空的，和文字片段的規則一致〔共識：D370〕。
    - **數值的值和正規形式**〔共識：D369〕：`integer`、`decimal`、`money` 的值（範圍的端點、字面值、例子列和決策表的儲存格、範例資料）依數學上的值判斷是否在型別的格點上：scale 2 的 `"1.250"` 和 `"1.25"` 是同一個值，都接受；`"1.255"` 不在格點上，拒絕。寫入時轉成正規形式：去掉小數部分結尾的零，全部是零時連小數點一起去掉，`-0` 寫成 `0`；這是 `bedrock/decision` 的 solver 產生見證的寫法，decision 既有的行為不變（D310）。`bedrock/expression` 的輸入和由型別產生的 JSON Schema 照同樣的規則，格點上的值可以有任意個結尾的零。
      - integer 的值也照這一條〔推得：D326、D369〕：`"2.0"` 是整數 2，和 decision 的 integer 值域既有的判斷相同。
      - 字面值的 scale 用正規形式的小數位數，型別檢查和 scale 的推算都依這個 scale〔推得：D369〕。
      - decision 的 decimal 輸出值域收到 integer 或 number 的值時，輸出的 `type` 寫成 `decimal`，值的寫法照舊；既有的值域不受影響〔共識：D369〕。
    - **單位**〔共識：D359〕：`integer`、`decimal`、`money`（包括 list 的欄位）可以帶選填的 `unit`，單位的指數是型別的一部分，沒有 `unit` 就是無量綱。單位名稱由作者自訂（`kg`、`g`、`箱`、`件`、`點數` 都可以），每個名稱是獨立的基本單位。沒有隱含的換算：`kg + g` 是 `UNIT_MISMATCH`，換算寫成帶單位的字面值或常數（`packagingWeight ÷ 1000 g/kg`）。加減、比較、`min`、`max` 要同單位；乘除把指數相加減（`parcelWeight × feePerKg` 的結果是 TWD）。單位只是型別檢查，值照舊是精確的十進位。
      - 存放的形式〔推得：D359〕：`unit` 是單位名稱 → 非零整數指數的物件，例如公斤是 `{ "kg": 1 }`，每公斤的運費是 `{ "type": "money", "currency": "TWD", "scale": 0, "unit": { "kg": -1 } }`。指數 0 不存，指數全部抵銷時省略 `unit`，所以同一個單位只有一種寫法。
      - 幣別照舊是 money 的 `currency`，不放進 `unit`；money 現有的規則不變：不同幣別不能相加或比較、money 乘 money 不合法、同幣別相除時幣別抵銷，`unit` 照乘除的規則另外計算〔推得：D359、D367〕；不同幣別相除、用數值除以金額也是型別錯誤，需要匯率時寫成另外的數值名詞〔共識：D551〕：D359 的例子把 `feePerKg` 寫成幣別 TWD 加上單位 kg⁻¹，D367 的 `unit` 字串也不含幣別，幣別和單位是兩件事；money 本身的規則照 D326。
        - money 和不帶幣別的數值相加、比較或流進對方的位置，也是不同幣別（`CURRENCY_MISMATCH`），expression 和 decision 相同〔推得：D326、D359〕：只有一套純量型別，「不同幣別不能相加或比較」裡不帶幣別也是一種幣別。
      - 其他運算〔推得：D359〕：`if` 的兩支、`in` 的選項要同單位；`round` 和 `sum` 保留單位；公式宣告的型別要和推出的單位相同；名詞的 `min`、`max` 是名詞自己的單位。boolean、enum 寫了 `unit` 是寫入拒絕。
    - **enum 的比較**〔共識：D375〕：`eq`、`neq`、`in`（每個選項）比較的兩邊都是 enum 時，值的集合完全沒有交集就是 `TYPE_MISMATCH`（enum 字面值的型別是它那一個值）。比較的一邊是 `if` 時，每一支分別和另一邊檢查（巢狀的 `if` 遞迴展開）。`if` 本身的兩支一律取聯集，不在 `if` 報錯，由公式宣告的型別檢查。`coalesce` 和 `if` 相同，但是值都在其他運算元裡的替代值（「沒給時當成 closed」的 closed）不必和另一邊有交集〔推得：D375、D498 (1)〕。SpecDesk 裡不同名詞的值是不同的元素（D358），所以效果等於不同名詞的 enum 不能比較。錯誤的歸屬和其他型別錯誤相同：~~閉包都在同一條 Rule 裡時寫入拒絕，用到別的資源時是 validate 的 error~~（2026-12-18 由 D472 修訂：不論閉包在哪裡都是 B 級，不擋寫入，validate 報 error、擋 merge）；規則本身是通用的型別規則，放在 `bedrock/expression`（D344）。
      - 單位名稱〔推得：D359、D367〕：不空、一行。比較時分大小寫：SI 的 `mm`（毫米）和 `Mm`（百萬米）是不同的單位，轉成小寫會把它們當成同一個。寫入時做 Unicode NFC 正規化，讓看起來一樣、只是組合方式不同的名稱不會分成兩個單位。正規化之後寫法不同就是不同的單位，混用時是 `UNIT_MISMATCH`，不會默默換算。
        - 名稱不能讀成文法、數字或別的名稱〔共識：D370〕：不能有看不見的字元（Unicode 類別 Cf）、NFKC 之後含 `*`、`/`、`^` 或括號的字元、運算子相似字 ∕ U+2215、⁄ U+2044、× U+00D7、÷ U+00F7、· U+00B7、⋅ U+22C5；開頭不能是數字（任何 Unicode Nd）、`+`、`-`、`.`。
        - 「括號」指 `()`、`[]`、`{}` 三種，連同 NFKC 之後變成它們的字元（例如全形括號）〔推得：D367、D370〕：三種都是常見的分組文法。
      - 帶單位的字面值〔推得：D359〕：`{ "literal": { "type": "decimal", "value": "1000", "unit": { "g": 1, "kg": -1 } } }`。和帶單位的值加減、比較的字面值要帶同樣的單位，`0` 也一樣。
      - 綁到型別的位置的值不另外寫單位〔推得：D343、D359〕：例子列的值、決策表的儲存格、範例資料的值都是那個位置的型別（欄的來源、名詞）的值，單位就是那個型別的單位，和幣別現在的寫法相同。所以決策表條件比較的值永遠和來源同單位，不會有換算。
      - 單位不進 bedrock 的決策表〔推得：D343、D344、D359〕：單位由 expression 的型別檢查和 specdesk 的 validate 處理，編譯給 `bedrock/decision` 的值域只需要格點和範圍。產生器、PBT、證明、區間分析和規格 mutation 都不看單位，字面值的 ±格點保留單位。
      - 單位的錯誤和其他型別錯誤相同：~~閉包都在同一條 Rule 裡時寫入拒絕，用到別的資源時是 validate 的 error〔推得：D110、D250、D359〕~~（2026-12-18 由 D472 修訂：不論閉包在哪裡都是 B 級，不擋寫入，validate 報 error、擋 merge〔共識：D472〕）。改單位就是改型別，照 D330 沿依賴遞移〔推得：D330、D359〕。
      - 由名詞產生的 JSON Schema 在帶單位的數值加上 `x-bedrock-unit` 標註〔推得：D313、D359〕。
      - ~~MCP 的單位字串寫法（例如 `1/kg`、`kg*m/s^2`）和輸出的正規形式、`x-bedrock-unit` 的值怎麼寫、單位名稱的字元限制，還沒有決定〔待討論〕；選項見 [W-03 設計第三版](../research/w03-design-v3.md) Q6。~~ 2026-12-09 定下：
      - **MCP 的單位寫法**〔共識：D367〕：輸入接受物件（`{ "kg": -1 }`），也接受字串（`"1/kg"`、`"kg*m/s^2"`）；字串用 `*` 相乘、`^` 寫指數，最多一個 `/`，`/` 後面都是分母。輸出用正規形式，分子、分母各依碼位排序；money 顯示成幣別在前（`TWD/kg`）。單位名稱不能有空白、`*`、`/`、`^` 和括號。存放照舊是物件。
        - MCP 輸出的 `unit` 和 `x-bedrock-unit` 一樣只有單位，不含幣別（`feePerKg` 是 `"1/kg"`，幣別在 `currency`）；`TWD/kg`、`TWD` 只出現在 Workbench 的顯示和由結構產生的文字。否則 Agent 把讀到的 `"TWD/kg"` 寫回去，`TWD` 會變成一個單位〔推得：D359、D367〕。
        - 正規形式的細節〔推得：D359、D367〕：負指數一律放到 `/` 後面，寫成正的指數；指數 1 不寫（`g/kg`、`kg*m/s^2`、`1/s^2`）；只有分母時分子寫 `1`。字串裡同一個名稱出現多次時合併指數（`kg*kg` 是 `kg^2`，`kg/kg` 是無量綱）。
        - 無量綱〔推得：D359、D367〕：存放和輸出都不寫 `unit`；輸入寫空物件 `{}`、字串 `"1"`、或指數全部抵銷的寫法，都正規化成沒有 `unit`，物件裡指數 0 的項目拿掉。money 沒有單位時顯示成幣別本身（`TWD`）。
        - 單位名稱不能是 `1`：`1/kg` 的 `1` 是空的分子，名稱是 `1` 就分不出來〔推得：D367〕。
        - 字串的文法不對、單位名稱不合法、指數不是非零整數，都是請求本身看得出來的錯誤，寫入拒絕〔推得：D250、D367〕。
          - 兩條的分工〔推得：D367〕：物件寫法的指數 0 拿掉（上面「無量綱」），字串寫法的 `^0` 是指數不是非零整數，拒絕；字串可以寫負指數（`kg^-1`），負數也是非零整數。
        - `x-bedrock-unit` 的值是同一個正規字串（例如 `"1/kg"`；幣別照舊在 money 的型別裡，不放進這個值）〔推得：D313、D367〕。正規化和格式化的程式放在 `bedrock/expression`，JSON Schema 會用到；MCP 輸入的解析放在哪裡是實作細節〔推得：D344、D367〕。
        - `bedrock/expression` 的格式只收正規的存放形式（不空的物件、名稱是 NFC、指數非零），其他寫法先經過它的正規化〔推得：D359、D366〕：存放的形式只有一種寫法，bedrock 的格式是編譯器的目標，編譯器送進去的就是存放的形式。
      - 由名詞產生的 JSON Schema 裡，數值寫成十進位字串，格點、範圍和位數上限寫成 `pattern`〔推得：D313、D333、D318、D369〕：範例資料以名詞當型別，例子列可以引用範例資料，例子列的值是十進位字串（上面「例子表」），兩邊要是同一種寫法；JSON 的 number 會失去精確度。這一條只涵蓋範例資料和 expression 的輸入；OpenAPI component schema 裡數值的表示法跟著第 4 階段的 API 模組決定（D333 第 2 點）。
    - **寫入時拒絕**〔推得：D250、D358〕：型別的形狀不對；`min` 大於 `max`；範圍不在 `scale` 的格點上；enum 沒有值；欄位的 `key` 或 enum 的 `value` 在同一個名詞裡重複；元素 ID 重複或格式不對。F-02 的 `semantic.noun_type_not_supported` 拿掉。
      - 2026-12-18 由 D472 修訂：型別的形狀不對、同一個名詞裡的重複、元素 ID 重複或格式不對是 A 級，照舊寫入拒絕；`min` 大於 `max`、範圍不在 `scale` 的格點上、enum 沒有值是型別定義自己矛盾，B 級，不擋寫入、回應附診斷，validate 報 error、擋 merge〔共識：D472〕。
      - 欄位的 `key` 重複不分大小寫（ASCII 小寫比較，`orderId` 和 `orderID` 不能同時是欄位）；enum 的 `value` 分大小寫（`OPEN` 和 `open` 是兩個值）。兩個變更集各自加的只差大小寫的欄位，validate 照同一條規則報 error〔共識：D374〕。
  - **不分組**〔推得：D324〕：名詞檔案沒有 `parent` 或群組欄位。名稱空間是整個 Workspace，名詞本來就跨 Feature 共用；掛在一個 Feature 底下的分組被第二個 Feature 用到就失去意義，搬群組只改檔案不改意思，卻要核准。交接從引用找名詞，Workbench 依使用處分組。之後需要時加選填的分組欄位是相容的擴充。
  - 名詞的資料夾是 `semantic/nouns/`，分類 `semantic`〔推得：D243、D321〕。
  - 名詞的 digest 只排除 `notes` 和 `derivedFrom`，包括 `key`：名詞的 `key` 會變成由名詞產生的 JSON Schema 和 OpenAPI 的欄位名稱（D333），改它等於改資料契約〔共識：D340〕。名詞的任何修改都讓直接引用它的一方受影響（D147），型別的修改沿依賴遞移（D330）。
    - 遞移時「型別的修改」的範圍〔推得：D147、D330、D358〕：欄位的 `key` 和 enum 的 `value` 是型別的一部分（資料形狀和傳輸值，範例資料和由名詞產生的 JSON Schema 用它們），改了沿依賴遞移；欄位和 enum 值的 `title` 是說明文字，只讓直接引用的一方受影響。定義實際的刪除狀態改變也是值的改變：Feature 軟刪除或復原時，它底下 Rule 的公式和 Predicate 都是遞移的起點〔推得：D58、D321、D330〕。
    - 公式引用沒有型別的名詞、範例資料以沒有型別的名詞當型別，是目標種類不對的 validate error（只有有型別的名詞有值可以算或比對）〔推得：D110、D333、[21](../cross-cutting/21-relations.md) §4〕。
- **操作**〔共識：D463〕：新的語意節點種類，一個操作一個檔案，不屬於 Feature。欄位是 `key`（進 Workspace 的名稱空間）、`title`、`params`（呼叫時帶進來的名詞，每次呼叫各自取值）、有順序的 `outcomes`、`notes`、`derivedFrom`。細節和例子見 [research/modeling-extension](../research/modeling-extension.md) §1。
  - 結果是元素 `{ id, key, code, title, kind, source?, changes, events?, creates? }`：`code` 是對外的代碼（任意不空的一行字串，比照 enum 的 `value`）；`kind` 是 `success` 或 `failure`；只有失敗的結果可以寫 `source: "environment"`（由外部系統決定）；`changes` 是這個結果會改的名詞，沒列的維持原值；`events` 是觸發的 Lifecycle 事件 `[{ lifecycleId, event, whenUnavailable? }]`，成功和失敗的結果都可以觸發，也可以同時觸發好幾份 Lifecycle；`creates` 建立一個新的主體〔共識：D463〕。`whenUnavailable` 可以照操作之前的狀態分開寫，每一項指到這個操作的一個結果，成功和失敗都可以〔共識：D578〕（還沒實作，欄位的寫法實作時定；規則見 §7.4「事件不可用」）。
    - 失敗的結果也可以有 `creates`，例如失敗後開工單〔共識：D552〕。
    - `creates` 旁邊可以加 `whenExists`：要建立的主體已經有了時，換成哪一個失敗結果〔共識：D557〕〔實作：#379〕，見 [17](17-state-model.md) §1.4。
    - `params`、`changes` 沒有內容時可以省略，等於空的，讀回來是空的清單〔共識：D552〕。
    - `params` 不能列有 `definedBy` 的名詞，是 B 級（`operation.param_computed`；別的操作也回傳它時只報 `operation.param_computed_returned_noun`）：參數只能是呼叫的人給的值〔共識：D552〕。
    - `changes` 可以列有 `definedBy` 的名詞，表示它會跟著變，不用另外寫怎麼算〔共識：D552〕。例子：改了「已用」，「剩餘額度」也列進來，讀的人直接看得到。
    - `events` 只能列公開事件；寫 Lifecycle 內部的事件當成指錯事件，可以先存下來，擋 merge（B 級）〔共識：D552〕。
  - digest 比照名詞（D340），只排除 `notes`、`derivedFrom`〔共識：D463〕。交接把操作當成定義，照 D362 遞移展開〔推得：D362、D463〕。
  - 條件、權限、改了什麼寫成錨在操作上的 Rule（§7.3）；結果的合成和檢查見 §7.4「操作的結果」〔共識：D463〕。MCP 工具、沒有 HTTP 的平台行為也是操作，不必先寫成 API（16 章）〔推得：D463〕。
    - 條件可以讀不會被這個操作改到的狀態：同一份 Lifecycle 裡，這個操作的事件送不到的 member〔共識：D503 (3)〕，見 §7.3。
  - 結果的唯一性〔推得：D358、D341、D374、D463、D472〕：`code` 在這個操作裡不重複、分大小寫（比照 enum 的 `value`，D358）；結果的 `key` 在這個操作裡不重複，比對用 ASCII 小寫（比照元素的 `key`，D341、D374）；操作和結果的 `key` 能用的字都照名詞的 `key`〔共識：D552〕；至少一個結果。違反都是同一個資源裡的欄位錯誤，寫入時拒絕（A 級，D472）。
  - 結果可以列出交給呼叫端的名詞〔共識：D515〕：`returns: [<名詞>…]`。例如檢查用完上限時，交回設定的名稱和現在的值。設計見 [research/logic-extension](../research/logic-extension.md) §4.1。
    - 寫法〔推得：D515、D463〕：選填，寫了就至少一個、不重複，是集合。
    - 回傳的資料只屬於這一次呼叫，不存下來〔共識：D515〕。同一個名詞在同一個操作裡不能又在 `returns`、又在 `params` 或任何一個結果的 `changes`（A 級）〔推得：D515〕。
    - 值寫在 `effect` 的 `set`，或由名詞的 `definedBy` 算〔共識：D515〕。
    - 有 `definedBy` 的名詞，操作前也讀得到，操作前、操作後都照定義算〔共識：D515〕。例如「剩餘額度」由「上限」和「已用」算出來，操作回傳它，condition 也可以看它。
      - 其他地方照一般由定義算出的名詞處理，不看是哪個結果回傳它〔推得：D515、D468〕：`after` 欄在每個結果之後都照定義算，invariant 也用照定義算出的操作後的值。
    - 沒有 `definedBy` 的名詞，操作前沒有值〔推得：D515〕：這個操作的 condition、permission 和 `effect` 讀它是 B 級，拿它當例子表的輸入欄也是。
      - 沿定義讀到它也是 B 級〔共識：D515〕，包括公式、Predicate、`definedBy` 和決策表的輸出。訊息寫出是經過哪個名詞讀到的〔推得：D515〕。
      - 例子表的 `after` 欄照 `effect` 算〔推得：D515、D464 (1)〕。沒有 `effect` 是「已表達、模型不可驗」；算出的結果沒有回傳它時是「沒有」，那一列可以不填。
    - 一個操作回傳的名詞，別的操作不能列在 `changes`，是 B 級；要存下來就用另一個名詞〔共識：D515〕。
      - 可以列在別的操作的 `params`；有 `definedBy` 的除外，它的值由定義決定，不是呼叫端給的〔共識：D515〕。例如「建立匯出」回傳「下載代碼」，「下載」把它當參數；要記下最後用過的代碼，另外寫一個名詞。
      - 有 `definedBy` 的列在別的操作的 `params` 也是 B 級〔推得：D515〕。
      - 診斷是 `operation.changes_returned_noun` 和 `operation.param_computed_returned_noun`〔推得：D515、D472〕：位置在 `changes`、`params` 的那一項，回傳它的那個操作在 `returns` 的那一項也報一筆，所以改哪一邊、交接帶到哪一邊都看得到。已軟刪除的操作不算。
      - 好幾個操作可以回傳同一個名詞，同一個操作的好幾個結果也可以〔推得：D515〕。
      - 列在 `returns`、沒有 `effect` 設它、也沒有 `definedBy` 的名詞另外是未完成〔推得：D515、D472〕（`operation.return_not_computed`，D 級，位置是 `/outcomes/<i>/returns/<j>`），不擋 merge。`source: "environment"` 的結果也報：它發不發生由外部系統決定，發生之後回傳什麼還是規格的內容。已刪除的名詞不報，只有「引用已刪除」那一筆警告〔共識：D552〕。
      - 列在 `changes`、沒有 `effect` 設它、也沒有 `definedBy` 的名詞也是未完成〔共識：D530〕（`operation.change_not_computed`，D 級，位置是 `/outcomes/<i>/changes/<j>`，`target` 是名詞），不擋 merge。每個名詞一筆，`source: "environment"` 的結果也報，已刪除的名詞不報。模型只知道它會變、不知道變成什麼，所以操作後的值都沒有查。系統挑的名詞不報：它不能列在 `changes`，同一個操作的由寫入檢查報（`semantic.operation_choice_conflict`），別的操作的由 `operation.changes_chosen_noun` 報〔推得：D524、D530〕。別的操作回傳的名詞也不報：它留在 `changes` 就會被 `operation.changes_returned_noun` 擋，寫了 `effect` 也一樣，所以訊息不教人寫 `effect`；讀它的 invariant 的 `anchor.invariant_not_checked` 說要從 `changes` 拿掉，把回傳的值存進另一個名詞再讀〔推得：D515、D530〕。
      - 回傳的 list 名詞整份換成一個清單公式：`set: { <list 名詞>: { formula: <清單公式> } }`。`map`、`edit` 改的是清單原本的內容，操作前沒有，所以是 `effect.reads_returned_noun`（B 級）。
        - 目前的限制：`record` 或清單的一筆裡面的清單還寫不出怎麼算，只有可以不給的能寫成「沒有」；每一筆裡面有清單，或有文字、整數、識別值的集合的 list 名詞，也還不能整份換掉。
    - 決策表錨在好幾個操作上時，操作欄寫明是別的操作的列不算這個操作讀的〔推得：D515、D489 (2)〕：只有那些列看的欄可以是這個操作回傳、操作前沒有值的名詞。沒有操作欄，或有一列分不出來時照算。
    - 錨在這個結果上的 invariant 用操作後的值算〔推得：D515、D464 (2)〕。讀到這個操作回傳的名詞時（沿定義讀到也算），不論有沒有 `definedBy`，都不假設操作前就成立：回傳的資料只屬於這一次呼叫。例如「金額的兩倍」由參數「金額」算出來、交給呼叫端，「兩倍不超過 5」要對每一次呼叫成立，不能先假設它成立。讀到沒有 `definedBy` 的，這個結果沒有回傳它時不證。只讀這次呼叫的參數的 invariant 也不假設〔共識：D521〕，見 §7.4「結論衝突的比對」。
  - 結果可以列出系統自己挑的名詞〔共識：D524〕：`choices: [{ noun: <名詞>, fresh?: true }]`。模型不算它，也不該算，例如新的編號、最久沒被預約的不只一人時選到誰。挑到的值要符合什麼，寫成錨在這個結果上的 `choice` Rule（§7.3），或寫 `fresh`。設計見 [research/logic-extension](../research/logic-extension.md) §4.3。
    - 寫法〔共識：D524 (1)〕：選填，寫了就至少一個、不重複，是集合，每一項都是物件。MCP 可以把沒有 `fresh` 的簡寫成名詞的名稱，讀回照物件〔推得：D524〕。
    - 每一種結果都可以寫，包括失敗的和 `source: "environment"` 的，一樣要有限制。例如「逾時」的失敗結果也給一個新的追蹤編號〔推得：D463 (1)、D524 (1)(5)〕。
    - `fresh: true`〔共識：D524 (2)〕：和這個結果的 `effect` 用 `edit.add` 加進去、直接拿它當識別值的那些清單，現有的識別值都不同；同一個結果加進同一份清單的好幾個 `fresh` 也彼此不同。「直接」是識別值沿公式和由定義算出的名詞解開之後正好是它〔推得：D524〕。和前面幾步挑過的不同要[狀態模型](17-state-model.md)才查得到，這裡只管現有的識別值。
      - 2026-12-27 修訂〔共識：D556〕：要和哪些值不同，改看型別的值用不用得完（[17](17-state-model.md) §1.1）。型別以外的只有走狀態時才用（**還沒實作**）：只看一次呼叫的檢查、例子列和提醒，照上面這一條和下面第二點（D556 (7)）。
      - 型別是一定有值的文字、整數、enum、`boolean` 或 `ref`（名詞自己的型別現在不能是 `ref`，所以還寫不到），否則是 B 級（`operation.fresh_type`）〔共識：D524 (2)、D556 (2)〕〔實作：#379〕。enum、`boolean`、上下限都有寫的整數，和值不到 2 的 63 次方個的文字用得完（D564 (4)；`pattern` 和 `maxLength` 一起算，沒有樣式時是 3 個字元以內）：清單裡已經有全部的值時挑不到，是 `operation.choice_impossible`；說「挑得到」時假設多一句「沒有看以前挑過的值」（D556 (7)）；`maxLength` 4 以上、沒有樣式的文字，假設多一句「值有限，當成用不完」（D564 (4)）。有樣式的文字可以寫，但是能不能挑到新的多半查不完〔推得：D524〕；2026-12-27 由 D578 修訂：只有 `fresh` 這個限制、而且收得下的值夠多時（沒有上限或至少 2 的 63 次方種；清單有筆數上限時，不少於清單最多用掉的加上這次要的），要證得出一定挑得到，還沒實作。
      - 沒有任何清單直接拿它當識別值，或某份清單的識別值是用它算出來的（`if` 的一支、加一、整份換掉的清單公式、改識別欄位）時，提醒（D 級，`operation.fresh_not_compared`）〔共識：D524 (2)〕〔推得：D472〕。同一份清單另外也有直接用它的，或識別值的型別和它不同、比不了的，也提醒〔推得：D524 (2)〕。算出來的識別值不給限制，也不當成已經不同。
    - 每個挑的名詞要有 `fresh`，或有讀到它的 `choice` Rule，否則是 B 級（`operation.choice_unconstrained`）〔共識：D524 (5)〕。
    - 挑的名詞只屬於這一次呼叫〔共識：D524 (6)〕。同一個操作的 `params`、任何結果的 `changes`、`returns` 不能列它（A 級）；別的操作的 `changes` 列它（`operation.changes_chosen_noun`）、它有 `definedBy`（`operation.choice_computed`）是 B 級。要存下來，用 `effect` 寫進另一個名詞。
      - 檢查別的操作有沒有用錯時，不算已經刪除的操作；復原那個操作時才會報〔共識：D552〕。
      - 好幾個結果可以挑同一個名詞，別的操作可以把它列在 `params`，也可以自己挑它〔推得：D524、D515〕。
      - condition、permission 發生在挑之前，讀它是 B 級（`anchor.operation_reads_chosen_noun`）；沒有挑它的結果的 `effect`（`effect.reads_unpicked_noun`），錨在那個結果上的 invariant、`choice`（同樣是 `anchor.operation_reads_chosen_noun`）讀它也是。沿定義讀到也算〔共識：D524 (6)〕〔推得：D515〕。
      - 別的操作讀它：那個操作自己沒有把它列在 `params`、`changes`、`returns`、`choices`，也沒有任何操作把它列在 `changes` 時，那裡沒有它的值，是 B 級（`anchor.operation_reads_unsourced_noun`、`effect.reads_unsourced_noun`）〔共識：D528〕。condition（包括決定結果的決策表）、permission、`effect`、invariant、`choice` 都一樣，沿定義讀到也算〔共識：D528〕。有 `definedBy` 的不在這裡報，它在挑它的操作上已經是 B 級；讀到它的 invariant 的證明不升覆蓋的層級〔推得：D523 (2)、D528〕。
  - `events`（含 `whenUnavailable`）和 `creates` 這一步先收，只做結構檢查〔共識：D489〕：Lifecycle、事件或 `creates` 指錯是 B 級，`whenUnavailable` 不是這個操作的失敗結果是 A 級（2026-12-27 由 D578 修訂：成功的結果也可以，不是這個操作的結果才是 A 級；程式還照舊）；事件不可用時改結果、guard 的區域等語意在建模擴充第 6 步（D463 (4)），在那之前寫了不影響 Lifecycle。
    - 2026-12-21 第 6 步接上 Lifecycle〔共識：D463 (3)(4)、D493〕：`events`、`creates` 從這一步起有語意：事件不可用時換結果、操作後的快照見 §6「受測的操作和結果」，事件錨點和 condition Rule 見 §7.3「由操作觸發的事件」，可不可用的檢查和推出的 guard 見 §7.4。現況〔實作：#298〕。
    - `creates` 的新主體的名詞初值照 `effect`〔共識：D493 (3)〕。
      - `changes` 沒列的名詞維持例子列的操作前的值〔推得：D463 (1)、D493 (3)〕：D463 (1) 定「`changes` 沒列的維持原值」，D493 (3) 只定了最小語意（初值照 `effect`），沒有另外規定沒列的名詞，所以照 D463 (1)。
      - 現況〔實作：#298〕：沿用 §6「受測的操作和結果」的 after 規則，建立的結果的 `changes` 列了、有 `effect` 的名詞照 `effect` 算，列了但沒有 `effect` 的是「已表達、模型不可驗」，沒列的維持操作前的值；沒有另外的檢查。數量不固定的主體照舊留到規格改寫（D493 (3)）。
  - 現況〔實作：#292〕：操作存在 `semantic/operations/<id>.json`（分類 `semantic`）。`params`、`changes` 存名詞 ID，`events` 的事件存元素 ID，`whenUnavailable` 存結果 ID；MCP 寫名詞和結果的 `key`、`tmp:` 代號或 ID，讀回名詞和事件寫 `{ id, key }`、`whenUnavailable` 寫結果的 `key`，原樣寫回存的內容不變；沒寫 `id` 的結果照 `key`（ASCII 小寫）沿用 ID，寫入時省略的 `changes` 存成空的。操作的 `key` 進名稱空間（大綱、`find_semantic_names`、依 `key` 讀節點、搜尋都看得到）。B 級：`params`、`changes` 指錯（`validation.target_missing`、`validation.target_kind`）、`events` 的 Lifecycle 不存在或不是 Lifecycle（`operation.event_lifecycle_missing`、`validation.target_kind`）、事件不在那份 Lifecycle 的公開事件裡（`operation.event_missing`）、`creates` 不是 Lifecycle；指到已軟刪除的目標是 warning，操作在交接時展開的話，`events`、`creates` 指到已軟刪除的 Lifecycle 照 D472 (F) 擋 G2（它們是操作定義的結構欄位，不是 D486 (4) 的說明文字）。Workbench 的大綱多一個「附錄 C：操作」，節點頁列出參數和照順序的結果（代碼、種類、會改的名詞、觸發的事件）。
- Rule~~ 和 Clause~~ 可以選擇用決策表當內文，D232 的 condition Rule 也接受決策表〔共識：D235〕；權限類的「狀態 × 操作」表也可以寫成決策表〔共識：D262〕（2026-12-18 由 D463 修訂：操作是語意節點，表錨在那幾個操作上，用輸入欄 `{ operation: true }`，不再用 enum 名詞代表操作）；細節見 §8。
- **結構化內容是權威**〔共識：D261〕：Rule~~、Clause~~ 有結構化內容（決策表）或受 Lifecycle 約束時，結構化內容是權威，statement 是摘要；兩者不一致是 review finding（[21](../cross-cutting/21-relations.md) §4 的語意一致性），交接寫明這條規則（[18](18-handoff.md) §2.1）。
  - 也就是說，決策表涵蓋的條件以決策表為準，順序以 Lifecycle 為準（D232）〔推得：D232、D261〕。
- ~~**名詞、公式和 Predicate**〔共識：D312〕：名詞放在定義類 Rule（`definition: true`）的結構化內文，公式和 Predicate 放在一般 Rule 的結構化內文，比照決策表；不新增資源類型（維持 D270）。名稱在同一個 Feature 內不重複，跨 Feature 用 `{{ref}}` 的方式引用。格式本身要有版本號，改變等於 Workspace 的 schema 改變（比照 D250）。~~ 2026-12-07 由 D321、D324、D332 修訂成下一條。
- **名詞、公式和 Predicate**〔共識：D321、D324、D332〕：名詞是自己的節點（上面「名詞」）；公式和 Predicate 放在 Rule~~ 或 Clause~~ 的結構化內文~~，Clause 和 Rule 一樣可以定義（D324）~~（D336 之後只有 Rule）。
  - 整個 Workspace 一個名稱空間：名詞、公式、Predicate、決策表的名稱都在裡面，不能重複；新加的重複在寫入時拒絕，兩個變更集各自加的重複由 validate 回報 error、在 merge 前擋下〔共識：D324〕。新加的重複在寫入時拒絕，2026-12-18 D472 之後照舊：會讓名稱解析不唯一，A 級〔推得：D472〕。兩個變更集各自加的重複是 B 級〔推得：D472〕。
    - 名稱就是定義的 `key`；Lifecycle 元素的 `key` 不在這個名稱空間裡，它們的範圍在 Lifecycle 之內（§7.2）〔推得：D323、D324〕。
    - 重複的判斷用 ASCII 小寫比較，`orderId` 和 `orderID` 不能同時存在，避免只差大小寫、讀起來一樣的兩個名稱〔共識：D341〕。
    - 「新加的重複」指這次寫入新建、或改了 `key` 的定義和變更集裡另一個沒刪除的定義同名；變更集裡已經存在的重複（例如同步帶進來的）不擋其他寫入，也不擋只改其他欄位的寫入（比照 D255 的模式）〔推得：D255、D324〕。新加的重複寫入拒絕：2026-12-18 D472 之後照舊：會讓名稱解析不唯一，A 級〔推得：D472〕。
      - 只改 `key` 的大小寫（例如 `orderId` 改成 `orderID`）不算改了名稱：比較用的名稱沒變，不是新加的重複〔推得：D255、D341〕。
      - 寫入時看的是整批寫入之後的狀態：同一批裡刪掉或改名舊的定義、再新建用這個名稱的定義可以寫入；同一批新建兩個只差大小寫的名稱，整批拒絕〔推得：D67、D324〕。
    - 已軟刪除的定義不佔名稱：引用存的是 ID，不會和新的同名定義混淆。復原一個名稱已經被沒刪除的定義用了的定義時，拒絕復原，要先改名；MCP 用名稱解析時只看沒刪除的定義〔共識：D341〕。復原造成的重複也是新加的重複，寫入拒絕：2026-12-18 D472 之後照舊：會讓名稱解析不唯一，A 級〔推得：D472〕。
      - 要先改名的是沒刪除的那個定義：已軟刪除的定義要先復原才能修改（D58）。同一批裡先改名、再復原可以寫入〔推得：D58、D341〕。
      - MCP 用名稱解析時比對和重複的判斷相同（ASCII 小寫）。沒刪除的同名定義超過一個（同步帶進來、validate 會報 error 的重複）時拒絕並列出它們，不替呼叫端挑一個；只有已軟刪除的定義用這個名稱時回「找不到」，提示那些定義的 ID〔推得：D324、D341〕。
  - 公式、Predicate、例子表裡的引用存內部 ID，MCP 和顯示用名稱；名稱可以直接修改，不是「名稱就是契約」的識別（[20](../cross-cutting/20-storage-identity.md) §3）〔共識：D324〕。
    - ~~交給 `bedrock/expression`、`bedrock/decision` 的定義，名稱要不要也比照 D337 用 ID 衍生的名稱（讓抽樣的 seed，D328，和其他分析結果不受改名影響），由 W-03 的設計定案〔待討論〕；D337 只講 Lifecycle，F-00 設計提案 §3.5 的建議是比照。~~ 2026-12-08 依 D343：公式、Predicate、決策表編譯成 `bedrock/expression`、`bedrock/decision` 的輸入時，名稱照 D337 用定義 ID 衍生的名稱；編譯模式統一之後理由和 Lifecycle 相同：分析只看 digest 涵蓋的內容，改 `key` 不改變分析結果（包括抽樣的 seed，D328），診斷的名稱去掉前綴就是 ID，再對回定義〔推得：D337、D343〕。由名詞產生的 JSON Schema 和 OpenAPI 是匯出的資料契約，不是分析的輸入，欄位名稱照舊用名詞的 `key`（D340）〔推得：D333、D340〕。
    - 公式、Predicate、決策表、例子列這些內嵌的定義各有工具配發的 UUIDv7；同一個資源改寫時照 ID 保留~~，換到另一個資源就是新的 ID~~，同一個 ID 出現在兩個檔案時是 validate 的 error（20 §7 的 ID 唯一）〔推得：D57、D321〕。~~各自的欄位形狀由 W-03 定。~~ 欄位形狀 2026-12-09 定下：公式和 Predicate 見下面，決策表見 §8「SpecDesk 的決策表格式」，例子表見「例子表」，名詞的欄位和 enum 值見上面「`type` 的寫法」。
      - 例子列由 D356 修訂：呼叫端可以帶回列的 ID（下面「例子表」）〔共識：D356〕。所以兩個變更集可能各自把同一個列 ID 帶進不同的 Scenario，merge 之前由 validate 報出重複、擋 merge。
      - 其他帶 ID 的內嵌元素同樣適用 D352、D356 的規則〔推得：D57、D352、D356〕：MCP 寫入時元素帶的 `id` 在持有它的地方找不到，只要是格式正確的小寫 UUIDv7、在這個元素的唯一範圍裡沒有別的元素使用，就當成這個元素的 ID；格式不對、同一次寫入重複明寫、別的元素正在使用照舊拒絕。理由和 D352、D356 相同：衝突時把自己的版本寫回、或刪掉之後帶原本的 ID 加回，引用不會斷。唯一範圍跟著元素的引用方式：
        - 只用自己的 ID、從別的資源引用的元素（公式、Predicate、決策表和它的輸出，`{ formula }`、`{ predicate }`、例子表的 `{ output }`），範圍是整個 Workspace，和例子列相同（20 §7）。
          - 這些元素和例子列的 ID 在整個 Workspace 裡唯一，也不能借用名詞的欄位、enum 值這類持有者範圍元素的 ID：寫入時帶的 `id` 是某個名詞的欄位或 enum 值的 ID 時，寫入拒絕（D57、D352、D356）〔共識：D453〕。
          - 操作的結果也是〔共識：D552〕：結果的 ID 在整個 Workspace 不能重複，複製時沒有換 ID，寫入時拒絕（`semantic.element_id_duplicate`）；每個 ID 都只指到一個結果。
        - 只和持有它的元素一起引用、或只在持有它的元素裡引用的元素（名詞的欄位和 enum 值，引用時先由欄的來源或 `sum` 的 list 決定名詞；決策表的輸入欄、規則、不可能的組合；例子表的欄；作者撰寫的性質），範圍是持有它的名詞、決策表、Scenario 或 Rule，和 Lifecycle 的元素相同（D352）；跨檔案的重複照樣由 validate 報出（20 §7）。
  - 格式的版本：bedrock 的格式各有版本號；Workspace 只存 `schemaVersion`，對應寫在 schema 政策；物件本身不帶版本〔共識：D332〕。
    - 2026-12-09 由 D366 修訂：`schemaVersion` 對應的是 SpecDesk 的結構化內文格式（決策表、公式、Predicate、例子表、Lifecycle 元素）；`bedrock/expression`、`bedrock/decision` 的格式各自匯出版本號，是編譯器的目標，bedrock 的格式改了只改編譯器〔共識：D366〕。
    - `bedrock/expression` 的版本在 W-03b1 匯出；`bedrock/decision` 的版本跟著決策表格式在 W-03c1 匯出（[plan/phase-1](../../plan/phase-1.md) W-03c1 驗收第 1 點）〔推得：D366〕。
  - ~~公式、Predicate 的欄位形狀、引用的寫法、已軟刪除的定義佔不佔名稱，由 W-03 的設計定案〔待討論〕；W-03 設計第二版 §2.1、§2.3 的形狀是草案。~~ 引用的寫法（存 ID，見 [21](../cross-cutting/21-relations.md) §2）和已軟刪除的定義不佔名稱（上面）在 2026-12-08 照 F-00 設計提案 §2.3、§3.5 定下；欄位形狀在 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §2.2 定下：
    - **公式和 Predicate**〔推得：D57、D321、D324、D343〕：Rule 的選填欄位 `expression` 有 `formulas`、`predicates`，以元素 ID 為 key；公式是 `{ key, title?, type, expression }`，Predicate 是 `{ key, title?, predicate }`。運算式的形狀照 `bedrock/expression` 的 `ExpressionNode`、`ExpressionPredicate`，引用改成 ID：`{ noun }`、`{ formula }`、`{ predicate }`、`sum` 的 `list`；`{ field }` 和 enum 字面值存欄位和 enum 值的 ID（D358）。`title` 選填、公式的 `type` 可以寫 `{ noun }` 沿用純量名詞的型別、一條 Rule 可以有多個公式，是實作細節。
    - MCP 的 key 檢視以名稱為 key、引用寫名稱，`id` 放在元素裡〔推得：D323、D324〕。
      - 寫入時用名稱寫的引用先在同一條 Rule 這次寫的定義裡找，找到一個種類對的就用它，找不到才看其他沒刪除的定義。新加的重複名稱在寫入時就拒絕（上面「名稱空間」），所以只有變更集裡已經有同名的定義時，兩種找法的結果才不同（D324、D341）〔共識：D453〕。新加的重複名稱寫入拒絕：2026-12-18 D472 之後照舊：會讓名稱解析不唯一，A 級〔推得：D472〕。
      - 讀取的 key 檢視只在名稱原樣寫回會解析回同一個 ID 時寫名稱；目標已刪除、不存在、同名的沒刪除的定義有好幾個、種類對不上、或被這條 Rule 自己的同名定義遮住時直接寫 ID（寫入本來就接受 ID）。enum 字面值、公式型別的 `{ noun }`、範例資料的 `noun` 同理。理由：寫入時名稱只解析到沒刪除、唯一的定義（D341），讀到的名稱如果解析到另一個定義，原樣寫回就會默默把引用換掉，違反引用存 ID、名稱不是契約（D324）〔推得：D324、D341〕。
    - **寫入時拒絕**〔推得：D250〕：形狀不對；元素的 `key` 在這條 Rule 裡重複；引用的格式不是 ID；~~閉包都在這條 Rule 裡時的型別、幣別、單位、scale 和循環錯誤。閉包用到別的資源時，同樣的錯誤是 validate 的 error（D110、[21](../cross-cutting/21-relations.md) §4）。~~
      - 2026-12-18 由 D472 修訂：形狀、同一條 Rule 裡重複的 `key`、引用的格式是 A 級，照舊寫入拒絕；型別、幣別、單位、scale 和循環錯誤不論閉包在不在這條 Rule 裡都是 B 級，不擋寫入、回應附診斷，validate 報 error、擋 merge〔共識：D472〕。
      - 實際上已刪除的 Rule（自己帶刪除標記或所屬的 Feature 已軟刪除）上的組合錯誤（型別、單位、幣別、scale、循環）由 validate 報 warning，不擋 merge；復原之後回到 error〔共識：D376〕。
    - 作者撰寫的性質也放在 `expression` 裡（`properties`），格式見 §6「公式的 property-based testing」〔共識：D361〕。
    - 流程和資料一起檢查的主張放在 `expression.claims`，**還沒實作**〔共識：D560〕，見 [17](17-state-model.md) §2。名詞、Lifecycle 為了它另外加的欄位（`initial`、`outside`、`per`）也在那一章。
  - 結構化內容是權威、statement 是摘要的規則同樣適用〔推得：D261、D312〕。
  - 名詞是資料形狀的唯一來源；現在不擴充實體、關係和 aggregate 邊界，細節見 [26](../cross-cutting/26-packaging-migration.md) §8.1 第 6 題〔共識：D313〕。W-03 之後的 spike 研究跨 aggregate 的 `ref`、`forall` 和外層引用，結果可能修訂 D313 的時機，要 owner 確認〔共識：D345〕。
    - 2026-12-18 由 D467 修訂：list 可以宣告識別欄位、用 `ref` 欄位指向別的 list，加上 `forall`、`exists`、`count(list, where)`（上面「識別欄位和 ref」）；下一條「筆數和 0 的比較」的寫法改寫成 `forall`、`exists`，編譯結果相同〔共識：D467〕。
      - 量詞用代號巢狀（組 2a 之前不巢狀），ref 只在例子列給了目標 list 時檢查（上面「識別欄位和 ref」）〔共識：D487〕。現況〔實作：#291〕：skill 的撰寫方法改用 `forall`、`exists`、`count(list, where)`；沿 ref 讀和「筆數和 0 的比較」的證明規模見上面的現況。
    - 2026-12-15 研究完（S-01）：D313 不變，現在不加跨 aggregate 的 `ref`、`forall`；單一 list 的「每一筆都符合」「至少一筆符合」寫成筆數和 0 的比較（`sum` 加 `where`），寫進 skill 的撰寫方法，並寫明建在帶篩選的 `sum` 上的主張，明細大約 4 筆以上時證據多半只到「例子」或「抽樣通過」〔共識：D420〕。2026-12-15 D421 之後 specdesk 預設的證明上限是 bedrock 預設的 4 倍，4 筆證得出，大約 5 筆以上才是這樣〔推得：D421〕。
    - 作者撰寫的性質的 `followUp` 可以用 `map` 改 list 每一筆的欄位：只在同一個 list 裡逐筆轉換，不引用別的 aggregate，也沒有量詞，在上面單一 aggregate 的界線內，是 sum、篩選之外新增的運算〔共識：D361〕。
  - ~~這是語意規格之後的發展方向（D306），實作還沒授權，見 [26](../cross-cutting/26-packaging-migration.md) §8.1〔推得：D306、D312〕。~~ 2026-12-07 授權：排在恢復第 1 階段之前，先做基礎重構再做 W-03〔共識：D320〕。
- **第 1 階段新增的欄位**〔共識：D250〕：表格的欄位之外，Rule~~ 和 Clause~~ 選填 `anchors`（錨定到 Lifecycle 的事件或狀態，見 §7.3）和 `decisionTable`（決策表內文，見 §8）；Scenario 選填 `eventPath`（Lifecycle 的事件序列，見 §7.5）。三者都是結構性引用或資源內容，不是新的關係（[21](../cross-cutting/21-relations.md) §2）。同一批寫入裡新建的節點用暫時代號互相引用（[24](../cross-cutting/24-mcp-skills.md) §1）。
- **寫入時就拒絕的錯誤**〔共識：D250〕：~~資源本身就看得出來、和其他資源無關的錯誤，寫入時拒絕；牽涉其他資源的照 D110 只產生診斷。~~拒絕的有：
  - 2026-12-18 D472 之後 A 級的範圍〔共識：D472〕：同一個資源內部的結構錯誤照舊在寫入時拒絕，包括裡面的重複、欄位組合不允許、引用同一個資源裡不存在的元素（例子列的 key 不是這個例子表的欄、值的佔位指向不是這個例子表的欄、決策表的規則引用不存在的輸出、錨點的種類和目標的組合不允許）、必填的部分是空的；型別、單位、scale、值不合型別、循環這類語意錯誤即使在同一個資源裡也是 B 級，不擋寫入。下面各條和 §2 例子表、§7.3、§8 的寫入拒絕清單照這一條讀；已經逐條加註的照註記。
  - 2026-12-18 由 D472 修訂：級別由問題的性質決定，不由在哪裡看到、閉包在哪裡決定。寫入時只拒絕 A 級的無法存放（形狀、字面值、`key` 解析不到 ID、存放的大小上限、同一個資源內部的結構錯誤（範圍見上一條）、這次寫入新加、會讓 Workspace 名稱空間的名稱解析不唯一的重複）；B 級的資料不一致（目標不存在、種類不對、型別、單位、循環（即使在同一個資源裡）、兩個變更集各自加、merge 時才出現的名稱空間重複、值不符合型別、型別定義自己矛盾、例子列缺欄位要的值等）不擋寫入，回應附診斷，validate 報 error、擋 merge 和 G2；寫入的回應照舊附上所有級別的診斷；整批寫入被拒絕時只列讓它被拒絕的，修好再寫時才會看到其他的〔共識：D552〕。六級的定義見 [21](../cross-cutting/21-relations.md) §4「問題的分級」〔共識：D472〕。下面的清單裡改成 B 級的各自註明。
    - 現況〔實作：#288〕：照上面兩條改了，從寫入拿掉的檢查列在 [21](../cross-cutting/21-relations.md) §4「問題的分級」的現況；寫入回應的 `validation` 照舊附上這些 error。
  - ~~Scenario 的步驟順序不是 `Given* → When+ → Then+`（spec-tool 也是寫入時拒絕）；~~ D331 之後步驟分成三段，結構上就是合法的順序，不需要這項檢查（下方「內部模型和 Gherkin 分開」）〔推得：D331〕；Scenario 的 `when`、`then` 是空的照樣拒絕；
  - 關係的目標存在但種類不在允許範圍內，或同一個關係重複；只檢查這次寫入新加的關係；原本就有、因為目標改變~~（例如 Rule 和 Clause 互轉）~~或繞過服務而變成種類不對的關係，牽涉其他資源，照 D110 只產生診斷〔推得：D110、D250〕（2026-12-18 由 D472 修訂：種類不對是 B 級，不擋寫入；同一個資源裡重複的關係是 A 級，照舊拒絕）；
  - Rule 的 `constrains` 指向自己的 `parent`（同一個資源本身就看得出來）〔推得：D336〕（2026-12-18 由 D472 修訂：B 級，不擋寫入）；
  - Rule 的 `constrains` 指向這條 Rule 自己（同一個資源本身就看得出來）〔推得：D336、D250〕（2026-12-18 由 D472 修訂：B 級，不擋寫入）；
  - 錨點的種類和目標的組合不允許（§7.3）；
  - 決策表本身不一致：~~`when` 用了不在自己 domain 裡的值、~~（2026-12-18 由 D472 拿掉：D343 之後表沒有 domain）引用不存在的條件或輸出、domain 是空的、規則 ID 重複、deny-overrides 沒有指定 deny 值、`guards[]` 引用不存在的輸出或不在輸出 domain 裡的值（§8）。
    - ~~決策表改用 `bedrock/decision` 的格式（D326），寫入時拒絕的清單照新格式改寫，由 W-03 的設計定案〔待討論〕。~~ 2026-12-08 由 D343 修訂：決策表存 SpecDesk 自己的格式，分析時才編譯成 `bedrock/decision` 的格式〔共識：D343〕；寫入時拒絕的清單照 SpecDesk 的決策表格式改寫~~，由 W-03 的設計定案〔待討論〕~~，2026-12-09 定下，見 §8「SpecDesk 的決策表格式」〔推得：D250、D343〕。
  - 例外：引用 Lifecycle 的條件或錨點用了不存在的名稱，牽涉另一個資源，算目標不存在，照 D110 處理，不在寫入時拒絕。D323 之後引用存元素的內部 ID，同樣照 D110〔推得：D110、D323〕。
    - 寫成 `key` 和寫成 ID 的分別：MCP 輸入把 Lifecycle 的引用寫成 `key`、解析不到時，整批拒絕（D323、D342，§7.3）；寫成 ID、但那個 ID 不存在時，照 D110 寫入成功，validate 報 error、擋 merge〔共識：D453〕。
    - 2026-12-18 D472 之後照舊：`key` 解析不到是 A 級（存不成 ID），ID 不存在是 B 級，性質不同〔推得：D472〕。
  - **例子的輸入超出名詞宣告的範圍**〔共識：D314〕：是例子寫錯，在寫入或驗證時拒絕，照這一條的原則判斷是哪一種。和「公式在輸入都在範圍內時算出超出範圍的結果」不同，後者是已知矛盾（§7.4）。
    - ~~照這一條的原則，例子和它引用的名詞在同一個資源裡時寫入拒絕，在不同資源時是 validate 的錯誤；但例子表存在哪個資源（Scenario、Rule 或別的地方）D312 沒有寫明，validate 的錯誤擋不擋 merge 也沒有寫明，要在實作的工作項目裡提出。~~ 2026-12-07 由 D318 回答：例子表是 Scenario 的結構化形式，名詞在別的資源（定義類 Rule；D321 之後是名詞節點），所以例子的輸入超出名詞宣告的範圍是 validate 的錯誤，比照 D110 擋 merge，不在寫入時拒絕〔共識：D318〕。
  - **例子表本身形狀的錯誤**〔推得：D250、D318〕：同一個 Scenario 內就看得出來的錯誤（例如綁到同一個名詞兩次、~~欄位和列數不一致~~ 列缺少某個輸入欄的值），照這一條的原則在寫入時拒絕。
    - 2026-12-18 由 D472 修訂：綁到同一個名詞兩次是同一個資源裡的重複，A 級，照舊拒絕；列缺少欄位要的值是 B 級，不擋寫入、擋 merge（匯出不會缺值的理由照舊）〔共識：D472〕。
    - 例子的更新〔共識：D453〕：「欄位和列數不一致」是 D356 以前的例子；現在的列以欄 ID 為 key（下面「例子表」），寫入時拒絕的是列缺少某個輸入欄的值這類錯誤，完整的清單見下面例子表的「寫入時拒絕」。

- **關係**：
  - `motivates`：Story→Feature。
  - `demonstrates`：Scenario→Rule、~~Clause、~~Feature~~、Contract~~（D336）。這是規格關係，不代表測試覆蓋。
  - `constrains`：~~Contract／Clause→Feature／Rule~~ Rule→Feature、Rule（D336）。
- **沿用 spec-tool 的結構驗證**〔推得：D165〕（spec-tool `src/v1/storage.ts`、`client.ts`、`scenario.ts`，見 [spec-tool 調查](../research/spec-tool.md)）：
  - ~~`constrains` 的目標：Contract 只能指向 Feature；Clause 可以指向 Feature 或 Rule。Clause 寫了 `constrains` 時完整取代 Contract 的範圍，不是聯集。~~ D336 之後 Rule 的 `constrains` 指向 Feature 或 Rule，加在所屬的 Feature 之外，沒有預設範圍可以取代〔共識：D336〕。
  - 關係至少要有一個目標：Story 的 `motivates`、Scenario 的 `demonstrates`~~、Contract 的 `constrains`~~；~~Clause~~ Rule 的 `constrains` 有寫就不能是空的。
  - Scenario 的 title 和每一步的文字都只能一行；「一行」不含任何換行字元（Unicode 的強制斷行字元：LF、VT、FF、CR、NEL、U+2028、U+2029；spec-tool 拒絕其中的 CR、LF、U+2028、U+2029）〔推得：D165〕。D331 之後「每一步的文字」指步驟片段陣列匯出後的文字：文字片段不能有換行字元，名詞引用顯示的 `title` 本來就是一行〔推得：D165、D331〕。
  - Feature~~ 和 Contract~~ 的 title 也只能一行〔共識：D253〕。
  - ~~步驟的關鍵字只存 `given`、`when`、`then`；And、But 是匯出時的呈現。~~ D331 之後步驟存在三段裡，沒有關鍵字欄位；And、But 照樣是匯出時的呈現〔推得：D331〕。
- **Rule、Clause 的 ID 和刪除**（2026-12-07 起 Rule、Clause 不再內嵌，D321；下面劃掉的是內嵌時的規則）：
  - Rule~~ 和 Clause~~ 的 ID 也由工具配發，呼叫端不能指定〔推得：D134、D165〕；換 Feature~~、Rule 和 Clause 互轉~~都不改 ID（spec-tool 的規則，見 [spec-tool 調查](../research/spec-tool.md)）〔推得：D165〕。
  - ~~Rule 和 Clause 互轉之後，其他節點指向它、但種類不再允許的關係（例如 Clause 的 `constrains` 指向轉成 Clause 的節點），牽涉其他資源，照 D110 只產生診斷，不擋這次寫入〔推得：D110、D250〕。~~ D336 之後沒有互轉。
  - **搬移和重排**〔推得：D321、D67〕：搬到另一個 Feature 只改 `parent`，重排只改 `rank`，ID 不變，只寫這條 Rule 的檔案；批次寫入的建立和搬移用位置（最前、最後、某條 Rule 之前或之後）表示，不寫 `rank`（上面「`rank`」）。Feature 的 `update` 不碰它的 Rule，Feature 的資料也不帶 Rule；要一次建立 Feature 和它的 Rule，就在同一批裡分別建立，用暫時代號連起來（[24](../cross-cutting/24-mcp-skills.md) §1）。
  - ~~兩個檔案有同一個內嵌節點 ID 時，寫入只拒絕這次新加進來的重複；既有的重複由 validate 產生診斷、擋 merge，可以從其中一個檔案直接拿掉那一份（另一份還沒刪除時），不留刪除標記〔共識：D255〕。~~
    - ~~「另一份還沒刪除」指那一份本身沒有刪除標記，而且所在的 Feature 或 Contract 也沒有軟刪除〔推得：D58、D255〕。~~
    - ~~兩個變更集可能各拿掉不同的一份，合起來讓 ID 完全消失；所以 merge 前的驗證要確認目標分支上存在的內嵌節點 ID，在 merge 結果裡仍然存在（可以是軟刪除），否則擋 merge〔推得：D252、D255〕。~~
    - 2026-12-07 由 D321 拿掉：ID 就是檔名，同一個 ID 出現在兩個檔案在格式上不可能；ID 消失的檢查併進資源檔不見的檢查（[21](../cross-cutting/21-relations.md) §4）〔共識：D321〕。
  - 「新加的關係」以節點判斷：搬到另一個檔案的 Rule~~ 或 Clause~~，原本就有的關係不算新加〔推得：D110、D250〕。D321 之後搬移只改 `parent`，同樣不算新加〔推得：D110、D321〕。
  - ~~刪除 Rule 或 Clause 是軟刪除：帶刪除標記留在檔案裡，可以用同一個 ID 復原；指向它的關係照 D110 的「已軟刪除」只產生警告；讀取、匯出和交接預設排除已刪除的節點〔共識：D252〕。~~ 2026-12-07 由 D321 修訂：Rule、Clause 是自己的資源，軟刪除照一般的 D58〔共識：D321〕。
- **規則**：Rule~~ 和 Clause~~ 有明確的 owner（D336 之後就是所屬的 Feature）；Feature 不一定要有 Story 或 Scenario。~~獨立的 Contract 只用在跨 Feature、又需要獨立治理的情況~~：2026-12-03 改成下一條的統一規則，拿掉「獨立治理」的說法，因為沒有機制支撐（D260）。
- **Contract 的使用時機**〔共識：D260〕：~~Contract 只用在兩種情況，其他一律寫成所屬 Feature 的 Rule：~~
  1. ~~OpenAPI 表達不了的外部契約，例如 CLI、檔案格式、SDK 介面、事件（D141）。HTTP 介面的形狀一律寫在 OpenAPI，不另外寫成 Contract；schema 表達不了的 HTTP 行為約束屬於這一種（OpenAPI 表達不了的外部契約），寫成 Clause，用 `governedBy` 指向 operation（見 [16](16-api-contract.md)）〔共識：D141、D260〕。~~
  2. ~~同時適用於多個 Feature 的義務，用 `constrains` 表達。~~
  - ~~這條規則取代原本三處互相衝突的說法：上一條的「跨 Feature、又需要獨立治理」、D141 的「只用在外部契約」，和 §7.4 lint 原本的「空的狀態機改寫成 Contract、Clause」。~~
  - ~~Rule 和 Clause 要不要合併成一種節點，見 §9〔時機已定：D260〕。~~ 2026-12-07 改成基礎重構期間決定，見 §9〔時機已定：D322〕。
  - **2026-12-08 由 D336 改寫**〔共識：D336〕：Contract 和 Clause 拿掉，D260 的兩種用法都寫成 Feature 的 Rule：
    1. OpenAPI 表達不了的外部契約（CLI、檔案格式、SDK 介面、事件，D141）寫成介面 Feature（例如「MCP 介面」「commit trailer 格式」）的 Rule。HTTP 介面的形狀照舊寫在 OpenAPI；schema 表達不了的 HTTP 行為約束寫成 Rule，~~用 `governedBy` 指向 operation~~（2026-12-18 由 D463 修訂：Rule 錨在語意操作上，API operation 宣告它實現的語意操作）（見 [16](16-api-contract.md)）。
    2. 同時適用於多個 Feature 的義務，寫成所屬 Feature 或共用政策 Feature 的 Rule，用 `constrains` 連到其他 Feature 或 Rule。
  - 介面 Feature 的 Rule 在 D334 的 ~~Partition~~ 應用分配（D407；2026-12-19 由 D475 修訂：Partition 改成應用）做好之前標「不需要 UI」（`uiNotNeeded`）：這是撰寫指引，寫進 skill（P1-29、W-03j），不是機械檢查的規則〔共識：D336〕。
  - 依據是 F-B6 的對照：uiux dogfood 的 430 條 Clause 有 90% 自己寫範圍，互轉從來沒有發生；S 模型表達不了「某個 Feature 自己的規則又約束別的 Feature」，範圍擴大要互轉，繼承的範圍改變也不進 Impact（[F-00 設計提案](../research/f00-foundation.md) §7）〔背景〕。
- **領域定義和非功能需求**〔共識：D267〕：
  - ~~dogfood 期間，領域定義寫成定義類的 Rule，集中在一個 Feature，加上一個最小的標示，讓覆蓋排除這些 Rule（§6）。~~
  - ~~標示是 Rule 上的選填欄位 `definition: true`，Clause 沒有這個欄位；測試依據覆蓋（§6）和 UI 需求覆蓋（D84）都排除它；照常可以被 `{{ref}}` 引用，也照常進 Impact〔共識：D280〕。~~
  - 2026-12-07 由 D321 修訂上面兩條：領域定義寫成名詞節點（只有文字定義的名詞），不是 Rule，不需要排除的標示〔共識：D321〕。
  - 非功能需求寫成 Rule，驗證依據是「其他、人接受」（§6，D264）。
    - 寫法〔共識：D471〕：不加新格式。指標寫成名詞（`duration`、帶單位的數值），門檻寫成常數公式，要求寫成 Rule 的 Predicate，門檻之間的一致性寫成性質（門檻都是常數時證得出來）；實測照舊是「其他、人接受」。寫進 skill（[research/modeling-extension](../research/modeling-extension.md) §8）。
  - ~~要不要有專用的定義資源，見 §9〔時機已定：D267〕。~~ 2026-12-07 由 D321 決定：要，就是名詞節點〔共識：D321〕。
- **Gherkin 限制**：步驟順序是 `Given* → When+ → Then+`，每一步一行；不支援 Background、Outline、表格。
  - **內部模型和 Gherkin 分開**〔共識：D331〕：Scenario 的內部模型依需要重新設計（例如步驟可以帶參數、綁到名詞），不再等於 spec-tool 的 Gherkin 子集；Gherkin 只是匯出格式，匯出負責展開成合法的子集，這一條的限制（步驟順序、每一步一行、不支援 Background、Outline、表格）和下面的最小匯出照舊是匯出結果的限制。
    - ~~內部模型的欄位、步驟參數怎麼綁到名詞、寫入時要不要照舊檢查步驟順序，由 F-00（基礎）和 W-03 的設計定案〔待討論〕。~~ 2026-12-08 照 F-00 設計提案 §5 定下基礎，例子表和值的佔位由 W-03 定：
    - **三段步驟**〔推得：D331〕：Scenario 存 `given`（可以是空的）、`when`、`then`（各至少一步）三個步驟陣列。Gherkin 的 `Given* → When+ → Then+` 直接是結構，寫不出不合法的順序，寫入時不需要檢查順序，也沒有關鍵字欄位。
      - 寫入時省略 `given` 等於空陣列，存的時候補成 `[]`；存檔一定有 `given`、`when`、`then` 三段，沒有 `given` 的存檔（繞過服務）是 validate 的 error：存放格式只有一種寫法〔推得：D331〕。
    - **步驟文字是片段陣列**〔推得：D324、D331〕：步驟是 `{ text: <片段陣列> }`，片段是文字，或指向名詞的引用（匯出時換成名詞的 `title`；名詞改了 Scenario 受影響，D147）。步驟只能引用名詞，不能引用 Rule。這是沒有例子表的 Scenario「綁到名詞」的方式。
      - 片段的形狀和寫入時的正規化照 [21](../cross-cutting/21-relations.md) §2「片段的形狀」，以一步為單位：相鄰的文字片段合併、空字串拿掉，至少一段去掉空白後不是空的文字，一步最多 100 個不同的引用；文字片段裡像內部 ID 的字串一樣由 validate 提示。引用的目標不存在、種類不對（不是名詞）擋 merge，已軟刪除只警告，是 21 §2「Scenario 步驟的引用 → 名詞」的一般規則〔推得：D110、D324、D331〕。
    - ~~值的佔位（匯出時換成例子列的值）是另一種片段，指向定義的 ID，只在有例子表、而且那個定義列在例子表的欄時合法；細節由 W-03 的設計定案〔待討論〕。~~ 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §2.5 定下：
      - **值的佔位**〔推得：D250、D328〕：步驟片段多一種 `{ "value": <例子表的欄 ID> }`，匯出時換成那一列的值。只能指向這個 Scenario 例子表的欄，不能指向沒列在表裡的公式：匯出的值會被產品測試當成預期，預期值要從需求寫（D328 第 3 點）。
      - 寫入時拒絕（步驟和例子表在同一個 Scenario）：Scenario 沒有例子表；欄 ID 不是這個例子表的欄；指向預期欄、但有列沒寫那個預期（匯出會缺值）。F-06 的 `semantic.step_value_not_supported` 拿掉〔推得：D250〕。
        - 2026-12-18 由 D472 修訂：有列沒寫步驟引用的預期欄的值是 B 級，不擋寫入、擋 merge〔共識：D472〕。
      - 指向欄而不是定義（欄已經涵蓋決策表的輸出和 Lifecycle 欄）、匯出的值的格式、MCP 的 `{{value:<欄的名稱>}}` 寫法是實作細節。
      - Rule 的 statement 的數值片段（[21](../cross-cutting/21-relations.md) §2「數值片段和純文字片段」）是另一種片段，名稱是 `number`，不是值的佔位；步驟裡不能有數值片段〔推得：D413〕。
    - MCP 可以把步驟寫成字串，照 [21](../cross-cutting/21-relations.md) §2 的字串寫法解析〔推得：D324〕。
      - 字串可以是整個步驟（`"given": ["購物車裡有 {{ref:coupon}}"]`），也可以是步驟的 `text`（`{ "text": "…" }`）：兩者都是存片段陣列的位置寫成字串，和 statement 接受字串相同（24 §1 把 Scenario 的步驟列在接受字串的位置裡）〔推得：D342〕。
  - 〔共識：D66〕D59 之後 Gherkin 只是匯出格式。內部用 JSON 儲存步驟，~~關鍵字是一個不帶語言的欄位（例如 `"keyword": "given"`）~~ D331 之後是不帶語言的三段（上面）〔推得：D331〕；匯出時可以選擇關鍵字的語言，預設英文；步驟文字不限語言。
  - **第 1 階段的最小匯出**〔共識：D250〕：
    - 透過 API 匯出，範圍是一個 Feature~~ 或一個 Contract~~（D336）；第 1 階段從變更集讀，從長期分支讀等交接（P1-16）需要讀 Git 物件時一起做〔推得：D250〕；一個範圍一個 `.feature` 檔，`Feature:` 標頭用 Feature~~ 或 Contract~~ 的 title。
    - 每一段的第一步用那一段的關鍵字（Given、When、Then），其餘用 And〔推得：D66、D331〕。
      - 步驟的文字照讀取的顯示（[21](../cross-cutting/21-relations.md) §2「顯示」，D258）接成一行：文字片段原樣，名詞的引用換成名詞的 `title`。名詞已軟刪除時照樣用它的 `title`（已軟刪除的目標只警告，D110）；名詞不存在時寫 ID，和不存在的 `demonstrates` 目標照列一樣由 validate 標出；目標種類不對時寫它的顯示文字〔推得：D110、D250、D258〕。
      - 接起來的步驟不是一行（引用目標的顯示文字有換行，例如步驟引用了 title 可以多行的 Story，這是種類不對、validate 擋 merge 的 error）時整個匯出拒絕，和範圍內的 Scenario 不合法時一樣，不產生讀回來和寫出去不同的檔案；寫出來會被讀成另一個關鍵字的檢查也看接起來的文字〔推得：D165、D250、D331〕。
      - 例子表有列缺值時整個匯出拒絕，列出缺值的列，不跳過那幾列〔共識：D552〕。
    - 內容是 `demonstrates` 範圍內節點（Feature 本身和它的 Rule~~；Contract 本身和它的 Clause~~）的手寫 Scenario。每個 Scenario 帶 `@spec:id:<id>` 和每個 `demonstrates` 目標的 `@spec:demonstrates:<id>` tag（已軟刪除的目標不列，範圍外的目標照列〔推得：D252〕），沿用 spec-tool 的寫法和只有這兩種 tag 的限制。
      - 例子表的列是例外：每一列匯出成自己的 Scenario，帶 `@spec:id:<列的 ID>`，另外加 `@spec:examples:<Scenario ID>`〔共識：D321〕。
    - 關鍵字語言是參數，預設英文；只接受 Gherkin 官方支援的語言代碼。
    - ~~步驟順序在寫入時就檢查（見下方「寫入時就拒絕的錯誤」），匯出時不會遇到不合法的 Scenario。~~ D331 之後步驟的三段在結構上就是合法的順序，匯出時不會遇到不合法的 Scenario〔推得：D331〕。
    - 匯出結果要能被標準的 Gherkin parser（`@cucumber/gherkin`，當 devDependency 用在測試）解析。
    - 模型衍生的 Scenario（§7.5）由參數另外要求，輸出成另一個檔案，tag 見 §7.5。
      - 要附哪些 Lifecycle 的衍生檔，照 [18](18-handoff.md) §2.1 交接的展開規則：範圍內沒刪除的 Rule~~、Clause~~ 錨定的 Lifecycle、決策表條件引用的 Lifecycle，加上匯出的手寫 Scenario 的 `eventPath` 用到的 Lifecycle；每份 Lifecycle 一個 `.derived.feature` 檔〔共識：D285〕。
    - 不做 Background、Outline、表格和反向匯入。
  - **例子表**〔共識：D312〕：例子表存成結構化內容，每一列綁到名詞；匯出 Gherkin 時每一列展開成一個 Scenario，維持上面不支援表格和 Outline 的限制。
    - 例子表是 Scenario 的結構化形式：一列是一組綁到名詞的值，照樣用 `demonstrates` 指向 Rule〔共識：D318〕。
      - 2026-12-09 由 D354 擴充：值也可以綁到 Lifecycle member 的狀態（下面「Lifecycle 上的位置」）〔共識：D354〕。
    - 每一列是 Scenario 的內嵌節點，ID 由工具配發 UUIDv7；匯出的 tag 見上面的最小匯出〔共識：D321〕。
      - 2026-12-09 由 D356 修訂：呼叫端可以帶回列的 ID（下面「列的身分」）〔共識：D356〕。
    - 列可以引用範例資料當值（[19](19-test-cases.md) §4）〔共識：D333〕。
    - ~~例子表和列的欄位、列的軟刪除和更新時照 ID 保留的規則、匯出的 title，由 W-03 的設計定案〔待討論〕；W-03 設計第二版 §2.5 的形狀是草案。~~ 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §2.4 定下：
      - **欄**〔推得：D318、D343、D354〕：Scenario 的選填欄位 `examples` 有 `inputs`、`expects`、`rows`。輸入欄指向名詞（`{ noun }`）或 Lifecycle 的 member（下一條）；預期欄指向公式、Predicate 或決策表的輸出（`{ output: <輸出 ID> }`）。欄是帶 ID 的元素、列以欄 ID 為 key，是實作細節（決策表的輸出和 Lifecycle 欄用定義 ID 表達不了）。
        - 有 `definedBy` 的名詞只能是預期欄（`{ noun }`），當輸入欄是 B 級；值是照定義算出來的 actual 和作者填的 expected 比對〔共識：D468〕。
        - 預期欄、結果欄和 after 欄都可以寫「求不出值」〔共識：D578〕（還沒實作，寫法實作時定）：和「沒有值」（null）不同，算出任何值或算出沒有值都是不符；要讀的輸入欄不在表裡時照舊是未完成。
      - **受測的操作和結果**〔共識：D464〕：帶例子表的 Scenario 最多一個受測的操作，寫在 `when`；`eventPath` 描述之前的情境，路徑上的值照 D355 不變。操作的序列寫成好幾個 Scenario。例子表多兩種預期欄 `{ outcome }`（預期的結果）和 `{ after: 名詞 }`（預期操作後的值）；輸入欄是操作前的名詞值和 `params`。actual 由模型算：結果照 §7.4「操作的結果」；`changes` 沒列的名詞等於操作前的值，列了而且有 `effect` 的照 `effect` 算，列了但沒有 `effect` 的是「已表達、模型不可驗」；例子列手填的 after 只當 expected。結果接回 §6「範例的目標、命中和斷言」。例子見 [research/modeling-extension](../research/modeling-extension.md) §1.7。
        - 2026-12-21 由 D490 補充〔共識：D490〕：受測的操作是 `when` 步驟的 `ref` 片段指向的操作（存操作 ID，MCP 寫 `{{ref:<操作 key>}}`）；只有 `when` 裡指向操作的 ref 算受測，`given`、`then` 的 ref 指向操作是種類不對。帶例子表的 Scenario 的 `when` 指向兩個以上的操作是 B 級。結果欄顯示成 `outcome`，after 欄顯示成 `after.<名詞 key>`，MCP 的 `expect` 和步驟的 `{{value:…}}` 用這個名稱；結果存結果 ID，MCP 寫結果的 key，依受測的操作解析；和別的欄的顯示名稱相同時照 D377 改用 ID 寫。
        - 實作時的判讀〔推得：D464、D468、D472、D490〕：`params` 是一般的 `{ noun }` 輸入欄；沒有受測的操作（`when` 沒有任何 ref 片段）卻寫了 `{ outcome }`、`{ after }` 是 A 級；after 欄和輸入欄是同一個名詞不算重複；actual 的 after 跟著 actual 的結果算，不跟手填的結果；`{ after }` 指向有 `definedBy` 的名詞時，actual 用操作後的值重算定義（D468：下游用算出來的值）；list 名詞的 after 照 `effect` 的 `map` 逐項算；`eventPath` 和受測的操作觸發的事件的關係留到建模擴充第 6 步；「已表達、模型不可驗」的粒度比照 `example.not_evaluable`（每列每欄一筆，D 級）。
        - 系統自己挑的名詞（結果的 `choices`，§2「操作」）〔共識：D524 (7)〕：它是一般的輸入欄，列寫實際挑到的值。算出的結果沒有挑它的列一定寫 `null`，名詞的型別一定有值時也可以寫；寫了值，或有挑它卻寫 `null`（型別一定有值時），或值不符合限制（`choice`、`fresh`），都是 `example.mismatch`，位置是那一格 `/examples/rows/<n>/values/<欄 ID>`。例如沒有人有空的列，「選到的主持人」寫 `null`。
          - 求不出是哪個結果的列不判斷；預期的結果由外部系統決定時，看列寫的那個結果〔推得：D489 (3)、D524 (7)〕。
          - 結果挑了它、例子表卻沒有它的輸入欄，是未完成（`example.not_evaluable`，位置是 `/examples/inputs`，一個名詞一筆）；限制求不出值的也是未完成〔推得：D312、D524〕。
        - 實作時的判讀〔推得：D314、D455 (3)、D463 (1)(3)、D464〕：`source: "environment"` 的結果由外部系統決定，模型算不出（D463 (1)(3)、D455 (3)）：預期的結果是它、而且和模型合成的結果不同時，~~結果欄和這一列的 after 欄都是「已表達、模型不可驗」，不報不符~~ 當成外部系統這次回了它，結果欄不比，after 欄照它算；它的事件不能發生而換成別的結果時是不符；至少一個 after 欄而且都相符，才算這個結果有例子通過〔共識：D578〕（2026-12-29 實作；細節見下面）。`effect` 在操作前的值都在宣告範圍內時算出超出名詞範圍的值，是已知矛盾，比照公式的 `formula.result_out_of_range`。
          - 由環境決定的結果，例子列的細節（2026-12-29）〔推得：D578、D493 (2)、D476〕：模型自己算出的就是它時（別的結果換成它），照一般的比對。看不出它的事件能不能發生時，結果欄和 after 欄求不出。結果欄不比，所以結果的合成經過的錨點、分支只算命中，不算有預期值；after 欄的不符指向算它的 `effect`。它列在 `changes`、沒有 `effect` 的名詞照舊是「已表達、模型不可驗」。例子表的檢查標示不因為不比的結果欄而拿掉，也不把它算成比對了一個值。D531 的「有例子列選到」照舊只看模型自己選到的結果。沒有拿來和填的值比對的求值，不算「列求值到這個定義」（證據層級，D265），也不記邊界覆蓋的比較，只記命中：結果的合成、給齊了輸入的表有沒有落在不可能的組合裡的檢查（D380，落在裡面照舊是已知矛盾），和求不出而把這一列排除的 invariant（D355）。同一個定義或表另外被預期欄、`effect` 或求得出的 invariant 讀到時照舊算。
          - ~~現況〔實作：#296〕（建模擴充第 6 步接上 Lifecycle 時會改）：`whenUnavailable` 引用的結果暫時和 `source: "environment"` 一樣當成模型算不出。D463 (3) 是事件不可用時操作改回這個結果；第 6 步把受測的操作觸發的事件接上 Lifecycle 之後，模型才判斷得了事件可不可用。~~ 2026-12-21 由第 6 步改寫〔共識：D463 (3)、D493 (2)〕：`whenUnavailable` 引用的結果由模型算，不再當成算不出。合成出的結果觸發的事件有任何一個在操作之前的快照不可用時，整個結果換成 `whenUnavailable`（照狀態分開寫時取哪一項見 §7.4「事件不可用」，D578，還沒實作），原本的事件全部不發生；好幾個不可用時取 `outcomes` 順序最前面的；換成的結果照同一條規則再換，遇到循環求不出。
            - 同一份 Lifecycle 的好幾個事件〔共識：D494〕：一個結果對同一份 Lifecycle 觸發的事件照 `events` 的順序走，第一個在操作之前的快照判斷可不可用，後面的在前一個走完的快照判斷；任何一個不可用，照 D493 (2) 換掉整個結果。不同的 Lifecycle 各自從操作之前的快照判斷。走到不可用的事件就停，同一份 Lifecycle 後面的事件沒有快照可以判斷，不算進「好幾個不可用」〔推得：D494、D493 (2)〕。
            - 操作之前的快照〔推得：D464 (1)、D493〕：`eventPath` 永遠描述操作之前的情境。一份 Lifecycle 的候選快照：有它的狀態欄時，是狀態欄給的狀態都在裡面的可達快照；沒有時是 `eventPath` 走完的快照；兩者都沒有時是全部可達的快照。事件在全部候選都可用就是可用，全部都不可用就是不可用；有的可用有的不可用時，每個候選快照各自照上面的規則換結果，全部換成同一個結果才算得出，換成不同的結果時求不出（`example.not_evaluable`，D 級）；同一份 Lifecycle 的好幾個事件從每個候選各自依序走（D494）。同一個結果 `creates` 這份 Lifecycle 時從初始狀態判斷（D493 (3)）。
              - 依據〔推得：D312、D381、D463 (3)〕：候選快照比照 §7.3 `{ state, in }` 在例子列的值（先用狀態欄，沒有時用 `eventPath` 走完的快照，兩者都沒有時照 D312 第 5 點是未完成）。事件可不可用和讀狀態不同：全部可達的快照結論一致時，答案和這一列不知道的狀態無關，所以算得出；結論不一致時才和讀不到狀態一樣是未完成。換成的結果也照這個道理：上面「全部換成同一個結果才算得出」，例如沒有狀態欄、一部分候選停在第一個事件、一部分停在第二個事件，兩個事件的 `whenUnavailable` 是同一個結果時，每個候選都換成它，算得出〔推得：D493 (2)、D494〕。
              - Lifecycle 不存在、已軟刪除或模型不合法時〔推得：D312、D381、D472〕：不知道這一列的狀態，照 D312 第 5 點、D381 是求不出（`example.not_evaluable`）；Lifecycle 本身的問題由操作上的結構檢查報（`operation.event_lifecycle_missing`、`operation.event_lifecycle_deleted`）。
            - 操作後的快照〔共識：D493 (1)(3)〕〔推得：D493〕：跟著實際的結果（換過之後的）觸發的事件，從操作之前的候選快照依序走；`creates` 的 Lifecycle 從初始狀態開始再走。操作後讀狀態（例如 after 欄的名詞由讀 `{ state, in }` 的 Predicate 定義）時狀態不只一個就求不出。這個快照算 D355 (1) 的「列經過的快照」，錨在它上面的 invariant 用操作後的值檢查（下面「落在錨定處的列」）。
            - `creates` 的例子列〔共識：D493 (3)〕：測建立操作的例子表又寫了那份 Lifecycle 的狀態欄或 `eventPath` 是 B 級（建立之前主體還不存在）。
            - `eventPath` 經過被操作觸發的事件〔推得：D463 (4)、D381〕：那一步照觸發它的操作推出的 guard（§7.4）檢查，用那一步的值；不在區域裡是已知矛盾，缺輸入照 D381 是未完成。
            - 現況〔實作：#298〕：`example.model_unverifiable` 不再用在 `whenUnavailable` 引用的結果；結果被換掉時 `example.mismatch` 的訊息寫明換掉了哪個結果；循環、候選有的可用有的不可用、不可用卻沒有 `whenUnavailable` 時是 `example.not_evaluable`。`creates` 的例子列是 `example.created_lifecycle_state`（error，位置是狀態欄的 `/examples/inputs/<i>/source` 或 `/eventPath`）。`eventPath` 經過被觸發的事件不在推出的 guard 裡是 `example.mismatch`（`layer: "operation"`），缺輸入是 `example.not_evaluable`，位置是 `/eventPath/events/<i>`。操作後的快照讓列落在錨定處時，invariant 的訊息寫「操作之後這一列在…」；同一個錨點操作前也在範圍裡時，結果只記一次。同一份 Lifecycle 的好幾個事件依序判斷（D494），走到一半不可用時換掉整個結果，前面的事件也不發生。候選快照照事件停下的位置分組各自換結果，遇到第一組換成不同的結果或求不出就停；只有一部分候選求不出（例如遇到循環）時，訊息寫出是哪些候選狀態。只看幾個資源的驗證寫到 Scenario 時，一起讀受測的操作觸發的、建立的 Lifecycle 和觸發路徑上事件的操作。
        - 實作時的判讀〔推得：D314、D487〕：`effect` 算出的 list 違反參照完整性（識別重複、ref 指不到）也是 `example.effect_out_of_range`（C 級）。D487 管的是作者寫的資料；`effect` 算出的值是模型的行為，照 D314 是已知矛盾。
        - 實作時的判讀〔推得：D377、D490 (2)〕：結果欄 `{ outcome: true }` 沒有 ID 寫法，比照 §7.3 的操作欄：和別的欄的顯示名稱都是 `outcome` 時（例如名詞叫 `outcome`），只拒絕用名稱寫的那一欄；那一欄用 ID 寫、兩欄在 `values`、`expect` 和 `{{value:…}}` 都寫欄 ID 就寫得進去，讀回也寫 ID。after 欄和別的欄撞名時（例如決策表叫 `after`），照 D377 用 ID 寫，讀回也寫 ID。
        - 現況〔實作：#296〕：預期欄存 `{ outcome: true }`、`{ after: <名詞 ID> }`，MCP 在 `expects` 寫 `{ outcome: true }`、`{ after: <名詞名稱> }`，在 `values`、`expect` 和 `{{value:…}}` 寫顯示名稱，讀回同樣寫法，原樣寫回存的內容不變。`when` 的 ref 片段允許指向名詞和操作，`given`、`then` 只允許名詞（`validation.target_kind`）；用名稱寫的引用在 `given`、`then` 指到操作是寫入拒絕。A 級：沒有受測的操作卻有結果欄、after 欄（`semantic.examples_invalid`）。B 級：`example.operation_multiple`（`when` 指到兩個以上的操作）、`example.operation_missing`（`when` 有 ref 但沒有指到操作）。結果照 §7.4「操作的結果」合成；after 欄不符、結果欄不符是 `example.mismatch`，`effect` 超出範圍是 `example.effect_out_of_range`（已知矛盾），同一個結果的兩筆 `effect` 對同一個名詞算出不同的值是 `example.effect_conflict`（已知矛盾，D464 (2)；結構檢查在建模擴充第 7 步；列的狀態是 `conflict`，和 `effect_out_of_range` 的 `outOfRange` 一樣是已知矛盾的狀態；錨在操作上的 invariant 讀到它時的處理見下一條），「已表達、模型不可驗」是 `example.model_unverifiable`（未完成），列的結果的狀態是 `unverifiable`；擋住結果的只有只有文字的錨點時，結果欄和跟著結果的 after 欄也是 `example.model_unverifiable`（D455 (3)、D489 (1)）。`effect` 只寫、沒讀的名詞不用是輸入欄；沒有任何結果的 `changes` 列的名詞，結果求不出時 after 也等於操作前的值（D463 (1)）。決策表的操作欄的值是受測的操作（§7.3 的現況）。Gherkin 匯出結果欄寫結果的 `code`（比照 enum 寫傳輸值）。
          - 錨在操作上的 invariant 的 Predicate 讀到 `example.effect_conflict` 的名詞時，錨點不算依據〔推得：D355 (3)、D464 (2)〕：D464 (2) 把同一個結果的兩筆 `effect` 算出不同的值定為已知矛盾，矛盾在 Predicate 依賴的名詞（操作後的值）上；D355 (3) 的「沒有已知矛盾」只看 Predicate 和它依賴的公式、名詞上的已知矛盾，不論矛盾從哪裡來，所以這個錨點不成立。比照 `effect_out_of_range`、`formula.result_out_of_range` 的列在範圍檢查裡的做法。
            - 那一列留在錨點的範圍裡（狀態是已知矛盾），不當成求不出 Predicate 而依位置排除〔推得：D355 (3)〕：D355 (3) 寫「不論矛盾來自範圍內的列」，讀到已知矛盾的列在範圍裡、讓錨點不成立，D355 (2) 排除的求不出是缺值、算不出值的列。現況〔實作：#296〕。
          - 2026-12-21 由 D495 (2) 補充〔共識：D495 (2)〕：同一個結果的好幾個 `effect` 用 `map` 改同一個 list 名詞時以欄位為單位：只比兩個都改的欄位，after 的每個欄位取改它的 `effect` 算出的值，沒有 `effect` 改的欄位照抄。不是 `map` 的 `effect`（整個 list 一起設定）算改了每個欄位，和任何 `map` 的 `effect` 都重疊〔推得：D495 (2)〕。現況〔實作：#299〕：例子列的 after 和 `example.effect_conflict` 照這個算，訊息列出不一致的欄位。模型上的比對見 §7.4「結論衝突的比對」，例子列和模型兩邊都報（D482 (2)）。
          - `edit` 和整份換掉〔共識：D518 (2)〕：同一個結果的好幾個 `effect` 先合成一個再算。移除取聯集；新增的都加進去；改的以欄位為單位比，只比兩個都改到的那一筆。
            - 一個移除、另一個改到同一筆（`map` 改每一筆，也算改到）是 `effect.conflict`、`example.effect_conflict`（C 級）。
            - 都往宣告 `ordered` 的清單新增（`effect.add_order_unknown`），或一個整份換掉、另一個用 `map` 或 `edit`（`effect.replace_and_edit`），是 B 級，位置是操作的 `/outcomes/<i>`。
            - 兩個 `effect` 新增寫法相同的一筆，操作後是兩筆，列成資訊（`effect.add_repeated`）。
            - 識別值重複、超過 `maxItems`、超出範圍，或 ref 指不到（例如指到被移除的那一筆）是 `example.effect_out_of_range`〔推得：D464 (1)、D518〕。ref 只看這一列給了值的清單；有相連的清單列在 `changes` 卻沒有 `effect`、因此說不出指不指得到時，是「已表達、模型不可驗」。
      - **Lifecycle 上的位置**〔共識：D354〕：同一個 Scenario 的列共用 `eventPath`；輸入欄也可以指向 Lifecycle 的 member（`{ lifecycleId, member? }`，根是 FSM 時省略 `member`），列直接寫那個 member 的狀態（存狀態 ID，MCP 寫 `key`）。同一份 Lifecycle 在一個 Scenario 裡只能用其中一種，結果不同的列分成不同的 Scenario；`eventPath` 的意思不變（§7.5）。
      - **列**〔共識：D356〕：`{ id, title?, source, values, expect }`。`source` 必填、沒有預設值：`requirement`（預期值照需求寫）或 `derived`（預期值是算出來的，或從別的規格推出來的）。
        - `values` 每個輸入欄都要有值，寫法照 `bedrock/expression` 的輸入：數值是十進位字串，單位和幣別照欄的型別（D359），enum 和 list 的欄位照名詞的元素（D358），狀態欄寫狀態；也可以寫 `{ "fixture": <範例資料 ID> }`（D333）。`expect` 可以只寫一部分預期欄〔推得：D318、D333、D358、D359〕。
        - `title` 選填、一行。匯出的 Scenario 標題是 `<Scenario 的 title>（<列的 title>）`，沒有 `title` 時是 `<Scenario 的 title>（k/n）`，這是實作細節。
      - **列的身分**〔共識：D356〕：MCP 寫入時列帶的 `id` 在這個 Scenario 裡找不到，只要是格式正確的小寫 UUIDv7、Workspace 裡也沒有別的元素使用，就當成這一列的 ID。整份取代時沒帶 `id` 的列，沿用同一個 Scenario 裡 `title` 相同的列的 ID；有 `title` 的列在同一個 Scenario 裡不能重複。拿掉的列就是刪除，不留刪除標記：指向它的引用算不存在（[21](../cross-cutting/21-relations.md) §2），錨定在它上面的留言串照 [27](../cross-cutting/27-review.md) §4 第 7 點比照軟刪除歸檔；帶原本的 ID 加回就是復原。
      - **寫入時拒絕**〔推得：D250、D318、D354、D356〕：欄重複；欄的來源種類不對（輸入欄寫了公式、預期欄寫了沒有 `definedBy` 的名詞（`{ after: 名詞 }` 和 D468 的 `{ noun }` 除外））（2026-12-18 由 D472 修訂：種類不對是 B 級，不擋寫入）；`rows` 是空的；列缺少某個輸入欄的值（2026-12-18 由 D472 修訂：B 級，不擋寫入、擋 merge）；`values` 或 `expect` 有不是欄的 key；`source` 缺少或不是兩種之一；元素 ID 重複或格式不對；有 `title` 的列重複；同一個 Scenario 既有某份 Lifecycle 的 `eventPath`，又有那份 Lifecycle 的狀態欄。欄最多 64 個、列最多 200 列，是實作的上限。
        - `inputs`、`expects` 可以是空的〔推得：D250〕：上面寫入時拒絕的清單沒有列這兩種情形。`expects` 是空的列照樣做不可能的組合的檢查和路徑上的 guard 檢查（D380）。
        - 欄的顯示名稱撞名比照決策表的欄〔推得：D377〕：只拒絕用名稱寫、又和別的欄顯示名稱相同（ASCII 小寫比較）的欄，兩個欄都用 ID 寫時可以寫入；讀取時撞名的欄在 key 檢視寫 ID，讀出原樣寫回照樣成功。顯示名稱來自別的資源，理由和 D377 相同。
      - **validate 的 error**〔推得：D110、D314、D318、D333〕：欄的來源不存在或種類不對；輸入超出名詞的範圍（list 的項目數超過 `maxItems` 也算超出範圍，〔推得：D314、D318〕）；值的型別或 scale 不對、enum 值不屬於那個名詞；範例資料不存在，或它的名詞不是這個欄的名詞；Lifecycle、member 或狀態不存在。
      - **一致性檢查的範圍**：
        - 例子列給齊了一張決策表全部輸入欄的值，就檢查這一列有沒有落在那張表宣告的不可能的組合裡，不論這一列有沒有預期那張表的輸出、路徑上有沒有它的 guard；Lifecycle 欄的值來自 `eventPath` 經過的快照，或這一列的狀態欄。同一列、同一張表只報一次；只給了部分輸入的表不檢查〔共識：D380〕。落在不可能的組合是已知矛盾（§7.4）〔共識：D379〕。
          - 表讀 `eventPath` 那份 Lifecycle 時，逐一檢查路徑經過的每個快照，任何一個落在不可能的組合就報〔推得：D355、D380〕：列寫出的組合就是主張它會發生（D380 的理由），列經過的每個快照上那個組合都發生了，和 D355「列經過的每個快照都算」同一個道理。例如決策表宣告「draft × 貨到付款」不可能，路徑從 draft 走 `submit`，列寫貨到付款，經過 draft 快照時就落在那個組合裡，即使走完後的狀態不是 draft。
        - `eventPath` 經過有 guard 的條件事件、列沒給那張決策表需要的輸入時，算未完成，每個 Scenario 的每個 guard 事件合併成一筆，列出缺哪些輸入、是哪些列（§7.4）〔共識：D381〕。
        - 路徑上 guard 所在的決策表也是例子列的依賴：改那張表時，路徑經過它的 guard 的列受影響（[21](../cross-cutting/21-relations.md) §5）〔推得：D330、D357〕。列給齊了全部輸入的決策表同樣是依賴（21 §5）〔推得：D330、D357、D380〕；`eventPath` 和狀態欄的 Lifecycle 的行為改變時（行為投影改變，只改 `key` 和用語不算），用到它的列受影響（21 §5）〔推得：D323、D330、D339、D354、D357〕。
- **刻意排除的範圍**：實作、測試狀態、任務、生命週期、證據。
  - 這裡的「生命週期」指語意節點本身的狀態（§4）；產品裡主體的狀態和事件用 §7 的 Lifecycle 資源〔共識：D243〕。

## 3. 不沿用的部分〔共識：D153〕

改用新工具的儲存引擎之後，以下 spec-tool 的機制不再適用：
- 封閉世界的 `.spec/` 目錄；
- 整個 workspace 共用一個 revision；
- repo 根目錄的鎖檔；
- 不保證 crash-atomic 的跨檔寫入；
- 「節點不能帶外部關聯」：在新工具裡，Rule 可以直接帶~~ `governedBy` 這類~~關聯（2026-12-18 由 D463 拿掉 `governedBy`），見 [21 關聯](../cross-cutting/21-relations.md)。

## 4. 生命週期〔共識：D153〕

- 語意節點**沒有狀態欄位**（沿用 spec-tool 排除 lifecycle 的原則）。這裡的「生命週期」指節點本身的狀態；描述產品裡某個主體的狀態和事件，用選用的 Lifecycle 資源（D231、D232），細節見 §7。
- 「已核准」就是已經 merge 進目標分支（D22）。
- 草稿階段的內容在主題裡（見 [10 想法與主題](10-ideas.md)）。Agent 直接在變更集裡建立語意節點，用 `derivedFrom` 指向主題（D63）。

## 5. 粒度原則〔共識：交接文件 §4.3〕

- 不同的實作都能滿足同一份產品規格，而且差異不違反任何已核准的要求時，語意規格就不替實作決定細節。
- 不把每個 Widget 狀態都轉成 Rule，也不替每個 UI Variant 都建立 Scenario。
- **歸屬原則**〔共識：D103〕：不論畫面怎麼呈現都必須成立的行為，以及跨多個 View 的產品 UI 要求，才寫成 Rule；只屬於某個 View 的呈現寫在 View 的 `behaviors`。每件事只寫一次，見 [14 正式 UI 規格](14-ui-spec.md) §2.1。

## 6. 視覺化〔共識：D142〕

語意規格是核心，畫面提前決定，不等 D116。三種畫面都從語意圖和衍生索引計算，不另外存資料：

| 畫面 | 內容 | 用途 |
| --- | --- | --- |
| 大綱樹 | ~~Story → Feature → Rule；Contract → Clause（D336 拿掉）；Scenario 列在它 `demonstrates` 的節點底下~~ 2026-12-18 由 D457 修訂：使用者目標 → 章 → Feature → Rule，加上附錄；Scenario 改從 Feature 頁看（下面「規格大綱」）。2027-01-02 由 D598 修訂：一次只列一類 | 瀏覽和撰寫時掌握整體結構 |
| 追溯矩陣 | 每條 Rule~~（和 Clause）~~一列，欄位是 `demonstrates` 它的 Scenario、`realizes` 它的 View 或 Flow、~~`governedBy` 的 API operation~~（2026-12-18 由 D463 修訂：錨定的語意操作和實現它的 API operation）、`verifies` 它的測試案例；空格就是缺口，和 D84 的需求覆蓋、測試依據覆蓋用同一份計算；UI 的缺口只看正式 View，只有 Flow 實現的照樣列出，但是算缺口（D549） | 審查和 G2 前找缺口；可以用 Feature~~、Partition~~ 篩選（2026-12-19 由 D475 修訂：語意節點不分前後台；啟用 UI 模組之後要不要能用應用篩選，第 2 階段設計時定〔時機已定：D116〕） |
| 局部關聯圖 | 以一個節點為中心，畫出一到兩層的關聯和結構性引用 | 看某條 Rule 或某個 View 牽動哪些資源；和 Impact（[21](../cross-cutting/21-relations.md) §5）共用衍生索引 |

- 不做全域關聯圖：節點一多就無法閱讀。
- 沒啟用的模組，追溯矩陣不顯示對應的欄位（D46）。
- 第 1 階段 Workbench 的這三種畫面（W-03i1）〔推得：D46、D84、D142〕：都要明確指定來源（長期分支，或開啟中變更集的預覽），畫面寫出讀的 commit。追溯矩陣只能用 Feature 篩選：~~第 1 階段的語意節點沒有 Partition 欄位~~ 語意節點不分前後台（2026-12-19 由 D475 修訂）。局部關聯圖列出索引裡所有的關係和有索引的資源，畫面一次最多列 30 個節點（讀取本身預設 80、上限 200），超過時寫明；語意規格以外的資源和不存在的目標只列出來。細節見 [plan/handoff](../../plan/handoff.md) §1.2。
- 第 1 階段 Workbench 節點檢視的結構化內文（W-03i2）〔推得：D306、D328、D360〕：公式和 Predicate「在例子上的值」是把這條 Rule 自己的定義，用求值走到它的每一列例子的輸入算一次，最多 100 列；spec mutation 是畫面上按了才算的讀取，不放進 validate；決策表的區域最多列 20 個方塊、每一類最多 50 組，都帶實際的總數；狀態圖是輔助，同樣的內容另外用表格完整列出。細節見 [plan/handoff](../../plan/handoff.md) §1.2。
- **規格大綱**〔共識：D457、D598〕：修訂上表的大綱樹。
  - 一次只列一類〔共識：D598〕：上方的按鈕切換功能、使用者目標、詞彙表、狀態模型、操作，按鈕寫出數量，預設是功能；沒選到的類別不畫出來。取代 D457 把它們依序排在同一頁的排法；各類的內容和順序照下面各點。
  - 收合〔共識：D598〕：功能底下先列章名和功能數，章（包括「未分章」）一開始全部收合，展開才列 Feature。Story 推動的 Feature 也一開始收合。
    - 打開節點時（從連結、引用或大綱），大綱切到它的類別，展開它所在的章和 Feature〔推得：D598〕：收合是為了少列用不到的內容，目前的節點要看得到自己在哪裡。
    - 還沒有任何章時直接列 Feature〔推得：D457、D598〕：沒有章可以收合，也照舊不寫「未分章」。
  - 篩選〔共識：D598〕：一個框同時比對 Feature、Rule、名詞（`title` 和 `key`）、Story、Lifecycle 和操作，結果照種類分組，寫出數量；還沒畫出來的節點也找得到。取代只篩詞彙表的框。
  - ~~最前面是~~「使用者目標」~~區~~，列出 Story，每個 Story 連到它推動（`motivates`）的 Feature。
  - ~~正文~~功能是章 → Feature → Rule，Rule 照 `rank` 排。Scenario 不在大綱樹裡，改從 Feature 頁看（下面「Feature 頁」）。沒有分章的 Feature 放在~~正文~~最後的「未分章」組。
  - ~~附錄 A 是~~詞彙表：全部的名詞，照名稱排序~~，可以篩選~~（篩選見上面）。~~附錄 B 是~~狀態模型：Lifecycle。UI、API、文案的~~附錄~~類別以後再加。
    - 詞彙表的排序〔共識：D460〕：照名詞的 `title` 排，用 zh-TW 的排序規則，同值照 `key`；篩選同時比對 `title` 和 `key`。
  - 操作（D463 的語意操作）自成一類，排序和詞彙表相同〔推得：D460、D598〕。
  - 現況〔實作：#283〕（D598 還沒實作）：Workbench 的大綱照 D457 排在同一頁：使用者目標區（Story 連到它推動的 Feature）、各章（照章的清單）、未分章（包括 `chapter` 指到清單裡沒有的章的 Feature），Rule 照 `rank`，沒有 Scenario；附錄 A 詞彙表照 zh-TW 的排序規則、同值照 `key`，篩選不分大小寫比對 `title` 和 `key`；附錄 B 列 Lifecycle。還沒有任何章時，全部 Feature 在一組，標題是「功能」，不寫「未分章」。
- **章**〔共識：D457〕：新的選填分組，只有一層，照產品流程排序。Feature 帶自己的所屬章和由工具配發的 rank，做法比照 Rule（§2「每個 Rule、Clause 一個檔案」）；章本身的順序存成一份有順序的清單。~~欄位名稱和放在哪個檔案設計時定。~~
  - 存法〔共識：D460〕：章的清單存在 `semantic/chapters.json`，內容是 `{ chapters: [{ id, title }] }`，陣列的順序就是章的順序。章的 ID 由工具配發（D57），改標題不影響 Feature。兩個變更集同時改這個檔案，照 D176 是衝突。
  - Feature 的欄位和順序〔共識：D460〕：選填的 `chapter`（章的 ID）和工具配發的 `rank`。`rank` 比照 Rule：只在同一章裡比，沒有分章的 Feature 在「未分章」組裡比，同值照 ID。`chapter`、`rank` 都不算進 digest；只改 `chapter` 也不讓引用這個 Feature 的節點在 Impact 裡受影響，比照只改順序（D254）和 `notes`（D271）。`chapter` 指到清單裡沒有的章時，validate 給 warning、不擋 merge，這個 Feature 排進「未分章」。
  - MCP〔共識：D460〕：`write_semantic_nodes` 加一種操作 `chapters { list: [{ id?, alias?, title }] }`，整份取代章的清單，帶 expectedRevision；沒有 `id` 的是新章，可以帶暫時代號 `alias`（`tmp:` 開頭，比照 `create`），同一批的其他操作用這個代號指它。Feature 的 `create` 和 `move` 照 Rule 的寫法帶 `place`（同一章裡的最前、最後、某個 Feature 之前或之後），`move` 可以改 `chapter`；`update` 保留 `chapter` 和 `rank`，`data` 帶 `chapter` 時~~拒絕~~和現在相同就接受，不同才拒絕，換章用 `move`〔共識：D550〕；`place` 指到不在這一章的 Feature 時整批拒絕，由呼叫的人重新指定〔共識：D550〕；呼叫端不寫 `rank`。`get_semantic_outline` 照章的順序回傳每章的 Feature（照 `rank`），最後是未分章。
  - 現況〔實作：#283〕：`semantic/chapters.json` 是儲存引擎認得的單檔資源（分類 semantic，衝突照 D176），內容不合法時 merge 前的驗證是 error。`chapters` 操作一批只能有一個；檔案存在之後要帶 `expectedRevision`，還沒有檔案時不帶；清單裡的 `id` 要是現在清單裡的章。拿掉還有 Feature 的章時，寫入的回應對那些 Feature 帶 `semantic.chapter_missing` 的 warning；那些 Feature 放置時和讀取一樣算在未分章那一組（`chapter` 照這一批的章清單換算成有效的章）。Feature 的 `move` 帶 `chapter: null` 時搬到未分章；`update` 的 `data` 帶和現在相同的 `chapter`、`rank` 時照樣接受，不同時拒絕（`semantic.position_changed`，比照 Rule 的 `parent`）。`get_semantic_outline` 的回應另外帶章的清單和它的 revision，Feature 帶 `chapter`、`rank`。
    - 沒有 `rank` 的 Feature〔共識：D477〕：D460 之前寫的 Feature 沒有 `rank`，照 ID 排在同一組的最前面。放在最後（預設）或有 `rank` 的成員旁邊，只寫新的（或被搬的）那一個；放在沒有 `rank` 的成員之間或前面時，才替排在它後面、沒有 `rank` 的那幾個補上。這是暫時的相容，程式裡標明 `specdesk-spec` 的 Feature 補齊 `rank` 之後移除。2026-12-29 已移除（[spec-migration-record](../../plan/spec-migration-record.md) §4.8）：`rank` 必填，建立時由工具配發；存著的 Feature 沒有 `rank` 時 validate 報 `semantic.required`（error），用 `update` 整份改寫時由工具配發、放在同一組最後，或用 `move` 指定位置。放在沒有 `rank` 的成員旁邊時整組重新配發；內容不合法的成員不改寫，留在最後，指名放在它後面時拒絕（`semantic.invalid_place`）〔實作：#398〕。
    - 變更集的差異〔共識：D477〕：`chapter`、`rank` 不算進 digest，只改它們不讓引用方受影響；`get_changes` 和 Workbench 變更集頁照樣列出搬章（`movedFrom` 是原本的章，從未分章搬來是 `null`）和重排（`reordered`），章的清單另列一筆（`kind: chapters`，帶加了、拿掉、改名的章和順序有沒有變，拿掉的章另外帶 base 的名稱，`affectsReferrers` 是 false；不算進變更集頁「共 N 個語意節點」）。章的「順序有變」只看前後都在的章有沒有先後對調，在中間加一章不算〔共識：D550〕。只搬章或重排的 Feature 不算改變交接的 `readiness`。
    - 只搬章或只重排的 Feature 不算 D149 的「這個變更集也改到它」〔推得：D460、D477〕：章和 `rank` 只用來顯示，不算進 digest（D460）；D346 的「搬到另一個 Feature 算改到」是 Rule 換了所屬、語意變了，章不是。
- **節點檢視的分層和兩種模式**〔共識：D435〕：Workbench 的節點檢視（大綱樹點一個節點時看到的內容）分四層：第 1 層一句話（Story 的句子、Feature 的 summary、Rule 的 statement）；第 2 層一個例子；第 3 層完整內容，按了才展開；第 4 層檢查結果和作者用的資訊。閱讀模式顯示第 1、2 層，第 3 層按了才展開，第 4 層不顯示，但節點有已知矛盾或缺口（§7.4）時照樣用一行寫出來；作者模式全部顯示。選擇記在瀏覽器。這只改節點檢視，上面三種畫面、MCP、validate 和交接都不變（大綱樹 2026-12-18 由 D457 修訂，見上面「規格大綱」）。
  - ~~**Feature**：閱讀模式整頁換成閱讀畫面：Story 的句子和 summary → 主情境（§2「Feature 的主情境」）和它在狀態圖上的路徑 → Rule 照 `rank` 排，每條是 statement 加一個例子 → 其他 Scenario 各一行。~~ 2026-12-18 由 D457 取代，見下面「Feature 頁」。
  - **Rule**：第 1 層 statement 和一行問題；第 2 層依內文的種類：決策表取一條規則寫成句子，公式或 Predicate 取一列例子算出結果，只有錨點時是狀態圖的一小段（錨在名詞上的寫名詞和欄位〔推得：D435 (4)〕，錨在操作上的寫操作的名稱和結果，例如「送出訂單：庫存不足」〔共識：D550〕；連到好幾種時只顯示一種，依操作、Lifecycle、名詞的順序〔共識：D577〕），都沒有時寫「還沒有例子」；同時有決策表和公式時用決策表；有公式、但是一列例子都沒有時寫「還沒有例子」，不改用錨點〔共識：D550〕；例子先取示範這條 Rule 的 Scenario，沒有能用的列時改用其他算到它的，照 ID 取第一個〔共識：D579〕；第 3 層是完整的決策表（照樣是表格，真假顯示成「是／否」）、公式、全部的例子和 Scenario；錨點、檢查結果、沒有標示的數字（D413）、診斷和 `key` 只在作者模式顯示。
  - **Scenario**：第 1 層 title 和一行；第 2 層是步驟（填入一列例子的值）和一張小狀態圖，`eventPath` 走的路徑上色、事件編號；第 3 層是完整的例子表和狀態圖。步驟裡的值的佔位（§2「值的佔位」，MCP 寫成 `{{value:<欄>}}`）在閱讀模式填第一列例子的值，第 3 層顯示成欄名的小標籤。
  - **Lifecycle**：列出 `eventPath` 經過它的 Scenario，點一個在狀態圖上標出它的路徑；先做靜態的路徑，逐步播放之後再說。狀態圖顯示狀態的 `title`（§7.2），沒有時顯示 `key`；敘述在滑過和第 3 層顯示。
  - **名詞的引用**：statement、定義和步驟裡的名詞引用，滑過或點一下顯示定義和型別。
  - **留言的 pin**：節點和例子列的留言串（`{ node }`、`{ node, row }`，[27](../cross-cutting/27-review.md) §3，D422）在目標上用小 pin 表示：滑過目標出現開留言串的圖示，有留言串時目標上有 pin 和數量，點開才看到留言串。更細的目標（決策表的一條規則、statement 的一句、Lifecycle 的狀態）要新的錨點形狀，之後另外決定。
  - 細節〔推得：D439〕：第一次打開是閱讀模式；模式只有一個，所有節點共用，記在 `localStorage`。Story 的句子由 actor、goal、value 組成；Feature 的閱讀畫面用 `motivates` 這個 Feature 的 Story。「一行問題」只算這個節點自己的已知矛盾和缺口。Rule 的第 2 層取第一個示範它、有例子表的 Scenario 的第一列，「第一個」照 ID〔共識：D550〕，沒有能用的列時見上面「Rule」的後備〔共識：D579〕；決策表取~~第一條規則~~作者用 `decisionTableExample` 指定的規則，沒有寫時取第一條〔共識：D440〕（§8「決策表的例子」）。
- **Feature 頁**〔共識：D457〕：取代 D435 的 Feature 閱讀畫面，用情境切換器檢視。
  - 頁首〔共識：D460〕：保留 D439 第 (2) 點，先放 summary，再放每個 `motivates` 這個 Feature 的 Story 各一句，下面是情境切換器。沒有 Scenario 時切換器只有「全部」，寫「還沒有情境」，Rule、名詞、Lifecycle 照樣列出。
  - 切換器預設「全部」；關鍵情境（§2「Feature 的關鍵情境」）各是一個分頁，其他情境收進選單；手機上是下拉選單。沒有設定關鍵情境時分頁只有「全部」，其他情境仍然在選單裡，每一個都選得到〔共識：D550〕。
  - 和這個 Feature 有關的 Rule、名詞、Lifecycle、操作〔共識：D550〕全部列出。切到某個情境時，跟它有關的項目亮起、其他變淡；另外有「只看相關」的開關。
    - 範圍〔共識：D460〕：其他情境是示範這個 Feature 或它的 Rule 的 Scenario，扣掉關鍵情境。有關的 Rule 是自己的 Rule（照 `rank`），加上 `constrains` 指向這個 Feature 或它的 Rule 的其他 Feature 的 Rule；後者另列一組「其他 Feature 的約束」，示範那些 Rule 的 Scenario 不算進來。名詞是自己的 Rule（statement、公式、Predicate、決策表）和情境（步驟、例子欄）直接引用的，不遞移展開。Lifecycle 是自己的 Rule 錨定或決策表條件指到的，加上情境的 `eventPath` 和例子表狀態欄指到的。
    - 操作另外列一組：自己的 Rule 說到的操作，例如錨定的，加上情境的 `when` 呼叫到的；名詞也包括自己的 Rule 的操作效果（`effect`）和資料形狀（`shape`）用到的〔共識：D550〕。
  - 和情境有關的判斷：Rule 分兩種強度，情境 `demonstrates` 這條 Rule 算強，Rule 的錨點（§7.3）落在情境的 `eventPath` 上算弱；名詞取情境步驟和例子欄位裡的引用；Lifecycle 在狀態圖上把情境走的路徑上色。
    - 畫面〔共識：D460〕：強關聯的 Rule 照常亮起；弱關聯的 Rule 亮起並帶小標「路徑經過」。「只看相關」兩種都留。
  - **不加必填**：不把任何欄位改成寫入時必填。作者模式的提示寫「為什麼檢查不了」，例如「這條 Rule 只有文字，正確性沒有建模」「這個情境沒有 `eventPath`，狀態路徑沒有驗證」，不寫「欄位沒填」；資料來源是 D455 的報告（下面「範例的目標、命中和斷言」）。
  - **正確性優先於覆蓋**：作者模式切到某個情境時，每條亮起的 Rule 旁顯示這個情境的列對它的結果（下面「範例的目標、命中和斷言」的結果：通過、不符、缺預期值、沒命中等）；頁首的摘要先講正確性（幾條已驗證通過、幾條有不符、幾條只有文字；2026-12-18 由 D460 加上幾條部分驗證），覆蓋放次要。摘要只數這個 Feature 自己的 Rule〔共識：D550〕。閱讀模式在每條 Rule 旁放一個小標記，分「已驗證」「有不符」「只有文字」（2026-12-18 由 D460 加上第四種「部分驗證」，見下一條），細節留在作者模式。
    - 閱讀模式的標記〔共識：D460〕：每條 Rule 一個標記，看這條 Rule 在 D455 報告裡的全部結果，不隨切換器的分頁改變；單一情境的結果留在作者模式。任何一列不符是「有不符」；每個目標都通過是「已驗證」，經證實走不到的目標不算缺口；沒有可以定位的目標是「只有文字」；其他情況（有建模，但有目標沒命中、缺預期值、求不出值或分析沒有完成）是「部分驗證」。
  - 實作順序：先做 D455 的報告，再做上一點的作者模式結果和閱讀模式的小標記；章、附錄、情境切換器和閱讀模式的其他部分不依賴那份報告，可以先做。
  - 現況〔實作：#283〕：Workbench 的 Feature 在閱讀和作者模式都是 Feature 頁，作者模式另外顯示頁首的四類摘要（覆蓋次要）、失效的關鍵情境、選到的情境對每條亮起的 Rule 的結果，和「這條 Rule 只有文字」「這個情境沒有 `eventPath`」兩種提示。標記和結果都用和追溯矩陣同一份覆蓋的 `exampleTargets`。弱關聯看錨在事件或狀態上、而且事件在情境的 `eventPath` 裡或狀態在重放走過的狀態裡的 Rule。切換器的選擇不記在網址或瀏覽器，換節點回到「全部」。有關的 Lifecycle 那一組的標題是「狀態模型」，和大綱的附錄 B 同一個詞。變淡的項目換成 muted 的文字顏色（不用透明度，對比照 WCAG 的 4.5:1），另外有給螢幕閱讀器的「和這個情境無關」。
    - 情境的結果以列為單位〔推得：D457、D476〕：照 D457 的例子（「這個情境的兩列結果：一列通過、一列缺預期值」），每一列算一次，結果是這一列碰到的這條 Rule 的目標裡最強的（D476 的排序：不符 > 通過 > 無法判斷 > 求不出值 > 缺預期值；只有沒檢查、可能碰到的列是「還沒檢查」），寫成「這個情境的 2 列：通過 1 列、缺預期值 1 列」；沒有列碰到時寫「這個情境沒有列碰到這條規則」。覆蓋報告每條 Rule 另外帶依 Scenario 的列數（`scenarioRows`），只給 Feature 頁，追溯矩陣和 `get_coverage` 的回應不帶。
    - 目標全部是「經證實走不到」的 Rule 標「部分驗證」〔共識：D477〕。
- ~~**測試依據覆蓋**〔D242〕：有宣告（Scenario `demonstrates`、測試案例 `verifies`），加上錨定在轉換上的 permission、invariant Rule 和錨定在狀態上的 invariant Rule 由衍生路徑示範的「衍生」~~：2026-12-03 改成下一條（D264，修訂 D242、D248）。
- **測試依據覆蓋**〔共識：D264〕：決定一條 Rule~~ 或 Clause~~ 算不算有測試依據，是 G2 的檢查項目。每條 Rule~~、Clause~~ 至少要有一個被接受的驗證依據，並回報依據的種類：
  - 2026-12-18 由 D472 補充：覆蓋缺口是 E 級，只報告；每一種覆蓋缺口（測試依據、UI 需求、UI 的結果和狀態、D455 的目標、其他 Locale、正式證據過期）都可以由 Workspace 設定改成擋 G2，預設不擋〔共識：D472〕。
  - 2026-12-18 由 D463 補充：錨在操作上的 invariant 比照下表狀態和事件上的 invariant 錨點算〔共識：D463〕。
    - 錨在操作上的 invariant 算不算測試依據〔推得：D327、D355、D463、D464、D489 (1)、D455 (3)〕：比照下面「落在錨定處的列」，落在錨定處的列要同時符合兩個條件：`when` 寫這個操作（D464 (1)），而且模型算出的結果等於錨點的 `outcome`（D489 (1) 的 `outcome` 必填；D455 (3)：手填的值不決定範圍；列填了由環境決定的結果時，這一列的結果就是它，看它的 invariant，不看模型合成的那個〔推得：D578〕）。求不出結果的列依位置排除，列成資訊（D355 (2)）。Predicate 用操作後的值求。
      - 現況〔實作：#296〕：證據的種類照舊是 `invariant_anchor`，層級是例子一致，帶 `operationId`、`outcome`，沒有 `lifecycleId`；沒有 `demonstrates` 進來的列（沒有受測的操作就沒有操作後的值），不在 `assume` 下抽樣：錨在操作上的錨點寫 `assume` 是寫入拒絕（`semantic.anchor_assume_misplaced`，A 級，D491 (1)）。範圍是空的照樣是 `anchor.invariant_examples_empty`；列裡 Predicate 不成立是 `example.invariant_violated`。假設說明是「`eventPath` 上的值不變；受測的操作照 `effect` 改值」（[18](18-handoff.md) §2.1，D464），沒有衍生路徑的那三條。
      - 照 `effect` 的證明〔推得：D355 (3)、D361、D368、D464 (2)、D491 (1)、D495〕：§7.4「結論衝突的比對」的 invariant 證明成立時層級升到證明，抽樣通過時是抽樣通過；範圍裡要先有例子列（D491 (1)：錨在操作上的 invariant 的依據是例子列，證明是補上去的），範圍是空的照舊是 `anchor.invariant_examples_empty`。找到反例時錨點不算依據（反例是這個 Predicate 上的已知矛盾，D355 (3)）；Predicate 讀到模型上兩個 `effect` 不一致的名詞時也不算（D355 (3) 不論矛盾從哪裡來，和上面「讀到 `example.effect_conflict` 的名詞」同一個道理）。不證的情況、證明沒有完成時維持例子一致；超過主張數量的上限（「證明和抽樣在哪裡算」，2026-12-22 起取代覆蓋自己的抽樣預算，D499）、沒有證明時也維持例子一致（依據來自例子列，證明是補上去的，D491 (1)；上限只決定升不升層級）。範圍裡沒有例子列的不證（反正不算依據）。證明了前提永遠不成立（`anchor.invariant_vacuous`）時，例子列都成立也不算依據〔共識：D579〕。
        - 現況〔實作：#299〕：證據的 `level` 是 `proved`、`bounded` 或 `sampled` 時，主張多寫證明、限定大小或抽樣的結果，假設多一條「輸入是合成選到錨點的結果、操作前 Predicate 成立的輸入（只有文字的錨點投影掉），讀到的 Lifecycle 狀態只取可達的」。沒有假設操作前成立時（D515、D521），主張和假設照實寫。

  | 種類 | 條件 |
  | --- | --- |
  | Scenario | 有 Scenario `demonstrates` 它（D84） |
  | 測試案例 | 有測試案例 `verifies` 它（D90） |
  | 決策表 | 它的決策表通過檢查器（§8） |
  | invariant 錨點 | 錨點所在的 Lifecycle 檢查通過。和 merifold assertion 的精確連結照 D261 的時機決定（§9）；在那之前只對錨定在狀態或事件上的 invariant Rule，描述成「衍生路徑的證據」。「檢查通過」要同時滿足三個條件：錨定的事件或狀態出現在衍生路徑上（§7.5）；那份 Lifecycle 的檢查有完成（不是檢查沒有完成）；沒有未豁免的必要 assertion FAIL（D279）。帶 `assume` 的錨點證明了前提永遠不成立時也不算〔共識：D579〕 |
  | 形狀 | 錨在名詞上的 `shape` 錨點（§7.3），指到的欄位都存在；見下面「形狀的錨點」〔推得：D264、D496〕 |
  | 其他 | 人在 review 接受的其他依據，例如指標和門檻、人工檢查；記錄方式見 §7.4「豁免已知矛盾」，Decision 的種類是「接受為驗證依據」（D278） |

  - permission Rule 不再算「衍生」覆蓋：錨定的事件可達時顯示「事件可達」，不算示範。錨點的種類只描述用途，不再決定覆蓋（D261）。
  - ~~標成領域定義（`definition: true`）的 Rule 不算進測試依據覆蓋，也不算進 UI 需求覆蓋（§2，D267、D280）。~~ 2026-12-07 由 D321 修訂：領域定義是名詞節點，不是 Rule、Clause，本來就不在覆蓋的單位裡〔共識：D321〕。
  - invariant 錨點不要求有對應的 assertion（D261 的時機）；顯示時照 D265 寫明檢查了什麼〔共識：D279〕。
  - 測試依據覆蓋預設不阻擋 G2〔共識：D90、D242〕。
  - 錨點或決策表所在的 Lifecycle 已軟刪除時，不算驗證依據，也不加檢查標示；「通過檢查器」只看缺口和矛盾，重疊、到不了的規則和 guard 檢查不影響〔推得：D264、D257〕。
  - ~~標成領域定義的 Rule 不能直接搬成 Clause（Clause 沒有這個欄位），要先拿掉標示〔推得：D280〕。~~ D321 拿掉 `definition` 欄位之後不再適用。
  - 可能的組合是 0 個的決策表（例如全部宣告成不可能）不算通過檢查器；衍生路徑被截斷時，不在列出路徑上的錨點算「檢查沒有完成」，列出路徑上的照樣算〔推得：D264、D276〕。
  - Scenario `demonstrates` Feature~~ 或 Contract~~ 時，不展開到底下的 Rule~~、Clause~~；沒寫 `finding` 的豁免涵蓋那個 `model` digest 下只牽涉這份 Lifecycle 自己的全部必要 assertion FAIL，寫了的只涵蓋那一個，牽涉的節點都要在綁定裡（§7.4，和交接的 readiness 同一套判斷），每一個 FAIL 都有豁免才算；主張裡寫出豁免的 Decision〔推得：D84、D265、D278〕〔共識：D577〕。
  - 介面上的標籤寫成「衍生路徑的依據」，避免和 Evidence 資源混淆〔推得：D264〕。
  - **形狀的錨點**〔推得：D264、D265、D455、D472、D496、D508〕（補格式組 1c-3，照 [research/logic-extension](../research/logic-extension.md) §2.4）：Rule 說的是資料的形狀（有哪些欄位、哪些一定要有）時，依據是「形狀」。
    - **層級**：指到的欄位都存在是結構正確；每個欄位都至少有一份範例資料或一列例子用到它、而且值合得上型別時，是例子求值一致。不同的欄位可以由不同的範例用到。範例資料和例子列的值（包括預期值）用同一套檢查：型別、範圍、識別值重複，不合的不算；有 error 的格子也不算；可以不給的欄位沒有給，不算用到；清單是空的，裡面的欄位不算用到。
    - 清單每一筆裡面的清單（§2）也照這樣檢查〔共識：D508 (1)〕。
    - 指到不存在的欄位，或名詞已經刪除時，不算依據。
    - **分開數**：這種 Rule 大多屬於「只有宣告」：檢查的是型別，錨點自己沒有可以反駁的主張。覆蓋的摘要另外數依據只有形狀的 Rule（`shapeOnly`），`byLevel` 照舊把它們算進去。
    - 它也是一個主張目標（`shape`）：每個欄位都有範例用到是通過，否則是沒命中。範例資料也算，所以可以通過而沒有列出情境。
    - 例子：Rule 寫「每一筆不可能的組合都有理由」，錨在 `infeasible.why`。`why` 拿掉的話擋 merge；有一份範例檔案寫了一筆不可能的組合和它的理由，層級就是例子求值一致。
  - **invariant 錨點連到 Predicate 時**〔共識：D312〕：上表 invariant 錨點的第二個條件「那份 Lifecycle 的檢查有完成」換成「Predicate 在例子表上都成立，而且沒有已知矛盾」；顯示時照 D265 寫明實際的層級（例子一致或抽樣通過），不寫「經過檢查」。寫法見 §7.3。
    - ~~「例子表都成立」指哪些例子，W-03 設計時決定，開工前提出設計給 owner 確認〔時機已定：D318〕。~~ 2026-12-07 由 D327 決定如下。
    - 「例子表都成立」的範圍〔共識：D327〕：整個 Workspace 裡落在錨定處的例子列，加上 `demonstrates` 錨點所在 Rule~~（或 Clause）~~的 Scenario 裡、在那份 Lifecycle 上沒有位置的列；範圍至少要有一列。~~「落在錨定處」怎麼從列的事件序列和預期狀態判斷，由 W-03 的設計定案〔待討論〕。~~ 2026-12-09 由 D355 定下判斷方式：
      - **落在錨定處**〔共識：D355〕：列經過的每個快照都算。有 `eventPath` 的列，重放經過的每個狀態都算，事件錨點看路徑上有沒有那個事件；用狀態欄的列落在它寫的狀態（§2「例子表」，D354）。證據的假設寫「例子的值在整條事件序列上視為不變」（模型不含資料，D263）。
        - 2026-12-21 補充〔共識：D493 (1)〕：受測的操作觸發的事件讓列走到的操作後的快照也算列經過的快照，錨在它上面的狀態的 invariant 用操作後的值檢查（§2「受測的操作和結果」）。快照求不出時不知道位置，不算落在錨定處（和路徑走不通相同）〔推得：D355、D493〕。Impact 和豁免的範圍不算出快照，受測的操作觸發或建立的 Lifecycle 上的狀態錨點都算進範圍（放寬）〔推得：D330、D357〕。現況〔實作：#298〕。
      - **求不出 Predicate 的列**〔共識：D355〕：依位置進來的列排除，列成資訊；依 `demonstrates` 進來的列算未完成。
      - **「沒有已知矛盾」**〔共識：D355〕：只看這個 Predicate 和它依賴的公式、名詞上的已知矛盾，不論矛盾來自範圍內的列、PBT 或範圍檢查；同一列其他值上的矛盾不影響。
      - ~~證據層級是「例子一致」，主張寫列數，不會是「抽樣通過」：invariant 只在經過 guard 的狀態下成立，模型又不含資料，隨機產生的輸入和「在這個狀態下的資料」連不起來，抽樣只會產生假的反例〔推得：D263、D312、D355〕。~~ 這一條比 D312 第 4 點窄，2026-12-09 由 D368 取代，見下一條。
      - **抽樣和 `assume`**〔共識：D368〕：作者可以在連到 Predicate 的 invariant 錨點上寫 `assume`（Predicate 的運算式，寫法和 §6 作者撰寫的性質的 `assume` 相同）；這時只在滿足 `assume` 的樣本上抽樣，沒有反例時證據是「抽樣通過」。沒有 `assume` 的錨點不抽樣，證據最多是「例子一致」，主張寫列數：模型不含資料（D263），隨機的輸入不代表「在這個狀態下的資料」，和上面不做全稱檢查的理由相同。
        - 在 `assume` 下找到的反例是已知矛盾：作者宣告在這個狀態下 `assume` 成立時 Predicate 也成立，反例表示規格自己打架〔推得：D327、D361、D368〕。
        - `assume` 和 Predicate 讀決策表的輸出時照表算，沒有單一答案的輸入和性質相同（§6「讀決策表的輸出時照表算」），是 `anchor.sampling_incomplete`〔共識：D542〕。
        - 不滿足 `assume` 的樣本捨棄並計數，和作者撰寫的性質相同；全部捨棄時證據維持「例子一致」，另外列一筆資訊〔推得：D361、D368〕。證明了 `assume` 永遠不成立時是未完成，這個錨點不算依據〔共識：D579〕。現況：沒有樣本檢查到 Predicate 時，用和性質的 `assume` 同一個證明另外問一次；合法的輸入不多、每一種都看過而且都不符合時也算，和性質相同；看的是 `assume` 和 Predicate 讀到的全部輸入的組合，讀到清單、文字或組合太多時不算（[strictness](../../plan/strictness.md) 第 63 項）。診斷是 `anchor.assume_vacuous`（未完成，位置在錨點的 `assume`），取代原本的 `anchor.assume_unmet`（資訊，只剩沒有證明的），覆蓋的格子是 `assume_vacuous`。讀到的決策表有輸入沒有單一答案時照舊是檢查沒有完成（D542）。
        - seed 和決定性照 §6 的 PBT：seed 是編譯後定義的 digest，改 `key` 不改變結果〔推得：D328、D337、D368〕。
        - `assume` 自己寫的除法有合法的輸入除以 0 時報 `anchor.evaluation_failure`（未完成），和性質的 `assume` 相同〔共識：D540〕。
        - `assume` 裡的引用和其他運算式一樣存 ID，目標不存在是 validate 的 error；沒有 `predicate` 的錨點寫了 `assume` 是寫入拒絕（同一個資源看得出來）〔推得：D110、D250、D324、D368〕。
      - 範圍是空的時（依位置進來的列都被排除，又沒有依 `demonstrates` 進來的列），和沒有列一樣：D327 要求至少一列，依據不成立，算未完成（作者還沒寫完，D276）〔推得：D276、D327、D355〕。
        - 實作上，範圍是空的未完成和邊界覆蓋的資訊要看整個 Workspace 的例子列，放在覆蓋的結果裡，不在只看幾個資源也要得到相同結果的 validate 裡；G2 的 `readiness` 要把覆蓋結果的這些診斷併進來〔推得：D265〕（readiness 要列出四種診斷，放在覆蓋結果的也算在內）。
      - **合成的位置以錨點所在的 member 判斷**〔推得：D327、D354〕：狀態錨點只有同一個 member 路徑的狀態欄（或那份 Lifecycle 的 `eventPath`）算在錨定處有位置；合成裡別的 member 的狀態欄不說明這個 member 在哪裡，`demonstrates` 這條 Rule 的列照 D327 依 `demonstrates` 進來。
        - **事件錨點和狀態欄**〔共識：D385〕：錨點在事件上時，用狀態欄寫位置（沒有 `eventPath`）的列對這個事件錨點來說位置未知：狀態欄只說明在哪個狀態，說明不了事件史。所以 `demonstrates` 這條 Rule 的 Scenario 裡這樣的列依 `demonstrates` 進範圍（Predicate 不成立是已知矛盾），和狀態錨點只有別的 member 的狀態欄時相同。有 `eventPath` 的列照 D355 第 1 點看路徑上有沒有那個事件。例子：錨點在 `paymentAccepted`，Scenario 只有 payment 的狀態欄、`demonstrates` 這條 Rule，這些列進範圍。
      - **預算用完時**〔推得：D276〕：一次計算共用的求值預算在檢查完全部例子列之前用完，「沒有已知矛盾」沒有查完，連到 Predicate 的錨點算檢查沒有完成，不算依據；範圍裡有列沒檢查完也一樣。
      - **D279 的第三個條件照字面**〔推得：D312〕：D312 第 4 點換掉的是第二個條件（Lifecycle 的檢查有完成），所以 Lifecycle 的檢查沒有完成時，第三個條件只看已經得到的必要 assertion FAIL。
      - **Predicate 已軟刪除**〔共識：D384〕：錨點連到的 Predicate 所在的 Rule 實際上已軟刪除時（validate 只警告），這個錨點不算驗證依據，也不拿例子列檢查它；覆蓋格標明依據的 Predicate 已刪除，復原後自動回來。比照所在的 Lifecycle 已軟刪除。
    - 列落在錨定處、Predicate 卻不成立，是已知矛盾（§7.4）〔共識：D327〕。
      - 依 `demonstrates` 進來的列 Predicate 不成立也是已知矛盾〔推得：D327〕：D327 第 1 點把這些列放進「例子表都成立」的範圍，第 2 點寫明連到錨點的 Predicate 不成立不是未完成；剩下的歸屬只有「規格自己打架」（D276）。
  - **「抽樣通過」不是依據的種類**〔共識：D312〕：「抽樣通過」是新的顯示類別，不是上表的種類；要算驗證依據時，照上表的「其他」由人在 review 接受。
  - **證據層級和依據種類分開標示**〔共識：D312〕：證據層級（結構正確、例子求值一致、抽樣通過、證明，D306；2026-12-22 由 D496 (2) 在抽樣和證明之間加「限定大小」）和上表的依據種類分開標示。
    - **限定大小**〔共識：D496〕：縮小範圍之後，那個範圍內所有輸入都成立。細節〔推得：D306、D360、D415、D496〕，現況〔實作：#314〕：
      - 整個範圍證不完、主張又讀 list 時，從每份 list 0 筆往上證明，用完一個主張的預算為止，記下做完的最大筆數（最多 50 筆）。沒有 `maxItems` 的 list 也查；這種主張最高就是限定大小。數值照舊是整個宣告的範圍。
      - 筆數是操作前（性質是第一組輸入）的筆數：操作新增一筆之後變成 n+1 筆，不算超出。`maxItems` 是需求規定的上限，不因為檢查而改。
      - 顯示寫出大小：「每份清單最多 n 筆時全部成立；更多筆沒有查完」。讀回的 `level` 是 `bounded`，定義和性質的 `checks` 另外帶 `size`。照舊會抽樣，反例不分大小都報；抽樣多半是短的清單，所以文字不說更長的清單抽樣過。碰不到門檻時 `level` 照舊是 `sampled`，`checks` 帶 `size` 和 `unreached`（`premise` 或 `threshold`）。
      - 不能說得比查到的多：這個大小裡前提不會成立，或主張比較的門檻碰不到（或沒有確認碰得到），層級維持抽樣通過，文字寫明哪一種。門檻是和 list 有關的比較：兩邊相等，或兩邊各有輸入（跨過去，例如一箱 6 瓶、上限 100 瓶）就算碰到；嚴格的比較和「不等於」成立時兩邊本來就不相等，差一格也算。逐筆的比較讀到 list 的值時（每間教室的容量和報名人數），要有一筆碰得到；只讀欄位和純量的和筆數無關，不算。`in` 的每個數值、`min` 和 `max` 換運算元的地方、公式宣告的上下界也算；捨入的結果一直是 0 時算沒碰到。
      - 已知的限制：門檻一個一個問，合起來才要緊的（每人最多一個權限、合起來要湊滿 60 個）看不出來，捨入也看不完整（兩邊相等之後還要再很多筆才跨過去，例如每 60 人一間、最多 1 間，1 筆就相等、61 筆才超過；或捨入同時加了別的數），這兩種可能標成限定大小；反過來，被前提擋住的門檻、兩邊永遠差一截的比較會算成碰不到，停在抽樣通過。
      - 限定大小不用來說「前提永遠不成立」「這個分支走不到」，那些照舊只認證明（D360）。
      - 只差在標示：限定大小和抽樣一樣不產生診斷；途中找到的反例照舊是已知矛盾。
    - **每條 Rule 最強的層級**〔共識：D451〕：覆蓋的報告在每條 Rule 上另外顯示它的依據裡最強的層級，摘要依最強層級分別數已覆蓋的 Rule。算不算覆蓋照舊（D264）：只有結構正確的依據也算覆蓋，最強層級讓人看得出它只到結構。
      - 現況〔實作：#247〕：覆蓋報告每條 Rule 帶 `strongestLevel`，摘要帶 `byLevel`；Workbench 的追溯矩陣和 `get_coverage` 都看得到，交接只在 Rule 項目帶 `strongestLevel`（[plan/phase-1](../../plan/phase-1.md)「之後的工作」）。
    - **範例的目標、命中和斷言**〔共識：D455〕：覆蓋的報告另外分開報每個主張目標有沒有例子命中、有沒有斷言、結果如何；只加報告，覆蓋的定義（D264）和每條 Rule 最強的層級不變。覆蓋報告的形狀會變，欄位名稱實作時定。
      - 現況〔實作：#282〕：覆蓋報告每條 Rule 帶 `exampleTargets`（目標、各結果的數量、沒有目標時的 `textOnly`；每個目標的有關列依 Scenario 彙整成各結果的列數和最多 3 個得出結果的列），摘要帶各結果的目標數和只有文字的 Rule 數；Workbench 的追溯矩陣和 `get_coverage` 都看得到，交接不變。目標有公式、Predicate、門檻、決策表分支、guard（每份 Lifecycle 一個）和 invariant 錨點；命中、經過只算列的計算實際讀到值的定義（`bedrock/expression` 的 `reads`，`if` 沒走到的一邊不算）。owner 2026-12-19 確認三點〔共識：D476〕：(A) 預期值的計算經過它就算斷言，表的輸出欄算到決定結果的分支、guard 步驟、invariant 錨點隱含預期成立都算；(B) 決策表分支沒命中時先不附建議的例子列，只指出目標（依分支條件產生候選輸入記在 [backlog](../backlog.md) §11）；沒命中的門檻指向同一條 Rule 的 `example.boundary_uncovered`；(C) 檢查一致時通過傳給經過的全部目標，不符只給直接目標（預期欄的定義和它自己的門檻、決定結果的分支、guard、invariant 錨點和它的 Predicate），上游經過的定義是新的結果 `inconclusive`（有關的列不符，無法判斷）。求值預算用完時，只有沒檢查的列可能碰到的目標是「還沒檢查」。D464 的操作結果和 `effect` 見下面 D464 補充的現況；D472 讓 Workspace 設定把缺口改成擋 G2 的部分沒有做（[plan/phase-1](../../plan/phase-1.md)「之後的工作」）。
      - **主張目標**〔共識：D455〕：用既有的元素 ID 和認得出的位置定位：公式或 Predicate 的門檻、決策表分支的輸出、狀態路徑的結果；不從自然語言猜規則。
        - 2026-12-18 由 D464 補充：操作的每個結果、每個 `effect` 也是主張目標；例子列的 `{ outcome }`、`{ after }` 欄照 §2「受測的操作和結果」算出 actual 來比對〔共識：D464〕。
          - 現況〔實作：#296〕：目標多兩種：`outcome`（錨在操作上、有 `outcome` 的 `condition`、`permission` 錨點，結果的合成經過的地方；輸出結果的決策表的分支照舊是 `decision_branch`）和 `effect`（Rule 的每一筆 `expression.effects`）；錨在操作上的 invariant 照舊是 `invariant_anchor`，帶 `operationId`、`outcome`。結果欄的直接目標是預期或算出的結果的錨點（預期成功時是全部錨點）和決定結果的分支，其他錨點是上游；after 欄的直接目標是算它的 `effect`，結果的合成是上游。結果的合成現在只算錨點和決定結果的分支，那些 Predicate 和決策表的欄讀到的公式、門檻不算；after 欄是由定義算出的名詞時，錨點和分支也不算。這只會少算，不會把沒讀到的算成通過；同一列寫結果欄就都算到。所以結果對、after 錯時，不符只給 `effect`，結果的錨點照樣通過（D476 (C)）。
          - 更正〔推得：D476 (A)(C)〕（2026-12-25）：`effect` 算一個名詞的值時實際讀到的公式、Predicate 和門檻，也在那個名詞的 after 欄的計算路上，所以算斷言；它們是上游，不符時是無法判斷。用操作後的值求的定義、決策表和 invariant 在這一列實際讀到那個名詞時也一樣；`if` 沒走到的一邊、`any`、`all` 短路沒有算到的名詞不算，決策表算每一欄讀到的。同一筆 `effect` 裡沒有寫預期值、也沒有被讀到的名詞，它讀到的只算命中。同一個結果有好幾筆 `effect` 算同一個名詞或清單的同一個欄位時，每一筆讀到的都算。沒有套用 `effect` 的列（例如只有結果欄）照舊不算命中。之前只被 `effect` 讀到的公式和門檻一律顯示沒命中，和 D476 (A) 不一致。
          - 更正〔推得：D476 (A)(C)〕（2026-12-26）：計算實際讀到決策表的輸出時，那張表決定結果的分支、和它的欄讀到的公式、Predicate、門檻，也在計算路上，算斷言，不符時是無法判斷。公式、Predicate、`effect` 和另一張表的欄讀到輸出都一樣，欄是由定義算出的名詞時也算到那個定義。之前這些只算命中。同一個定義在操作前、操作後（或事件路徑的不同步）各求一次時，各自算那一次讀到的，不混在一起。
        - 2026-12-21 由 D491 補充：覆蓋報告給每個操作另外列它的結果目標，Rule 上的錨點和 `effect` 目標保留〔共識：D491 (2)〕。
          - 現況〔實作：#296〕：覆蓋報告（`get_coverage`、追溯矩陣）多一塊 `operations`：每個沒有軟刪除的操作一列，每個結果一個目標（結果 ID、`key`、在操作檔案裡的位置）；摘要多 `operationOutcomes`（操作數、依結果分別數的目標數、缺口數）。操作不屬於 Feature，篩選 Feature 時照樣列整個 Workspace 的，不分頁。Workbench 在追溯矩陣的摘要下面列。結果目標只在覆蓋報告裡收集，不改變 validate 的診斷，整體驗證和聚焦驗證的結果照舊相同。
            - 命中：列的受測的操作是這個操作、模型算出的結果是它就命中，有沒有結果欄都一樣。所以沒有結果欄的列也命中結果的合成經過的目標（Rule 上結果的錨點、它們的 Predicate 和門檻），沒有其他列寫預期值時這些目標從沒命中變成 `no_expected`〔推得：D455、D491 (2)〕：D491 (2) 的命中看模型算出的結果，D455 的命中是列的計算實際經過的地方。
            - 預期的結果是模型算不出的結果（`source: "environment"`~~，和暫時當成算不出的 `whenUnavailable` 引用的結果，§2~~；2026-12-21 第 6 步之後 `whenUnavailable` 引用的結果由模型算，D493 (2)）、而且和算出的結果不同時，只有預期的那個結果算命中（~~結果是求不出~~ 2026-12-29 起看 after 欄〔共識：D578〕：都相符是通過，有不符是不符，有求不出的是求不出，沒有填 after 欄是缺預期值；換成別的結果時，預期的和換成的都是不符），模型算出的結果不算命中〔推得：D491 (2)、D463 (1)、D455 (3)〕：D491 (2) 寫「模型算不出的結果（`source: "environment"` 等）看列的結果欄」，所以這一列的結果由結果欄決定，模型合成的那個結果不是這一列的結果，不算命中；D463 (1) 的 `source: "environment"` 由外部系統決定，模型算不出；~~D455 (3) 這種預期是「已表達、模型不可驗」，所以結果欄預期的那個結果是求不出。~~
            - 結果照 D455 分：命中了但沒有結果欄是 `no_expected`；結果欄一致是通過；預期的是模型算不出的結果（由環境決定的結果看 after 欄，見上一點），或求不出結果時，結果欄預期的那個結果是求不出（`not_evaluable`）；求值預算跳過的列可能給操作的任何一個結果（`unchecked`）。結果欄不符時預期和算出的結果都是直接目標，兩個都算不符〔推得：D476 (C)、D491 (2)〕：作者寫了預期值的那個結果相當於「預期欄的定義」，模型算出的結果相當於「決定結果的分支」，D476 (C) 讓兩者都是直接目標。
            - 列沒有結果欄、after 欄，validate 不合成它的結果時，覆蓋另外為目標合成一次：這次的求值不算「列求值到這個定義」（證據層級，D265）、不記邊界覆蓋的比較，扣另一份和 validate 同樣大小的求值預算，所以 validate 和覆蓋的預算照舊在同一列用完。那份預算用完之後，這種列只有操作的結果目標算還沒檢查（`unchecked`），大的 Workspace 會比較早出現；這份預算只影響操作的結果目標，Rule 上的目標（錨點、Predicate、表的分支、`effect`）照 validate 那一側的結果算：這種列 validate 本來就不求值，沒命中的照樣是 `not_hit`、照樣是缺口。同一份索引裡公式、Predicate 的編譯共用；同一組輸入的求值結果在一次 validate、一次覆蓋計算裡共用，合成不重算相同的輸入，算完就丟，不跟著索引留在快取裡。
            - 有結果目標還沒檢查（`unchecked`，任一份預算用完）的操作，覆蓋報告的那一列標 `incomplete: true`：這個操作的結果目標沒有查完，還沒檢查的結果可能是缺口（D276 的檢查沒有完成，D472 的 D 級）。
        - 2026-12-21 由 D492 修訂：操作的結果目標的缺口和 Rule 上的 D455 目標相同，一個結果沒有「預期相符而且通過」的列就是缺口，取代 D491 (2) 的「沒有列命中的結果是覆蓋缺口」；交接照 `handoff.blockingCoverageGaps` 的 `exampleTargets` 處理操作的結果缺口，和 Rule 上的目標缺口一樣〔共識：D492〕。
          - 現況〔實作：#296〕：摘要的缺口數和 Workbench 標的缺口是結果為沒命中、命中了但缺結果欄、求不出、無法判斷、不符的目標，和 Rule 的目標缺口同一組結果（D492 (1)）；每個結果目標帶 `gap`，Workbench 照它標，不另外判斷。交接的範圍是交接範圍內的 Rule 錨定的操作：設定列了 `exampleTargets` 時，這些操作的每個結果缺口以 `coverage.example_target` 列在 `readiness.blocking`，`node` 是操作，`path` 是結果在操作檔案裡的位置（`/outcomes/<i>`），base 上照同樣的規則算出 `preExisting`；結果目標沒有查完（`incomplete`）的操作另外以 `coverage.outcome_targets_incomplete` 列在 `readiness.advisory`（檢查沒有完成，`path` 是 `/outcomes`）；沒列時照 Rule 的目標缺口的既有做法，缺口不出現（D492 (2)），`coverage.outcome_targets_incomplete` 也不出現〔推得：D472 (D)、D492 (2)〕（理由：這項檢查只為 D492 (2) 的擋 G2 服務，沒設定時結果缺口本身不進交接，這項檢查有沒有做完也不進；validate 的預算用完時照舊報 `example.evaluation_incomplete`）。
            - 和 base 比對時用結果 ID 代替位置〔推得：D459、D483 (2)、D463 (1)〕：結果是有 ID 的元素（D463 (1)），D483 (2) 比對新的已知矛盾時把例子表的列索引換成列 ID 再比，結果目標的缺口同樣換成結果 ID 再比；缺口本身的 `path` 不變（另外帶結果 ID，`target`）。所以變更集在前面插入或調換結果的順序時，base 上就有的缺口照樣標 `preExisting`，新的結果的缺口也不會因為位置相同被當成 base 上就有的（D459）。交接以 API operation 為範圍（D463 (5)）還沒有實作，API operation 範圍在它實作時接上。
      - **命中**〔共識：D455〕：看列實際命中的決策表分支，不看輸出碰巧相同。兩列都命中同一個分支時，另一個走得到的分支仍顯示沒命中。
      - **結果**〔共識：D455〕：每個目標分得出沒命中、命中了但缺對應的預期值、有預期值但求不出值或分析沒有完成、不符、通過五種；經證實走不到和還沒檢查分開；文字義務標明沒有建模或要人工檢查。比對結果和證據層級沿用既有的：一列通過不會蓋掉另一列的不符，重放成功不會替沒檢查的效果加分。
      - **缺口**〔共識：D455〕：放回既有的覆蓋和 Rule 檢視，每個缺口指得出目標和有關的 Scenario 列；推得出候選輸入時沿用建議的例子列（§7.4，D347），預期值留給作者照規格填。完整的決策表通過檢查器、依據照舊是證明（[18](18-handoff.md) §2.1）時，照樣可以顯示「拒絕分支沒有例子」；補了命中那個分支、有對應的預期值而且通過的列之後，這個缺口才消失。
        - 缺口只是報告，不屬於 §7.4 的四種診斷，不擋 G2 和 merge〔推得：D455〕。
        - 2026-12-18 由 D472 修訂：D455 的目標缺口是 E 級的覆蓋缺口，只報告；和其他覆蓋缺口一樣可以由 Workspace 設定改成擋 G2，預設不擋〔共識：D472〕。
    - 各依據的層級〔推得：D265、D306、D312〕：Scenario 的例子表每一列都一致（有下面「檢查標示」的第四種來源），而且列實際求值到那條 Rule 的定義（公式、Predicate 或決策表）時是例子求值一致；只是被 `demonstrates`、列只檢查別的定義時是結構正確，標示寫出實際檢查了什麼（D265）。其他 Scenario、衍生路徑的證據、人接受的其他依據是結構正確；invariant 錨點連到 Predicate 時見上面；決策表見 [18](18-handoff.md) §2.1。錨點連到另一條 Rule 的 Predicate 時，同一次求值只記在錨點那一格：Rule A 的 invariant 錨點連到 Rule B 的 Predicate，Scenario 只 `demonstrates` A 時，A 的錨點依據是例子求值一致，A 的 Scenario 依據是結構正確〔共識：D403〕。
    - 「證明」這一層能處理的片段由 D345 擴大：區間分析、線性算術的判定程序、有長度上限的 list 的展開；處理不了的仍是「檢查沒有完成」（[26](../cross-cutting/26-packaging-migration.md) §8.1）〔共識：D345〕。
      - 2026-12-09 由 D360 補充讀法：「處理不了的仍是檢查沒有完成」指需要證明才算完成的檢查證不出時，W-03 沒有這種檢查；宣告的主張證不出、抽樣也沒有反例時，只標證據層級（例如「抽樣通過；證明：處理不了（非線性）」），不產生診斷〔共識：D360〕。
  - **邊界覆蓋**〔共識：D328〕：工具從結構找出全部邊界，算出每一列落在哪裡，回報邊界覆蓋；沒有例子的邊界列成資訊，不屬於 §7.4 的四種。~~邊界的定義和證據主張的寫法由 W-03 的設計定案〔待討論〕。~~ 邊界的定義和證據主張的寫法是實作細節，照 [W-03 設計第三版](../research/w03-design-v3.md) §3.5 的建議做，dogfood 時可以調整：這一條已經把它定為資訊，定義怎麼調都不改變任何診斷的種類〔推得：D328〕。
    - 比較的位置只算 `eq`、`neq`、`gt`、`gte`、`lt`、`lte`，`in` 不算〔推得：D328〕：邊界的定義照設計第三版 §3.5，切換點只定義在這六種比較和決策表的區間上；`in` 是等於幾個值之一，沒有順序上的邊界。
    - **不可能有例子的不算**〔共識：D538〕：一個門檻缺的切換點全部證明了哪一列都落不上去時，不列成資訊，也從門檻的總數扣掉，主張寫出扣掉幾個。只證明了一部分的照舊列，並標出哪幾個不可能；證不出來、還沒算完的照舊列、照舊算，抽樣沒找到不算證明。公式宣告的 `min`、`max` 和「沒有值」相同。
      - 證明的範圍要包含每一列例子〔推得：D538、D523〕：例子列的定義後來求不出值，之前算過的比較照樣算數。所以比較的門檻另外要證明它所在的定義在每一組合法的輸入上都求得出值；決策表的欄要不看其他欄也證得出來；操作移除清單裡的筆之後，不檢查參照的參數（D518 (3)）指到那份清單時不扣。不符合的照舊列，訊息寫明只有求得出值的輸入落不上去。宣告不可能的組合照舊算：例子列寫得進去。
      - 名詞的端點照舊列〔推得：D538〕：端點本身一定是合法的值，走不到只是讀它的東西求不出值。
    - 可以不給的名詞和公式多一個值域端點「沒有值」〔推得：D328、D498 (1)〕：沒有任何一列不給它時列成資訊，附建議的例子列。不分型別，數值以外的也算。
    - 只算這一列實際讀到的〔推得：D328〕（2026-12-26 更正）：公式引用的別的公式、Predicate 這一列沒有讀到時（`if` 沒走到的一邊、`any`、`all` 短路），裡面的比較不算；和目標的命中（D476 (A)）同一個判斷。之前依賴的定義一律先算好，沒讀到的比較也算成有例子。決策表的欄每一欄都讀，照舊算。
    - `effect` 讀到的比較也算〔推得：D328、D464 (1)、D476 (A)〕（2026-12-25 更正）：after 的值由 `effect` 算出來時，算那個值實際走到的公式和 Predicate 裡的比較，和直接求值的公式走到的一樣，算這一列走到了那條 Rule 和那個切換點。`if` 沒走到的一邊不算；預期值不符、算出的值超出範圍的列照樣算，和一般公式相同（邊界覆蓋只看有沒有算到，符不符由例子的檢查回報）。同一筆 `effect` 裡沒有要求它的值的名詞（沒有寫預期值，要檢查的定義、決策表和 invariant 在這一列也沒有實際讀到它）、沒有套用 `effect` 的列（例如只有結果欄）不算。操作後的值求不出、讀它的定義因此沒有求值時，不知道會不會讀到，也不算。之前只被 `effect` 讀到的門檻一律顯示沒有例子，和本條「實際算到」的定義不一致。
  - **規格的 mutation 測試**〔共識：D345〕：工具自動微調公式和決策表的常數、比較子（例如門檻 ±1、`≥` 改 `>`），看例子能不能發現；抓不到的列成「例子太弱」的提示，量測例子的強度，和邊界覆蓋一起用。微調的通用部分照 D344 可以放進 bedrock；「例子太弱」的提示是 SpecDesk 的概念，留在 specdesk。~~提示的歸屬（是否和邊界覆蓋一樣只列成資訊）、微調的種類和預算由 W-03 的設計定案〔待討論〕。~~ 2026-12-09 定下：
    - **歸屬**〔共識：D360〕：存活的 mutant（「例子太弱」）列成資訊，和邊界覆蓋相同，附上能分辨兩者的建議例子列。
    - **微調的種類**〔推得：D345〕：運算式裡的數值字面值 ±格點；比較子 `gte`↔`gt`、`lte`↔`lt`；`matches` 的樣式一處重複的次數少一次或多一次、拿掉 `foldCase`〔推得：D345、D497〕；量詞 `forall`↔`exists`〔推得：D345、D487〕；取第一筆的 `orderBy` 少一層、一層的方向相反、拿掉 `where`〔推得：D345、D498 (2)〕；決策表數值儲存格的端點 ±格點、開閉互換；一次只改一處。至少有一列在改過的規格上從一致變成矛盾，就算抓到；改過的規格讓原本一致的列求不出值（未完成）時也算抓到，例子一樣分辨得出這個改動〔推得：D345、D360〕；區間分析證明改了也不影響任何可能輸入的 mutant 排除，不算存活。產生 mutant、對一組通用的測試向量判斷存活在 bedrock；把列轉成測試向量和提示在 specdesk。
      - 決策表的 mutant 只改規則的儲存格，不改不可能的組合：改不可能的組合會讓例子落進值域之外，依 D371 是「例子和不可能的組合衝突」，不是從一致變成矛盾。例如宣告「年齡 < 18 × 金卡」不可能時，不產生「年齡 < 19 × 金卡」〔共識：D372〕。
      - 儲存格寫單一的值 v 時當成閉區間 v～v 套用端點 ±格點，往內移會變空的不產生，所以只產生 v−格點～v 和 v～v+格點：「件數 = 3 → 免運」產生「件數 2～3」「件數 3～4」，不產生「件數 = 2」「件數 = 4」；量的是門檻兩側有沒有例子，和 D328 的邊界覆蓋一致〔共識：D373〕。
      - 改完之後涵蓋的值（格點上、欄的範圍裡）相同的 mutant 只留一個，例如 integer 欄的 `lt 51` 和 `lte 50`：實作細節（`packages/bedrock/docs/decision/table-analysis.md`）。
    - 預算的數值、按需計算（讀取工具和 Workbench）而不放進 validate，是實作細節（D345 (C)）。
  - **例子列的來源標示**〔共識：D345〕：例子列標明來源（從需求寫的或推導的）；一致性檢查出現矛盾時，提示比較可信的一邊，不自動判定誰對，矛盾的診斷歸屬照 §7.4 不變。~~欄位的寫法由 W-03 的設計定案〔待討論〕。~~ 欄位是例子列必填的 `source`（`requirement` 或 `derived`），沒有預設值（§2「例子表」）〔共識：D356〕；矛盾時 `requirement` 提示「例子照需求寫：先檢查公式或需求本身」，`derived` 提示「例子是推導的：先檢查例子」〔推得：D345、D356〕。
  - **公式的 property-based testing**〔共識：D347〕：D328 的抽樣從 expression 的定義產生，補強例子表、不取代它；手寫的例子表仍是唯一把數字釘在需求上的東西。
    - 自動產生（作者不用另外寫）：依名詞的型別、範圍、精度、幣別產生合法輸入，偏向 if 條件、比較子門檻和區間端點附近的值（端點來自 D345 的區間分析和 D326 的方塊代數）；自動推出的性質包括結果落在宣告的範圍內（違反是 D314 的已知矛盾）、求值不出錯（除數不為零、不超過位數上限、捨入後 scale 正確）、每個 if 分支都有輸入走得到（走不到就提示那段公式不會生效）、結構上推得出的單調性；找到反例時自動縮成最小的輸入。
    - 作者另外寫的性質（選用）：一級的性質撰寫，包括關係型（metamorphic）性質，也就是兩次求值之間的關係（例如「其他條件相同、數量增加時小計不減少」「折價券為 0 時折扣後金額等於小計」），Expression 要能綁兩組輸入。自動推出的性質只抓得到定義內部的矛盾，抓不到需求寫錯，所以保留撰寫的性質。
    - 標示照上面的證據層級：通過只顯示「抽樣通過」；能用 D345 的區間分析或線性算術證明的，升級成「證明」；seed 由內容決定（D328）。反例轉成建議的例子列，見 §7.4。
    - 產生器、自動推出的性質、縮小和關係型性質的求值是通用能力，照 D344 放在 `bedrock/expression`，公開 API 不提 SpecDesk；性質和 Rule 的對應、反例的提示和建議的例子列留在 specdesk。
    - ~~具體的 API、性質的撰寫格式、自動推出性質的完整清單和預算由 W-03 的設計定案〔待討論〕。~~ 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §2.8、§3.4 定下：
      - **撰寫格式**〔共識：D361〕：Rule 的 `expression.properties`，每個性質是 `{ id, key, title?, assume?, followUp?, holds }`。`assume` 是來源輸入要滿足的 Predicate；`followUp` 是由來源輸入算出的第二組輸入（名詞 → 新值，沒列的名詞照抄；list 名詞可以用 `map` 改每一筆的欄位）；`holds` 是要成立的 Predicate，引用加上 `run: "followUp"` 時讀第二組輸入的值。第二組輸入超出名詞的範圍時捨棄那個樣本並計數，全部捨棄時回報檢查沒有完成。證明層證得出 `assume` 永遠不成立時是未完成（§7.4），不管 `holds` 證不證得出；`assume` 成立得了、但證得出沒有任何合法輸入檢查得到 `holds`（第二組輸入永遠超出範圍，或求值永遠失敗）時，和樣本全部捨棄一樣是檢查沒有完成〔推得：D360、D361〕。
        - **有輸入求不出值時不說已證明**〔共識：D539〕（2026-12-27）：`assume` 成立、第二組輸入合法時，`followUp` 和 `holds` 要在每一組輸入都求得出值，才標成證明。沒有反例、但有一組求不出（除以 0、超出宣告的範圍、讀到沒有的值、並列）時是檢查沒有完成（`property.sampling_incomplete`），附那組輸入和原因；原因是讀到沒有的值或並列、性質自己已經報 `property.value_absent`、`property.order_tied` 時不重複報。證不出、抽樣也沒有找到時只標抽樣通過〔推得：D360〕。`assume` 求不出值的輸入不算。`any`、`all` 照寫的順序求值，前面已經決定結果時後面不求，所以「組數是 0，或每組人數不超過 6」求得出，順序反過來就求不出〔推得：D539〕。
        - **`assume` 自己寫的除法**〔共識：D540〕（2026-12-27）：有合法的輸入除以 0 時報 `property.evaluation_failure`（未完成），附那組輸入，因為那些輸入會默默不檢查；沒有查完是 `property.sampling_incomplete`。引用的公式和 Predicate 自己報；它們求不出值，或 `assume` 讀到沒有的值時，當成有某個合法的值再看自己寫的除法，所以結果不受寫的順序影響。讀到決策表的輸出時照表決定的值（D542）。
        - **讀決策表的輸出時照表算**〔共識：D542〕（2026-12-27）：性質讀到決策表的輸出（直接、經過公式或 Predicate、經過由輸出算出的名詞）時，輸出由表的輸入決定，表又讀另一張表的輸出時遞移；反例寫的是表的輸入。`run: "followUp"` 讀的輸出照第二組輸入重算。例子：沒有一條規則同時給「自動」和「可以編輯」時，性質「自動的不能編輯」是證明；以前兩個輸出各自當成任何值，報出不存在的反例。
          - 表沒有單一答案的輸入（和 §7.4「表沒有單一答案的輸入」同一種算法：缺口、互相矛盾、欄的值求不出、有操作欄、表不合法）不算反例，也不能說證明了：先查其他的輸入，那裡的反例照報；沒有反例、而這種輸入可能發生時是檢查沒有完成（`property.sampling_incomplete`），寫出一組。`assume` 裡沒有讀到這種輸出的條件可以排除它們，讀到的不行：輸出沒有值，條件就沒有答案。宣告成 `infeasible` 的組合和走不到的狀態（D355；同一份 Lifecycle 的好幾個 member 各自走得到、但不會一起出現的也是）不會發生，不檢查；第二組輸入落在 `infeasible` 的組合時是檢查沒有完成。表太大、寫不出哪些輸入是哪個值時，輸出照舊當成任何值，證明成立照樣成立，找到的反例可能不是真的，是檢查沒有完成；知道哪些輸入是哪個值、只是寫成一個式子太大時，找到的輸入照表算一次，還是不成立就是反例〔推得：D464 (2)、D468、D495 (1)、D542〕。
          - 公式和 Predicate 自己的檢查（結果在宣告的範圍內、求值不失敗）照舊看輸出型別的任何值〔推得：D468、D542〕：它們和表之間的約定是輸出的型別，每張表各自檢查，改了表不會讓別處的公式變成有問題。代價是公式超出範圍的反例可能是表給不出的組合（`formula.result_out_of_range` 照舊擋 merge），要在公式裡寫明那個組合是多少，或放寬宣告的範圍。
        - 性質不被引用，不進名稱空間，`key` 在這條 Rule 裡不重複〔推得：D324〕；反例是已知矛盾，因為性質和公式都是規格，規格自己打架（D276）〔推得：D276〕。
      - **自動推出的性質和反例的歸類**〔推得：D276、D312、D314、D347、D360〕：結果在宣告的範圍內（反例是已知矛盾）；求值不失敗（除以 0、讀到沒給的值、取第一筆時並列〔推得：D498 (1)、(2)〕的反例是未完成，位數超過上限是檢查沒有完成；捨入後的 scale 由定義時的型別檢查保證，不需要抽樣）；每個 if 分支走得到（證明走不到是未完成，只是抽樣沒走到是資訊）；結構上的單調性（用符號分析推得，顯示成「證明」，不會有反例）。
        - 「求值不失敗」升級成證明時，證明只涵蓋除以 0、讀到沒給的值、取第一筆時並列〔推得：D498 (1)、(2)〕和超出宣告的範圍；位數上限不在證明的範圍裡，照舊由抽樣檢查，超過上限是檢查沒有完成。標示寫明證明涵蓋的是什麼〔共識：D395〕。例如名詞「數量」是沒寫範圍的整數、公式是「數量 × 10」時，「求值不失敗」是證明，1,000 位數的數量求值時超過位數上限不是反例。求值的其他上限（一次求值的工作量、list 的筆數）照同樣的道理也不在證明的範圍裡〔推得：D395〕。
      - **產生器、縮小和 seed**〔推得：D328、D337、D343、D347〕：依名詞的型別、範圍、精度、幣別產生合法輸入，偏向值域端點、比較門檻和決策表區間端點的兩側；反例縮到局部最小，結果是決定性的；seed 是編譯後定義的 digest，改 `key` 不改變 seed 和結果，內部 ID 不同也不改變（§7.4「證明和抽樣在哪裡算」）。證得出的主張標「證明」，否則抽樣，沒有反例標「抽樣通過」。
        - 前提很少成立的主張〔推得：D328、D347、D523、D526〕：「指到同一間」「時間相接」這種條件要好幾個值剛好對得上，照型別隨機產生的輸入幾乎都不符合，查了等於沒查。所以照舊抽一輪之後，符合前提的不到一半時，再從符合前提的輸入出發，每次改一到三個地方；起點由證明層找，加上已經抽到的。第一輪照舊，原本找得到的反例不會變少。例子：預約成功要同時滿足九個條件，200 個隨機輸入只有 1 個符合；改了之後 400 個左右裡有 100 個，漏掉「停用的會議室不能預約」時找得到反例。
      - **抽樣通過至少要檢查到 10 個符合前提的輸入**〔共識：D526〕：不到 10 個、也沒有反例時，是檢查沒有完成，訊息寫找到幾個。細節〔推得：D360、D496、D523、D526〕：
        - 同一個輸入抽到好幾次只算一個；沒有前提、或前提沒有擋掉任何樣本時照樣本數算，可以給的值本來就不多（例如只讀一個 boolean）不算太少。
        - 符合前提的輸入本來就不到 10 種時，證得出沒有別種、而且每一種都檢查過，就是抽樣通過，標示寫明沒有別種。讀的名詞都是純量時才判斷得出來：全部的合法輸入在樣本數的 10 倍（2,000 種）以內就每一種都檢查，否則一組一組問證明層還有沒有別種。讀到清單、或證明層答不出來時照報，訊息寫明不知道還有沒有別種。
        - 限定大小全部成立（上面「限定大小」）是證明，不看樣本有幾個。
        - 檢查到的太少、但至少有一個時，報告寫檢查沒有完成，判斷矛盾是不是 merge 新造成的時算查完了〔共識：D529〕（§7.4「證明和抽樣在哪裡算」）。比對兩個 `effect` 時檢查到的太少，讀那個名詞的 invariant 和操作後的值照樣檢查，找到反例照報；沒有找到時 invariant 不說成立，是檢查沒有完成〔推得：D495 (1)、D526、D529〕。
        - 寫了 `assume` 的 invariant 錨點也照這條算；一個符合的都沒有、也沒有證明永遠不成立時照舊是資訊（D368、D579）。
        - 沒有完成的訊息寫出兩件事，作者才知道要改哪裡：抽樣的情況（幾個樣本、幾個符合），和證明為什麼沒有成功（用完工作量、非線性、清單沒有上限、不支援的寫法、不能確認）。抽樣通過的標示和覆蓋的主張寫出檢查到幾個；有重複時另外寫有幾種。
      - API、產生器的分布、縮小的順序和預算的數值是實作細節。
- **正規化覆蓋率**〔共識：D398〕：統計有多少 Rule 帶結構化內文；statement 裡有數字或門檻、卻沒有結構化內文的 Rule 給提示。它和上面的測試依據覆蓋是兩件事：測試依據覆蓋看 Rule 有沒有被接受的驗證依據，正規化覆蓋率看 Rule 有沒有機器讀得懂的內文；所有檢查都通過時，靠它看得出有多少 Rule 沒有東西可以檢查。排在 W-07（[plan/phase-1](../../plan/phase-1.md)）。~~哪些內容算結構化內文、定義類和非功能需求的 Rule 算不算在分母裡、「有數字或門檻」怎麼判斷、提示的診斷種類和嚴重程度、顯示在哪裡還沒有定，在 W-07 的設計階段由 owner 確認〔待討論〕。~~ 2026-12-14 定下〔共識：D402〕：
  - **算結構化內文的**：決策表、公式、Predicate、~~Lifecycle 的錨點~~任何一種錨點（Lifecycle、操作、名詞）〔共識：D579〕。例子表不算，它掛在 Scenario 上，已經算在測試依據覆蓋。只有錨點的 Rule 算進比例，~~但 statement 有數字時照樣提示（錨點記不住數字）~~ 提示照下面「提示的條件」（2026-12-15 由 D413 修訂）。
  - **分母**：全部的 Rule，扣掉標了「不需要正規化」的。這是 Rule 上的標示，比照「不需要 UI」（`uiNotNeeded`）：標了就不進分母、也不提示；欄位是 `normalizationNotNeeded`，和 `uiNotNeeded` 一樣只存 `true`（W-07 實作時定的名稱）。非功能需求的 Rule 照放在分母裡；領域定義是名詞節點、不是 Rule（D321），沒有東西要排除。
    - 這個標示算在 Rule 的 digest 裡，和 `uiNotNeeded` 相同：標上或拿掉都讓交接變舊、讓綁在這條 Rule 上的豁免和「接受為驗證依據」失效；skill 提醒寫 Rule 的時候就決定要不要標〔共識：D412〕。
  - ~~**「有數字或門檻」**：第一版只認 statement 文字裡的阿拉伯數字，全形數字和百分比也算；中文數字（例如「一萬」）會漏，等 W-06 的資料出來再調。只看 statement 的文字片段，引用片段（名詞或 Rule 的 ID）不看〔推得：D402〕。~~ 2026-12-15 由 D413 修訂成下面五條；實作在 W-08，在那之前照這一條。
  - **數值由作者標示**〔共識：D413〕：statement 裡有意義的數值寫成數值片段，刻意不是數值的數字（引用的章節、D 編號）寫成純文字片段（[21](../cross-cutting/21-relations.md) §2「數值片段和純文字片段」）。
  - **提示的條件**〔共識：D413〕：有數值片段、卻沒有決策表、公式或 Predicate 的 Rule 給提示；只有錨點的 Rule 照樣提示，但出現在 invariant 錨點連到的 Predicate 裡的數值不算，出現在這條 Rule 的 `effect`、`choice` 裡的也不算〔共識：D579〕（後者還沒實作，DevilTea/specdesk#347 第 73 項）。沒有數值片段的 Rule 不提示，文字裡的數字再多也一樣。
    - 提示列出沒有被檢查到的數值片段〔推得：D413〕。
    - 「連到的 Predicate」〔推得：D312、D368、D384、D413〕：這條 Rule 的 invariant 錨點的 `predicate`（可以是別的 Rule 的），連同它沿 `{ formula }`、`{ predicate }` 遞移用到的公式和 Predicate（[21](../cross-cutting/21-relations.md) §5 的依賴範圍），以及錨點的 `assume`：`assume` 決定抽樣的範圍，裡面的數值有被用到。Predicate 不存在、不是 Predicate，或所在的 Rule 實際上已軟刪除時不算，比照 D384。
    - 「出現在裡面」〔推得：D359、D369、D413〕：數值片段的原文先做 NFKC（全形的數字、百分比符號、逗號、小數點變成半形），取出裡面每一個數字（逗號只在三位一組時當千分位），依數學上的值和那些定義裡 `integer`、`decimal`、`money` 字面值比較（D369 的正規形式）；後面接百分比符號的數字 x，和 x、x ÷ 100 都算相同。每一個數字都比得到才算出現；取不出數字的原文（例如「一萬」）算沒有出現。單位和幣別不比：statement 的「秒」「元」對不到單位的名稱（D359 的單位是開放詞彙），而且提示只是資訊。
      - 實作時的細節〔推得：D413；W-08〕：百分比符號要緊接在數字後面才算百分比；數字前面緊接著負號（`-` 或 U+2212）時，和 x、−x 的字面值都算相同（「3-5」的連字號分不出來），沒有負號的數字不和負的字面值相同；遞移用到的公式或 Predicate 不存在或所在的 Rule 已軟刪除時跳過那一個，其餘照算。
    - 例子〔推得：D413〕：數值片段是「30,000」，錨點連到的 Predicate 是 `orderTotal >= 30000`，或是 `orderTotal >= threshold`、`threshold` 是常數 30000 的公式，都算出現。Predicate 寫成 `orderTotal > 29999` 不算出現，照樣提示：改成和 statement 相同的寫法，或接受這筆資訊。
  - **沒有標示的數字**〔共識：D413〕：文字片段裡沒有標示的數字另外列出，作者改寫成數值片段或純文字片段之後消失。
    - 認哪些數字〔推得：D402、D413〕：沿用 D402 第 3 點，阿拉伯數字（全形也算）和百分比符號；中文數字照舊不認。
    - 範圍〔推得：D402、D413〕：沒有實際上已刪除、沒有標「不需要正規化」的 Rule 的 statement 文字片段。標了的 Rule 不進分母、也不提示，標不標示都不影響結果，所以不列。每個文字片段一筆診斷，診斷裡每段連續的數字是一項，中間的逗號和小數點、後面的百分比符號算在同一項；像內部 ID 的字串已經有 `semantic.text_looks_like_id`（[21](../cross-cutting/21-relations.md) §2），裡面的數字不重複列。名詞的 `definition` 和 Scenario 的步驟不列：它們不在正規化覆蓋率裡。
    - 列在哪裡〔推得：D276、D296、D402、D412、D413〕：validate 的建議性診斷，種類是資訊，和像內部 ID 的字串相同；寫入回應的驗證結果也帶，作者寫的時候就看得到。Workbench 在 Rule 的檢視列出來。`readiness` 和交接不列：`readiness` 的資訊只照 D402 第 5 點收正規化的提示，其他資訊不列（D276、D296）；交接只放一行比例（D402 第 5 點）。不擋寫入、merge 和交付。診斷的 `code` 是實作細節。
      - W-08 的實作〔推得：D413〕：診斷是 `semantic.text_number_unmarked`，位置是那個文字片段；單獨的百分比符號也是一項。Rule 的讀取（MCP、HTTP）在有沒有標示的數字時多一個 `unmarkedNumbers`（每個文字片段的索引和裡面每一項的位置、原文），Workbench 的 Rule 檢視用它列出來；數值片段在 Workbench 沒有另外的樣式。
  - **digest**〔推得：D339、D412、D413〕：兩種片段是 statement 的內容，算在 Rule 的 digest 裡：把文字改標成數值或純文字，和標「不需要正規化」一樣，會讓交接變舊、讓綁在這條 Rule 上的豁免和「接受為驗證依據」失效，引用它的一方也算受影響（D147）。skill 提醒寫 Rule 的時候就標好。
  - **搜尋和顯示**〔推得：D324、D413〕：兩種片段在顯示字串裡就是原文，大綱、搜尋、交接的 `statementText` 和被引用時的第一行都不變（[21](../cross-cutting/21-relations.md) §2「顯示」）。
  - **提示的嚴重程度**：只列成資訊，不擋 merge、也不擋交付，和邊界覆蓋、「例子太弱」同一級，不屬於 §7.4 的四種。
  - **顯示在哪裡**：Workbench 顯示比例和每一筆提示；`readiness` 把它列在資訊；交接文件只放一行比例。
- **檢查標示**〔共識：D250、D265〕：另一個標示，有機械檢查支撐的格子加上它。標示寫出實際檢查了什麼（例如「路徑在模型上重放成功」），不寫籠統的「經過檢查」〔共識：D265〕。標示本身不改變覆蓋算不算通過；通過檢查器的決策表另外是上表的一種驗證依據〔推得：D264、D265〕。第 1 階段的來源有三種：
  - 帶 `eventPath` 的 Scenario 在 Lifecycle 上重放成功：標在這個 Scenario `demonstrates` 的那些 Rule 的 Scenario 格；
  - 錨定的事件出現在衍生路徑上，那份 Lifecycle 的檢查有做完，而且整份沒有 assertion FAIL（探索性的和已豁免的也算）：標在 Lifecycle 格〔共識：D577〕；
  - 決策表通過檢查器，沒有缺口和矛盾（§8）：標在 Rule 本身那一列。
  - W-03 加上第四種〔推得：D250、D265、D312〕：例子表的每一列在公式、決策表和 Lifecycle 上都一致時，標在這個 Scenario `demonstrates` 的 Rule 的 Scenario 格，寫「例子表 N 列在公式、決策表和 Lifecycle 上求值一致」。
- **追溯矩陣的欄位**〔共識：D250〕：「Scenario」欄列手寫的 Scenario；新增「Lifecycle」欄，列這條 Rule 的錨點。依據的種類和檢查標示都在格子裡分開顯示，只有宣告的格子和空白的格子看得出差別。
  - 每一列標出被接受的驗證依據和它的種類〔共識：D264〕。Lifecycle 欄的 invariant 錨點標「衍生路徑的證據」，permission 錨點的事件可達標「事件可達」〔共識：D264〕。決策表和「其他」兩種依據沒有對應的欄，標在 Rule 本身那一列〔推得：D250、D264〕。

## 7. Lifecycle〔共識：D250〕

### 7.1 定位

- 有生命週期的主體（例如變更集、專案、Review 留言串）可以建一個選用的一等資源 Lifecycle，用 merifold 的有限狀態行為模型描述主體的狀態和事件；它不是整個語意模型必經的骨幹，沒有生命週期的內容維持 Rule~~、Clause 和 Contract~~〔共識：D231〕。
- 有 Lifecycle 的範圍裡，模型管順序，Rule 管條件：哪些事件在哪個狀態能發生、會到哪裡，以 Lifecycle 為準；條件和資料以錨定在那個轉換上的 Rule 為準〔共識：D232〕。
- **什麼時候用**〔共識：D250〕：主體有會停留的狀態，而且同一個事件在不同狀態下能不能發生、結果不同。試作裡模型找得到的是順序和可達性的缺口；資料條件、安全、兩份儲存不一致、崩潰復原這幾類模型幫不上，仍然只寫 Rule。
- **細化的方式**〔共識：D250〕：大多是加正交的面向（member）、把一個轉換展開成子流程，或拆開一個狀態。抽象版不另外手寫，而是投影到某個 member、再把細狀態併進粗狀態的折疊檢視（§7.5）。
- **分類**〔共識：D243〕：Lifecycle 屬於語意規格分類（`semantic`），不新增分類 ID（D130 的分類 ID 是持久識別名稱）。
- **Review 的錨點**〔共識：D250〕：Lifecycle 算語意節點，留言用 `{node: <Lifecycle ID>}` 錨定整份 Lifecycle（[27](../cross-cutting/27-review.md) §3）；第 1 階段不提供錨定到單一狀態或事件的寫法。

### 7.2 內容

- **specdesk 自己的格式**〔共識：D323〕：2026-12-07 起 Lifecycle 不原樣存放 `bedrock/lifecycle` 的 Config。member、狀態、事件、assertion 各是一個元素，帶內部 ID 和英文識別名稱 `key`；說明、發動者、條件事件、過渡步驟、中斷（D300）和必要標示寫在同一個元素上，每個元素只寫一次；轉換、合成、折疊用元素的 ID 引用。分析時編譯成 `bedrock/lifecycle` 的 Config，分析結果和原樣存放時相同（D310）。決策表、公式和 Predicate 也用同一個模式：存 SpecDesk 的格式、分析時編譯成 bedrock 的輸入、診斷對回元素的 ID〔共識：D343〕。
  - **編譯名稱和「相同」的意思**〔共識：D337〕：編譯時名稱一律用元素 ID 衍生的名稱（`x` 加上 ID 去掉連字號的 32 位十六進位），分析只看 digest 涵蓋的內容，改 `key` 不改變任何分析結果；以 `key` 為名稱的 Config 只用在給人看的 Config 檢視和等價性測試。上一句的「相同」指判定、數量、可達狀態、覆蓋的義務相同（可達狀態數、可用事件表、衍生案例數、每一條 assertion 的結果、`define()` 的診斷、整合層 lint 標出的項目），同樣長度的見證路徑可以和舊格式不同（試作 slice A 的三份模型各有 10 條）。
    - bedrock 回傳的名稱（快照、事件、診斷的 `path`）去掉 `x` 就是元素 ID，再對到元素的位置和 `key`、title 顯示；診斷訊息裡的名稱換成 `key`〔推得：D337〕。
      - ~~診斷的位置〔推得：D337、D342〕：寫入時拒絕的診斷指向請求裡的位置（MCP 寫的是 key 檢視，位置是 key 檢視的 JSON pointer）；建議性診斷和 validate 的診斷屬於存放的檔案，位置是元素格式的 JSON pointer（`/machines/<機器 ID>/…`），訊息裡用 `key`。~~ 2026-12-08 由 D353 取代，見下一條。assertion 的檢查結果以 assertion 元素的 ID 識別〔推得：D337〕。
      - **診斷的位置**〔共識：D353〕：MCP 回應裡所有 Lifecycle 診斷的位置（寫入時拒絕的診斷、寫入回應的建議性診斷、`get_semantic_node` 的檢查結果、搜尋的 `fields` 等）一律是 key 檢視的名稱位置，和 Agent 寫入的格式一致；validate（看檔案、擋 merge 的那一層）和存放的資料維持元素格式的 ID 位置（`/machines/<機器 ID>/…`），訊息裡用 `key`。
        - 分界〔推得：D353〕：寫入回應裡的 `validation`（這一批寫到的資源的驗證結果）也是回應的一部分，Lifecycle 檔案上的項目同樣寫成名稱位置，key 檢視轉不出來（內容不合法）時維持檔案裡的位置；獨立的 validate（`validate_change_set` 和它的 HTTP 端點、merge 時的檢查）看的是檔案，維持元素 ID 位置。衍生 Scenario 的截斷、算不出來等診斷指向根機器的名稱位置。
      - 衍生案例和劇本的先後跟著 ID 衍生的名稱，不跟著 `key`；這是「ID 命名下改 `key` 不改變任何輸出」的一部分〔推得：D337〕。
    - **比對範圍**〔共識：D351〕：衍生案例數比 compact 之前的數字（effects 和 global），每個效果案例的效果（最後事件、長度、Then）也要相同；compact 之後的數字只在四份 fixture 上比對（第 1 階段結束條件 3 的 52、40、160）。compact 只拿掉路徑是另一個保留案例嚴格前綴的案例，不改變覆蓋的義務；同一個效果有多條等長的最短路徑時，選到哪一條由名稱順序決定，所以能併掉的數量會不同。有行為 error 的模型只比「無效」這個判定，回報哪一個錯誤、停下前列出的 warning 由探索順序決定，不比；預算邊界上，「行為 error」和「檢查沒有完成」可能因探索順序而不同。ID 命名下改 `key` 不改變任何輸出。
  - digest 以行為的投影計算（結構和 ID），不含說明和 `key`，所以只改說明不會讓交接過期，也不讓 Lifecycle 矛盾的豁免失效（[18](18-handoff.md) §2.1）〔共識：D323〕。
    - digest 包含元素上的旗標（事件的發動者、條件事件、中斷，狀態的過渡步驟，assertion 的必要標示：凡是會改變檢查結果的旗標都算行為）和 `fold`，只排除說明（`title`、狀態的敘述、主體的 title 和 summary）、`key`、`notes` 和 `derivedFrom`；改發動者或過渡步驟會讓交接過期、讓豁免失效。D250 曾把過渡步驟列為說明（下面劃掉的「文字只放外殼」），由 D339 修訂〔共識：D339〕。
  - assertion 的必要或探索性必填（`necessary: true` 或 `false`），沒有預設值，缺少時寫入拒絕〔共識：D323〕。
  - D300 的中斷事件、D301 的 fold 鏈照原本的語意搬進新格式〔推得：D300、D301、D323〕。
    - fold 的鏈式合併（遞移、循環時沒有結果）是 SpecDesk 撰寫格式的語意：specdesk 的編譯器先把 fold 正規化成平坦的分割（每個細狀態對到一個粗狀態），鏈和循環在這一步處理（循環時不產生折疊檢視，照 D301 回報）；`bedrock/lifecycle` 只接收平坦的 merge 對應〔推得：D343、D344〕。
  - ~~元素的欄位和 JSON 形狀、合成重用同一個 def 時的引用路徑、`key` 不重複的範圍是否沿用下面「名稱」的三種、編譯器放在 bedrock 還是 specdesk（照 D325 的內聚準則），由 F-00 定案〔待討論〕。~~ 2026-12-08 照 [F-00 設計提案](../research/f00-foundation.md) §4 定下：
  - **檔案結構**〔推得：D323、D54〕：`subject`、`root`（根機器的元素 ID）、`machines`（以元素 ID 為 key，所有 FSM 和合成的宣告都攤平在這裡）、選填的 `fold`、`notes`、`derivedFrom`。Config 的 `defs` 只是詞法範圍；元素用 ID 引用，不需要詞法範圍，編譯時其他機器都放進根的 `defs`。元素的完整欄位和例子見設計提案 §4.2、§4.13。
  - **元素**〔推得：D323〕：機器（FSM 或合成）、member、狀態、事件、signal、observable、assertion 各有工具配發的 UUIDv7 和 `key`；route 沒有自己的 ID。FSM 的初始狀態寫在 FSM 上；說明和旗標（`title`、發動者、條件事件、中斷）只寫在根的公開事件上，因為錨點只能指向公開事件、衍生 Gherkin 只用公開事件的 title（§7.3、§7.5），寫在 member 內部的事件上時拒絕寫入。同一台 FSM 被好幾個 member 使用時，狀態的敘述共用，顯示和衍生 Gherkin 前面加上 member 的 title。
    - 「好幾個 member 使用」照 member 路徑算：一台 FSM 只被一個合成使用、那個合成又被兩個 member 使用時，FSM 也出現在兩條路徑上。前綴寫整條 member 路徑的 title（沒有 title 時用 `key`），以「／」連接，例如「第一段／審核：已完成」；只寫最內層 member 的 title 會分不出兩條路徑〔推得：D323〕。
  - **狀態的 `title`**〔共識：D437〕：狀態可以帶選填的 `title`（一行，給人看的短名稱，例如「草稿」「可以審查」），和事件的 `title` 一樣是說明，不算進 digest；Workbench 的狀態圖顯示它，沒有時顯示 `key`，敘述在滑過時顯示。衍生 Gherkin 照舊用敘述（§7.5）。Lifecycle 的 Impact 照舊看整個檔案（[21](../cross-cutting/21-relations.md) §5），所以只加 title 也讓錨定它的 Rule、引用它的 Scenario 受影響，交接不過期〔推得：D439〕。
  - **`key` 的範圍**〔推得：D250、D323〕：照下面「名稱」的寫法，套用到所有元素；機器在整份 Lifecycle 內唯一，member 在同一個合成內，狀態在同一台 FSM 內，事件、signal、observable、assertion 各自在同一台機器內，不同種類可以同名。
  - **合成重用 def 時的引用路徑**〔推得：D323〕：指向合成裡的狀態時另外寫 member 路徑，也就是從根往下到那台 FSM 的 member ID 陣列；根是合成時一定要寫，即使那台 FSM 現在只被一個 member 使用。顯示時寫成 D256 的 `outer.inner=state`。
  - **元素 ID 的範圍**〔推得：D57、D323〕：元素 ID 在整份 Lifecycle 裡不重複，不同種類的元素也不能共用 ID（ID 衍生的名稱和對回元素都靠 ID 唯一）；寫成小寫的 UUIDv7，編譯名稱要能唯一換回元素 ID。
  - **根不能是 member**〔推得：D323〕：編譯時只有根以外的機器放進根的 `defs`，根本身不是可以引用的宣告，所以 member 的 `machine` 指向根時寫入拒絕。
  - **FSM 的事件要被用到**〔共識：D349〕：FSM 的事件元素必須出現在某個狀態的 `on`，或某個 signal filter 的 `event`；~~否則寫入時拒絕（同一個資源的檢查）~~（2026-12-18 由 D472 修訂：沒有用到的事件是 D 級的未完成，比照 `define()` 的「沒有用到的宣告」，不擋寫入），診斷指向那個事件元素。
    - 現況〔實作：#288〕：寫入不再拒絕；validate 報 `lifecycle.unused_event`（advisory 的未完成），位置是那個事件元素。
  - **舊格式的匯入**〔推得：D277、D323〕：舊格式照 D277 只有外殼明確標成必要的 assertion 才算必要，匯入成元素格式時沒標示的寫成 `necessary: false`，標成必要的寫成 `true`。
    - 共用 FSM 的外殼〔共識：D350〕：同一台 FSM 被多個 member 使用時，對每條 member 路徑的外殼逐一比較，沒寫的路徑當成 `{}`；任何路徑不同就回報 `lifecycle.import_conflict`，有寫和沒寫也算不同；不自動拆開 FSM。
  - **MCP 的 key 檢視**：讀取時回傳以 `key` 為 key、`id` 放在裡面的形狀〔推得：D323〕；寫入是整份取代，元素帶 `id` 就是那個既有的元素（可以改 `key`，這就是改名），沒帶 `id` 時同一個範圍裡同 `key` 的既有元素沿用它的 ID，找不到的 `key` 是新元素，沒出現的既有元素就是移除（引用照 §7.3「名稱被刪掉時」）〔共識：D342〕。
    - ~~元素帶的 `id` 要是這份 Lifecycle 既有的、同一種元素的 ID；ID 由工具配發（D134），新元素不寫 `id`，寫了不認得的 `id` 時寫入拒絕〔推得：D342、D134〕。~~ 2026-12-08 由 D352 取代，見下一條。
    - **不認得的 `id`**〔共識：D352〕：元素帶的 `id` 在這份 Lifecycle 裡找不到，只要是格式正確的小寫 UUIDv7、而且這份 Lifecycle 裡沒有其他元素使用，就當成這個元素的 ID（新元素用它，不另外配發）；D230 衝突時把自己的版本寫回、或同一個變更集刪掉元素後帶原本的 ID 加回來，引用不會斷。ID 只要求在一份 Lifecycle 內不重複（D57、D323）。別種元素正在使用的 ID、同一次寫入重複明寫的 ID 照舊拒絕，格式不對照舊拒絕。
      - 衝突的 Lifecycle 兩個版本另外附上 key 檢視（`get_change_set_conflicts` 的 `ours.keyView`、`theirs.keyView`），把自己的版本寫回就是把 `ours.keyView` 整份寫回〔推得：D352、D230〕。
    - 一個沒有 `id` 的元素照 `key` 沿用的 ID，同一次寫入裡又被另一個元素用 `id` 明確指定（用 `id` 把 `a` 改名成 `b`，同時新增一個沒有 `id` 的 `a`）時，照 D342 的字面兩者是同一個 ID，違反元素 ID 不重複，寫入拒絕；要分成兩次寫入〔推得：D342、D57〕。
    - 同一個 `id` 明確寫在兩個元素上時，第二個元素寫入拒絕（元素 ID 不重複），不會以後蓋前〔推得：D342、D57〕。
    - key 檢視的元素不寫 `key` 欄位，`key` 就是屬性名稱；`id` 只出現在 key 檢視，存放的元素格式以 ID 為 key〔推得：D323〕。以 `key` 為名稱的 Config 檢視（D337）也從同一個讀取提供，只供閱讀。
  - **編譯器放在 specdesk**〔推得：D325、D337〕：元素格式是 specdesk 自己的格式，帶發動者、條件事件、過渡步驟、中斷、必要標示、敘述這些 specdesk 的概念；編譯器和把結果對回元素的程式跟著格式。編譯名稱照 D337 用 ID 衍生的名稱之後，bedrock 的輸出本來就以元素為單位，`bedrock/lifecycle` 不需要改。
  - 下面的表格和接下來劃掉的幾條是 D250 原本的格式，保留作歷史紀錄。

| 欄位 | 內容 |
| --- | --- |
| `subject` | 主體的 title、summary |
| `model` | ~~merifold 的 Config（單一 FSM 或合成），照 merifold 的格式原樣存放~~（D323：改成元素，分析時才編譯成 Config） |
| `events` | ~~每個公開事件的 title（Gherkin 用語）、發動者（`user`、`service`、`environment`）、是否條件事件、是否中斷事件（`interrupt: true`，D300）~~（D323：寫在元素上） |
| `states` | ~~每個狀態的敘述、是否過渡步驟（會停留的狀態和中途步驟分開）；合成用 `<member>=<state>` 當 key（巢狀合成用以 `.` 連接的 member 路徑，例如 `outer.inner=state`〔共識：D256〕），單一 FSM 直接用狀態名稱~~（D323：寫在元素上） |
| `fold` | ~~抽象檢視的設定：投影到哪個 member、哪些細狀態併進哪個粗狀態；寫成鏈時遞移合併並列「未完成」診斷，循環時不產生折疊檢視（D301）~~（D323：寫在元素上） |
| `assertions` | ~~以 assertion 的完整路徑（巢狀 `defs` 的路徑加上名稱）當 key，同名的 assertion 分得開〔推得：D277〕；`necessary: true` 標成必要；沒標示算探索性（D277）~~（D323：寫在元素上） |
| `notes` | 和其他語意節點一樣不屬於規格（D69） |

- 每個 Lifecycle 一個檔案，有內部 ID（D57），可以軟刪除（D58）；放在 `semantic/lifecycles/<id>.json`（[20](../cross-cutting/20-storage-identity.md) §2）。
- ~~**撰寫格式**〔共識：D243〕：第 1 階段直接寫 merifold 的合成加上上表的外殼。有 guard 寫法、再編譯成 merifold Config 的撰寫格式，等重寫完 specdesk 自己的規格再考慮。試作量到新增一條路徑要手改約 15 處（等價的文字版約 4 行），guard 寫法能減少其中一部分，代價是多一層編譯器和兩份格式。~~
  - ~~編譯成 merifold Config 的專用撰寫格式列入 [backlog](../backlog.md)，當長期研究；常見 Lifecycle 修改的 MCP 巨集操作在 dogfood 之後評估（[24](../cross-cutting/24-mcp-skills.md) §3）〔共識：D262〕。~~
  - 2026-12-07 由 D323 修訂上面兩條的撰寫格式：specdesk 自己的格式就是撰寫和儲存的格式，不再有外殼和 Config 兩份，backlog 的長期研究拿掉。常見 Lifecycle 修改的 MCP 巨集操作照 D262 在 dogfood 之後評估〔共識：D323〕。
- ~~**文字只放外殼**〔共識：D250〕：`model` 只放 merifold 解讀行為用的欄位。title、敘述、過渡步驟這類說明寫在外殼；`model` 裡出現這些欄位時拒絕寫入。這樣只改說明不會改到模型的 digest（[18](18-handoff.md) §2.1）。~~
- **名稱**〔共識：D250〕：member、狀態、事件名稱是英文識別名稱（小寫開頭的 camelCase），~~屬於保留名稱（§7.6、[20](../cross-cutting/20-storage-identity.md) §3）~~（D323 之後是元素的 `key`，改名只改 `key`，不是保留名稱）；中文放在~~外殼的~~ title 和敘述。不重複的範圍分開算：member 名稱之間、同一個 member 的狀態名稱之間、公開事件名稱之間，三者可以同名（試作的變更集模型就有同名的 member 和事件）。D323 之後擴充到所有元素，見上面「`key` 的範圍」〔推得：D250、D323〕。
- ~~**模型裡的識別名稱**〔推得：D250〕：「文字只放外殼」也涵蓋名稱，所以 `model` 裡所有的識別名稱（根的 `id`、`defs` 的名稱、assertion、observable、signal 的名稱）和 member、狀態、事件一樣用英文識別名稱。~~ 主體的 title 和 Feature~~、Contract~~ 一樣只能一行（D253）。
- ~~**外殼和模型一致**〔推得：D250〕：外殼的 `events`、`states`、`fold`（以及 `assertions`〔推得：D250、D277〕）寫了模型裡沒有的名稱時拒絕寫入（同一個資源本身的不一致，§2）；直接改模型拿掉名稱時，同一次寫入要一起改外殼。~~ D323 之後每個元素只寫一次，沒有兩份要一致。事件 title 和狀態敘述只能一行（衍生 Gherkin 的步驟用它們，§2、§7.5）〔推得：D250〕。camelCase 的規則套用到所有事件的 `key`，包括 member 內部的事件〔推得：D250、D323〕。
- ~~**merifold 的格式改變**〔共識：D250〕：`model` 照 merifold 的格式原樣存放，所以 merifold 的 Config 格式改變（例如 0.1 到 0.2）就是 Workspace 的 schema 改變。第一次公開發佈之前照 D112 由 Agent 或一次性的腳本調整。~~ 2026-12-07 由 D323 修訂：Config 不再是 Workspace 格式，`bedrock/lifecycle` 可以照 D310 調整；Workspace 的格式版本照 D332〔共識：D323、D332〕。
- **檢查的預算**〔共識：D250〕：`define()`、`verifyAssertions` 和整合層檢查都帶上限（可達狀態數、時間），數值在實作時決定。模型本身有效、只是超過上限時，寫入照樣成功，產生「檢查沒有完成」的診斷，照 D241 處理。
  - 「模型本身有效」要先確定〔推得：D250〕：上限在編譯完成之前就用完（例如資料太深、節點太多），有效性根本沒有檢查，這時拒絕寫入；只有編譯完成、探索可達狀態時超過上限，才寫入並回報「檢查沒有完成」。2026-12-18 D472 之後：寫入時拒絕的是存放的大小上限，A 級；探索時用完照舊是檢查沒有完成，D 級〔推得：D472〕。
  - **上限**〔共識：D421〕：Lifecycle 檢查的上限是平台設定，預設值從量測定；公式證明的上限也是（§6「證明的上限」）。以下是實作的細節〔推得：D421〕：
    - 設定是 `SPECDESK_LIFECYCLE_WORK_LIMIT`（工作量，預設 4,000,000，10,000 到 1,000,000,000）。可達狀態數和轉移數的上限跟著它走（工作量除以 50、除以 10），不另外開設定：量到的模型都是工作量先用完。`define()`、assertion 和衍生路徑共用這一份；guard 抽象（§7.4）裡不帶 guard 的那一次分析也用它；帶 guard 的每一次分析，快照數和轉移數的上限也跟著它走，工作量和組合數照 D415 的兩個上限。衍生路徑的條數上限（1,000）不變。
    - 超過時照上面的規則：寫入照樣成功，回報「檢查沒有完成」，訊息寫出設定的名稱和現在的值。
    - 量測（2026-12-15，產品的管線，Node 24，雲端開發環境，單次執行）：`define()` 每 1,000,000 工作量大約 0.3 秒，assertion 大約 0.5 秒；記憶體到 11,000,000 工作量為止多用 50 到 190 MB。`define()` 是同步的，在寫入的獨佔鎖裡跑（[20](../cross-cutting/20-storage-identity.md)）；assertion 和衍生路徑也是同步的，在讀取、validate 和批次回應時跑，不在鎖裡。
    - 預設值的依據：舊的固定值 1,000,000 是照試做時最大的模型（468 個快照）定的，計數器的寫法（§7.5，D416）很快就超過。4,000,000 之下，量到的三個計數器（上限各 12、13、15，最多 4,096 種組合）都查得完，上限各 15 的整個檢查大約 1.5 秒；鎖裡的 `define()` 最久大約 1 秒，整個檢查最久大約 3 秒。再往上每多 1,000,000 大約多 0.3 秒在鎖裡，所以不再提高預設值，要查更大的模型由部署的人調高。
    - 讀法：組合數不能直接換算成工作量，還要看 member 的個數。同樣是 4,096 種組合，三個計數器查得完，六個各 4 個狀態的 member 查不完；兩個上限 100 的計數器（10,201 種組合）和五個上限 5 的計數器（7,776 種）也查不完。照 D416 的指引寫的模型，量到的（三個上限 10 的計數器、十個上限 1 的）在預設之下查得完，最久大約 1 秒。
    - ~~沒有改的上限：整合層檢查列出可達轉移的工作量（20,000,000）和 `eventPath` 重放的工作量（1,000,000）照舊是固定值，owner 決定的是 `define()`、assertion 這一組和公式證明。~~
      - 2026-12-16 定下：這兩個也改成照 `SPECDESK_LIFECYCLE_WORK_LIMIT` 按固定比例跟著走（整合層 5 倍、`eventPath` 重放 1/4），預設值之下數字不變，不另外開設定〔共識：D427〕。2026-12-16 實作。
      - 整合層檢查的可達快照數和轉移數也照同一個設定走（工作量除以 200、除以 40），預設值之下是原本的 20,000 和 100,000：只放大工作量時，調高設定的大模型會改在快照數或轉移數停下，和 D427 的理由一樣只在這裡回報「檢查沒有完成」〔推得：D421、D427〕。
      - 整合層檢查和重放用完時，訊息和 `define()` 一樣寫出設定的名稱和現在的值；重放的訊息另外寫明它用的是設定的 1/4〔推得：D421、D427〕。
      - 時間跟著設定一起變〔推得：D427〕：這兩個不在寫入的鎖裡，在讀取、validate 和批次回應時跑。預設值之下，整合層檢查用完上限最久約 5 秒、重放約 1.2 秒（F-05 時開發機上量的，見下面的程式註解所指）；調高設定時這兩個時間大約按比例變長，調低時上限也一起降。D427 實作時沒有在其他設定下重量。
    - 沒有做的：檢查不搬出寫入路徑（預設之下鎖裡最久大約 1 秒，鎖的等待上限是 15 秒）；不加時間上限（同一份資料在不同機器會有不同結果）；檢查中途不讓出執行緒，所以調到很高時，一次寫入會讓整個服務停那麼久。
  - 增量檢查（只重算改到的元件）和跨變更集快取分析結果是實作時的工程改進，不改變上面的規則；符號表示（例如 BDD）等遇到大模型再研究，列在 backlog §11〔共識：D345〕。

### 7.3 錨點

- Rule~~ 和 Clause~~ 可以錨定到 Lifecycle 的狀態或轉換〔共識：D231〕。
- **寫法**〔共識：D250〕：Rule~~ 和 Clause~~ 上的 `anchors[]`，每一筆是 `{ lifecycleId, event, kind }` 或 `{ lifecycleId, state, kind }`。
  - D323 之後 `event`、`state` 存元素的內部 ID，MCP 的輸入和輸出可以寫 `key`，寫入時換成 ID〔共識：D323〕；~~欄位形狀由 F-00 定案〔待討論〕。~~
    - 欄位形狀〔推得：D323〕：事件錨點 `{ lifecycleId, event: <事件 ID>, kind }`；狀態錨點 `{ lifecycleId, state: <狀態 ID>, member?: [<member ID>…], kind }`，`member` 是 §7.2 的 member 路徑，根是 FSM 時省略。MCP 的輸入每個位置可以寫 `key`、ID 或讀到的 `{ id, key }`（`id` 優先），輸出一律帶 `{ id, key }` 和顯示用的路徑字串。名稱寫法的檢查（camelCase）不再需要，因為存的是 ID。
    - 存放的引用要是元素 ID 的格式（小寫 UUIDv7），格式不對是資源本身看得出來的錯誤，寫入拒絕（§2）；格式對、但 Lifecycle 裡沒有那個元素，照 D110 在 validate 處理〔推得：D323、D110〕。這一條也適用於決策表的 Lifecycle 條件（`member` 是 member ID 陣列，`when` 的值是狀態 ID，`guards[].event` 是事件 ID）和 `eventPath` 的事件（§7.5、§8）。
    - MCP 輸入裡的 `key` 在整批套用後的 Lifecycle 上換成 ID（同一批新建或改名的 Lifecycle 照新的內容）；換不到（Lifecycle 不存在、讀不懂，或那個 `key` 不存在）時整批拒絕，診斷指向那個引用，作者改寫存在的 `key` 或直接寫 ID（寫 ID 時才照 D110 留到 validate）〔推得：D323、D342〕。guard 的 `key` 在這條 Rule 的 condition 錨點的事件裡找；兩份以上的 Lifecycle 都有這個 `key` 時分不出是哪一個，寫入拒絕，要寫 ID。這只是輸入寫法的限制，存的 ID 沒有 D274 的歧義〔推得：D323〕。
  - `event` 只能是公開事件（合成的 `events` 裡的名稱；單一 FSM 的轉換事件），member 內部的事件不能錨定。「錨定在轉換上」就是 `event` 錨點。
  - ~~`state` 在合成裡寫成 `<member>=<state>`（巢狀合成用 member 路徑，例如 `outer.inner=state`〔共識：D256〕），單一 FSM 直接寫狀態名稱。~~ D323 之後存元素的 ID；`outer.inner=state` 這種路徑字串只用在顯示〔共識：D323〕。
  - 種類和允許的目標：

    | 種類 | 意思 | 目標 |
    | --- | --- | --- |
    | `condition` | 決定某個條件事件會不會發生 | 只能是 `event`，而且是條件事件 |
    | `data` | 事件帶的資料，或資料上的後果；只用在沒有操作觸發的事件〔共識：D536〕 | 只能是 `event` |
    | `permission` | 誰能發動這個事件 | 只能是 `event` |
    | `invariant` | 某個狀態下、或某個事件之後一定成立 | `state` 或 `event` |

    不允許的組合在寫入時拒絕（§2 的寫入錯誤）。
  - 種類只描述用途，不再決定覆蓋；覆蓋照 §6 的驗證依據〔共識：D261〕。
- **錨在操作上**〔共識：D463〕：錨點也可以是 `{ operationId, kind, outcome? }`。一條 Rule 可以錨在好幾個操作上。細節和例子見 [research/modeling-extension](../research/modeling-extension.md) §1.3。

  | 種類 | 意思 | 結構化內文 |
  | --- | --- | --- |
  | `condition` | 資料允不允許 | Predicate，或輸出型別是這個操作的結果的決策表；不通過時是錨點的 `outcome` |
  | `permission` | 誰可以做 | 同上 |
  | `effect` | 某個結果把名詞改成什麼，或有什麼副作用 | `expression.effects`：`{ outcome, set }`，重用 `followUp` 的形狀；沒有運算式時是文字的副作用 |
  | `invariant` | 某個結果之後一定成立 | Predicate，用 `run: "followUp"` 讀操作後的值 |
  | `mustRun`（**還沒實作**，D560） | 系統保證會做，見 [17](17-state-model.md) §3 | 沒有；`within`、`outcome`、`each` 選填 |

  - 事件錨點的 `data` 在操作上拆成兩種：資料合不合法屬於 `condition`，資料上的後果屬於 `effect`；只有文字的 `effect` 取代錨在事件上的 `data` 文字 Rule（D451 (4)）〔共識：D463〕。沒有操作觸發的事件照舊用 `data`；錨在由操作觸發的事件上是 B 級（`anchor.event_triggered_by_operation`）〔共識：D536〕。
  - 決策表可以有輸入欄 `{ operation: true }`，值是這條 Rule 錨定的那幾個操作，取代用 enum 名詞代表操作的權限矩陣（D262、D365）〔共識：D463〕。
    - 欄的值和輸出〔共識：D489〕：`{ operation: true }` 欄存操作 ID（MCP 寫 key），值只能是這條 Rule 錨定的操作；輸出型別寫 `{ outcome: true }`，值存結果 ID，表錨在好幾個操作上時，那一列的操作欄要只對到一個操作，MCP 寫的結果 key 依那個操作解析。輸出成功的結果就是通過；輸出好幾個成功結果的表就是 D463 (3) 要求的「決定它們的決策表」。實作在建模擴充第 4 步的第二部分。
  - 運算式加 `{ state: { lifecycleId, member? }, in }`；操作的 condition、permission Rule ~~不能讀這個操作會觸發的 Lifecycle 的狀態~~不能讀會被這個操作改到的狀態〔共識：D463、D503 (3)〕。
    - 合成的 Lifecycle 照 member 分〔共識：D503 (3)〕：這個操作任何一個結果的任何一個事件送得到的 member 都算會被改到；其他 member 可以讀，讀到的是操作之前的狀態。單一狀態圖沒有 member，整份不能讀。例子：變更集的 merge 只送到進度，條件可以讀同步狀態是不是「沒有衝突」。
      - 只看格式，不跑狀態圖〔推得：D503 (3)〕：事件送到了、但在那個狀態不會換狀態的也算；`dispatch` 送到的 member 發出的 signal 經過 `routes` 再送到的 member 也算，signal 可不可能發出照它的 `select` 判斷。事件或 Lifecycle 解析不到時整份都算。
      - 訊息寫出讀到哪一個 member、哪些事件會送到它〔推得：D503 (3)〕。
      - 現況：用輸出是結果的決策表決定時，表的欄讀什麼就是條件讀什麼，一樣是 B 級，讀 `creates` 的 Lifecycle 也是〔推得：D463、D489、D493 (3)、D503 (3)〕。位置是讀它的那一欄；同一欄對好幾個錨點、操作都不對時是一筆。表錨在好幾個操作上時，只有別的操作的列看的欄不算。同一個操作既建立又觸發同一份 Lifecycle 時，表照欄判斷，各欄報各自的（一欄讀建立的、另一欄讀觸發的，是兩筆）；Predicate 照舊只報觸發的一筆。
    - 錨點依種類定必填〔共識：D489〕：`condition`、`permission` 比照 invariant 錨點帶 `predicate`；寫 Predicate 或只有文字時，`outcome`（不通過時回的失敗結果）必填；用輸出是結果的決策表時，`predicate` 和 `outcome` 都不寫。`effect`、`invariant` 的 `outcome` 必填。組合不合是寫入拒絕（A 級）；`outcome` 不是這個操作的結果、`condition`／`permission` 的 `outcome` 是成功的結果，是 B 級。Predicate 是通過的條件，不成立時回 `outcome`（D489 的例子 `callerIsNotToken`）。
      - 2026-12-25 補充〔共識：D524 (3)(5)〕：錨在操作上的錨點多 `choice`：系統在這個結果挑的值要符合什麼（§2「操作」的 `choices`）。`outcome`、`predicate` 都必填（A 級，`semantic.anchor_choice_predicate`）；Predicate 要讀到這個結果挑的名詞，沿定義讀到也算，否則是 B 級（`anchor.choice_reads_no_choice`）。
        - 好幾條 `choice` 錨在同一個結果上時，挑到的值要符合每一條；一個 Predicate 可以讀好幾個挑的名詞〔推得：D524、D463〕。
        - Predicate 讀操作前的值、`params` 和這個結果挑的名詞。讀到這個操作回傳、沒有 `definedBy` 的名詞，或別的結果才挑的名詞，是 B 級〔共識：D524 (6)〕。可以讀這個操作觸發的 Lifecycle 操作前的狀態；讀 `creates` 建立的那份是 B 級，挑的時候主體還不存在〔推得：D493 (3)、D524〕。
    - 效果的 `operationId`〔共識：D535〕：`expression.effects` 的一項寫入時可以多帶選填的 `operationId`（操作的 `key`、`tmp:` 代號或 ID，和錨點同一個寫法），`outcome` 只在那個操作的結果裡解析；對不到操作，或結果不屬於它時拒絕寫入（A 級）。不存 `operationId`，讀回只有結果的 ID。沒有寫、結果的 `key` 對到好幾個操作時照舊拒絕（`semantic.ref_key_ambiguous`），訊息列出「操作.結果 = ID」。
    - `{ state, in }` 在例子列和證明裡的值〔推得：D282、D312、D463〕：例子列先用同一份 Lifecycle、同一個 member 的狀態欄，沒有時用 `eventPath` 走完的最後快照，兩者都沒有時，照 D312 第 5 點是未完成（`example.not_evaluable`，D 級），和閉包裡其他不是輸入欄的名詞一樣（沿 ref 讀時目標 list 不是欄也是這樣，§2）；抽樣和證明把狀態當成那個 member 的狀態集合上的 enum 變數（比照 D282 的 Lifecycle 欄）。`eventPath` 路徑中間的 guard 讀到的狀態用那一步的快照，比照 Lifecycle 欄和 D486 的時點規則〔推得：D354、D486〕。condition、permission Rule 讀了自己的操作會改到的狀態是 B 級（指到的是操作之後才會變的值，D472）；讀法不限，沿公式、Predicate、決策表的輸出、由定義算出的名詞讀到那個 member 的欄或狀態也算〔推得：D463、D468、D503 (3)〕。
      - 2026-12-21 補充〔共識：D493 (3)〕：讀這個操作 `creates` 的 Lifecycle 的狀態也是 B 級（建立之前主體還不存在）。現況〔實作：#298〕：`anchor.operation_reads_created_state`，位置是錨點的 `predicate`；整份都不能讀，不照 member 分〔共識：D503 (3)〕；同一份 Lifecycle 也被觸發、讀到的 member 會被改到時只報 `anchor.operation_reads_triggered_state`。
    - 被取代的舊寫法〔共識：D489〕：D451 (4) 事件錨點上的 `data` 文字 Rule、D262／D365 用 enum 名詞代表操作的權限矩陣，這一步照舊可以寫；skill 改教操作的寫法、舊的標明已取代，第 8 步改寫 `specdesk-spec` 時一起拿掉（[spec-migration-record](../../plan/spec-migration-record.md) §4.8）。2026-12-26 由 D536 修訂：`data` 留給沒有操作觸發的事件，不拿掉〔共識：D536〕。2026-12-29 已移除工具說明裡講舊寫法的句子；`data` 照樣收，檢查不變。
    - 現況〔實作：#292〕：錨點存 `operationId`、`outcome`（結果 ID）、`predicate`（Predicate ID），MCP 寫操作的 `key`、結果的 `key`、Predicate 的名稱，讀回 `operationId`、`outcome` 寫 ID、`predicate` 寫名稱。A 級：`semantic.anchor_outcome_required`、`semantic.anchor_predicate_kind`（`effect` 寫 `predicate`）、`semantic.anchor_kind_target`（錨在操作上的 `data`）、重複的錨點（同一個操作、種類、結果）。B 級：`anchor.operation_missing`、`anchor.operation_kind`、`anchor.outcome_missing`、`anchor.outcome_kind`、`anchor.operation_reads_triggered_state`；操作已軟刪除是 `anchor.operation_deleted`（warning；Rule 在交接範圍裡時擋 G2，D472 (F)）。`expression.effects` 的 `outcome` 要是同一條 Rule 某個 `effect` 錨點的結果（A 級，`semantic.effect_invalid`），`set` 的形狀照 `followUp`；改了 `changes` 沒列的名詞是 `effect.change_unlisted`，寫了有 `definedBy` 的名詞是 `effect.set_computed`，型別不合是 `expression.composition_invalid`（都是 B 級）。`{ state, in }` 存 Lifecycle、member 和狀態的 ID，MCP 寫 `key`，讀回寫 `{ id, key }`；Lifecycle、member 或狀態不存在是 `expression.reference_missing`。例子列缺狀態時是 `example.not_evaluable`（D 級）。試算（`evaluate_expressions`）的 `states` 也給公式和 Predicate 讀的狀態，key 和決策表的 Lifecycle 欄相同，也可以寫 Lifecycle ID；比照決策表，一個 key 對到兩個以上的狀態、或兩個 key 對到同一個狀態時拒絕（`expression.input_ambiguous`）。決策表的 `{ operation: true }` 欄、`{ outcome: true }` 輸出見下一點。錨在操作上的 invariant 的 Predicate 裡的 `run: "followUp"` 這一步不展開（`effect` 推出 invariant 的證明在第 7 步）。
    - 現況〔實作：#295〕：決策表的操作欄 `{ source: { operation: true } }` 存操作 ID、結果的輸出 `{ type: { outcome: true } }` 存結果 ID；MCP 寫操作的 `key`（ASCII 小寫比對，只在這條 Rule 的 `condition`、`permission` 錨點錨定的操作裡找）和結果的 `key`（依那一列的操作解析），讀回寫 `key`，原樣寫回存的內容不變。A 級（`semantic.decision_table_invalid`）：沒有 `condition`、`permission` 錨點卻有操作欄或結果的輸出、操作欄的值不是錨定的操作、一張表有兩個以上的結果的輸出、錨定兩個以上的操作時有結果的輸出的表某一列的操作欄沒有只對到一個操作；有結果的輸出時 `condition`、`permission` 錨點寫了 `predicate` 或 `outcome` 是 `semantic.anchor_decided_by_table`。B 級：結果不是那一列的操作的結果、或已經不在操作裡（`decision_table.outcome_missing`，交接列為失效的關聯）；操作不存在、已軟刪除照錨點的 `anchor.operation_*`。操作欄的值和結果不另外算引用，Impact 和交接沿錨點的 `anchor.operation` 走（實作細節）。試算（`evaluate_expressions`）的 `operation` 給操作欄的值（操作的 `key` 或 ID），結果的輸出寫結果的 `key`。顯示名稱是 `operation`、結果的輸出最多一個是實作細節〔推得：D463、D489〕。Workspace 有名詞也叫 `operation` 時，兩欄的顯示名稱相同，照 D377 處理：名詞用名稱寫是寫入拒絕，名詞用 ID 寫、`when` 寫欄的 ID 就寫得進去，讀回也寫 ID。例子表的操作欄的值是受測的操作（D464 (1)）：受測的操作是這張表決定的操作時算這一列給了操作欄，D380 和預期輸出的比對照用；沒有受測的操作時照舊當成這一列沒給（現況〔實作：#296〕）。
  - `effect` 改了那個結果的 `changes` 沒列的名詞，或寫了有 `definedBy` 的名詞，是 B 級〔共識：D463、D468、D472〕。
    - `effect` 改 list 名詞有三種寫法〔共識：D518 (1)〕：`map` 改每一筆；`edit` 移除、改、新增；`{ formula: <清單公式> }` 整份換掉。設計見 [research/logic-extension](../research/logic-extension.md) §4.2。
      - `edit: { remove?: { as?, where }, change?: { as?, where?, set }, add?: [{ record }] }`，三段至少寫一段（空的是 A 級）。先移除、再改、再新增，三段讀的都是操作前的值；`map` 等於沒有 `where` 的 `change`。例如存新版本時，把舊的版本移除，再加上新的一筆。
      - 性質的 `followUp` 也收這三種寫法〔推得：D361、D518 (1)〕。
      - 每一筆裡面有清單，或有文字、整數、識別值的集合時，先只能逐筆改，不能移除、新增、整份換掉（B 級）〔共識：D518 (4)〕。之後開放不影響已經寫好的規格。
    - 結果的 `returns` 列的名詞也可以由 `effect` 設：兩個清單都沒列才是 `effect.change_unlisted`。`effect` 讀這個操作回傳、操作前沒有值的名詞（沒有 `definedBy` 的，沿定義讀到也算）是 `effect.reads_returned_noun`，condition、permission 讀它是 `anchor.operation_reads_returned_noun`，都是 B 級〔推得：D515、D463〕（§2「操作」的 `returns`）。
  - **由操作觸發的事件**〔共識：D463〕：錨點只寫在操作上，事件自己不能再有錨點。一個事件要嘛由操作觸發，要嘛是環境事件；環境事件照舊錨在事件上、用決策表加 `guards[]`。操作的 condition 和 permission Rule 都算這個條件事件的 condition Rule（D232）。
    - 錨在由操作觸發的事件上的錨點〔推得：D463 (4)、D472 (B)〕：B 級，四種事件錨點都算。觸發看沒有軟刪除的操作。現況〔實作：#298〕：`anchor.event_triggered_by_operation`，位置是錨點的 `event`，Rule 實際上已刪除時降成 warning；Lifecycle 已軟刪除時不報。
    - `lifecycle.condition_event_unanchored` 照舊只看標成條件事件的事件〔共識：D493 (4)〕。現況〔實作：#298〕：觸發這個事件的操作有 condition、permission Rule 時不報；訊息建議錨在觸發它的操作上。只看幾個資源的驗證寫到 Lifecycle 時，一起讀觸發它的操作和錨在上面的 Rule。
  - 細節〔推得：D110、D250〕：重複的錨點寫入時拒絕；決策表 `guards[].event` 必須是同一條 Rule 的 condition 錨點的事件，否則寫入時拒絕（同一個節點本身的不一致）（2026-12-18 由 D472 修訂：和下一句同是 B 級，不擋寫入、擋 merge）；condition 錨定的事件存在、但不是條件事件，要看 Lifecycle 才知道，算 validate 的 error（[21](../cross-cutting/21-relations.md) §4 的種類不對）；錨點清單是集合，只換順序不算修改；~~Clause 也可以是 condition Rule；~~已刪除的節點不算 condition Rule；已軟刪除的 Lifecycle 不檢查「條件事件沒有 condition Rule」。
  - ~~一條 Rule 在兩份 Lifecycle 上有同名事件的 condition 錨點時，寫那個事件名稱的 `guards[].event` 指的是哪一個並不明確，寫入時拒絕；作者要改名或拆開這條 Rule，guard 的格式維持 §8 的寫法〔共識：D274〕。~~ 2026-12-07 由 D323 拿掉這個限制：guard 引用事件元素的 ID，不會有歧義〔共識：D323〕。
  - 語意節點和 Lifecycle 都可以用 `derivedFrom` 指向主題（21 §3「資源 → 主題」）；~~Rule、Clause 是內嵌節點，不帶 `derivedFrom`〔推得：D250〕。~~ ~~D321 之後 Rule、Clause 是自己的資源，要不要帶 `derivedFrom` 由 F-00 定案〔待討論〕。~~ D321 之後 Rule 是自己的資源，照樣可以帶 `derivedFrom`（§2）〔推得：D95、D321〕。
- 錨點存在 Rule~~、Clause~~ 上（D95 的原則 1），是結構性引用，不是新的關係〔推得：D95、D242〕；目標檢查、衍生索引、Impact 照 [21](../cross-cutting/21-relations.md) 處理。
- **錨在名詞上**〔推得：D264、D323、D472、D489 (1)、D496〕（修訂 D489 (1)：錨點多一種 `shape`；照 [research/logic-extension](../research/logic-extension.md) §2.4）：`{ nounId, kind: "shape", fields }`，說這條 Rule 講的是名詞的哪些欄位。算不算依據照 §6「形狀的錨點」。
  - `fields` 至少一個，每一個是欄位的路徑：可以走進 `record`、清單的每一筆（包括清單裡的清單）和 `{ noun }` 沿用的型別，不沿 ref 走到對方的清單。存欄位 ID 的陣列；MCP 寫 `"infeasible.why"`，讀回來也是，所以改名不影響。`nounId` 存名詞 ID，MCP 可以寫 `key` 或 `tmp:` 代號。
  - 一條 Rule 對一個名詞只寫一筆，要的欄位都寫在裡面；可以和別種錨點放在同一條 Rule。
  - 沒有欄位的名詞（整數、文字、enum）沒有東西可以錨。那種要求寫在型別裡（範圍、樣式），Rule 在文字裡引用名詞。
  - A 級：少了 `nounId` 或 `fields`、路徑不是欄位 ID 的陣列、同一個欄位寫兩次、同一個名詞兩筆（`semantic.duplicate_anchor`）、帶別種錨點的欄位；用 `key` 寫而解析不到時整批拒絕（`semantic.ref_key_unresolved`）。B 級：欄位之後被拿掉（`anchor.field_missing`）；Rule 或名詞已經刪除時降成 warning。名詞不存在、不是名詞、已經刪除照結構性引用的一般規則。
  - 名詞、它沿用的名詞改了，錨在上面的 Rule 受影響；交接把名詞和它沿用的名詞帶進來。
- ~~D242 的「衍生」算 `event` 錨點的 permission、invariant Rule，以及錨定在 `state`、而且那個狀態出現在衍生路徑上的 invariant Rule（D248）~~：2026-12-03 改成 §6 的驗證依據：invariant 錨點是一種驗證依據，permission 錨點只顯示「事件可達」，不算覆蓋（D264）。
- **invariant 錨點可以連到 Predicate**〔共識：D312〕：invariant 錨點可以連到一個 Predicate（§2「名詞、公式和 Predicate」）；這時算不算驗證依據照 §6「invariant 錨點連到 Predicate 時」。和 Lifecycle assertion 的直接連結仍照 D261 延到 dogfood 之後。
  - ~~錨點上引用 Predicate 的欄位寫法由 W-03 的設計定案，見 [26](../cross-cutting/26-packaging-migration.md) §8.1〔待討論〕；~~ Predicate 用內部 ID 引用（D324）。2026-12-09 定下寫法〔推得：D110、D250、D312、D324〕：錨點加選填的 `predicate`，存 Predicate 的 ID，MCP 寫名稱，例如 `{ lifecycleId, state, kind: "invariant", predicate, assume? }`；一筆錨點最多一個 Predicate；選填的 `assume` 見 §6（D368）。非 invariant 的錨點寫了 `predicate`、ID 格式不對，寫入時拒絕；Predicate 不存在或不是 Predicate 是 validate 的 error。
    - **一個地方一個 Predicate**〔共識：D386〕：同一條 Rule 在同一個地方（同一份 Lifecycle、同一個狀態或事件、同一個種類）只能有一個 invariant 錨點，重複的判斷不看 `predicate`（照上面「重複的錨點寫入時拒絕」）；要主張多件事就寫一個用 `all` 合併的 Predicate，或拆成兩條 Rule。
- 一條 Rule 可以錨定多個事件，例如同一個條件的「發生」和「不發生」兩個條件事件〔共識：D250〕。
- 每個條件事件都要連到一條 condition Rule〔共識：D232〕；沒有的話產生診斷（§7.4）。由操作觸發的事件，操作的 condition、permission Rule 都算（2026-12-18 由 D463 修訂）。
- Rule 的文字和模型對順序的說法不一致時，以模型為準，要修的是 Rule 或模型其中之一〔推得：D232〕；這種不一致是 review finding（§2「結構化內容是權威」）〔推得：D261〕。
- **名稱被刪掉時**〔共識：D250〕（D323 之後是「元素被刪掉時」，規則相同）：修改模型可以刪掉還被引用的名稱；引用照 D110 處理，寫入成功、merge 被擋，Agent 在同一個變更集裡修正引用。兩個變更集同時一個刪名稱、一個新增引用時，後 merge 的那個被擋，這是刻意的。另一個做法是寫入時拒絕刪除還被引用的名稱，但它擋不住並行的變更集，最後仍然要靠 D110。

### 7.4 檢查

| 檢查 | 誰做 | 結果 |
| --- | --- | --- |
| merifold `define()` 的 error | merifold | 擋寫入，和 schema 錯誤一樣 |
| `define()` 的 warning（例如 dead end） | merifold | 診斷 |
| assertion FAIL（`verifyAssertions`） | merifold | 診斷 |
| 錨點的目標不存在、已軟刪除 | specdesk | 照 D110（[21](../cross-cutting/21-relations.md) §4）；Lifecycle 已軟刪除時，裡面的 member 或狀態不存在也只算「已軟刪除」〔推得：D110〕 |
| 條件事件沒有 condition Rule；事件沒有 title 或發動者；狀態沒有敘述 | specdesk 整合層 | 診斷 |
| 空的狀態機（沒有會改變狀態的轉換）：不需要 Lifecycle，改寫成 Rule（或決策表）〔共識：D260〕 | specdesk 整合層 | 診斷 |
| 過渡步驟只有一種結果（等於宣稱這一步不會失敗，要人確認）；標成 `interrupt` 的事件不算一種結果（D300） | specdesk 整合層 | 診斷 |
| 只用使用者能無條件發動的事件，走不到 final 的可達狀態；只檢查有 final 狀態的模型 | specdesk 整合層 | 診斷 |
| 折疊檢視出現非決定性（同一個粗狀態、同一個事件，折疊後到不同的粗狀態） | specdesk 整合層 | 診斷 |
| 跨模型的 guard 檢查：在可達、而且條件事件可以發生的快照上評估決策表的 guard，在那裡永遠成立或永遠不成立的 guard（§8）〔共識：D263〕；決策表的條件引用兩份不同的 Lifecycle 時，可達組合是各自可達狀態的直積，不推論兩者的關聯〔共識：D282〕 | specdesk 整合層 | 診斷 |

- ~~能力的歸屬照 D234：上表 merifold 那幾列和原子改名、新增 member 時的比較對齊、依事件效果選的測試覆蓋在 merifold；其餘在 specdesk 的整合層，用 merifold 的公開 API 實作〔推得：D234〕。跨模型的 guard 檢查也用 merifold 的公開 API 做，由 specdesk 負責〔共識：D263〕。~~ 2026-12-07 由 D325 修訂成下一條。
- **能力的歸屬依內聚判斷**〔共識：D325〕：和 specdesk 概念無關的通用分析放進 bedrock，共用套件內部的探索和預算；錨點、驗證依據、readiness、覆蓋和診斷種類的歸屬留在 specdesk。搬進 bedrock 的程式要達到 bedrock 的 coverage 和 mutation 門檻。
  - **bedrock 的職責邊界**〔共識：D344〕：內聚之外還要通過這個判準：一個能力要用 SpecDesk 的詞彙才說得清楚，就留在 specdesk；能寫成通用、參數化的 API（例如「只用指定的事件集合能不能到達 final」，而不是「只用使用者事件」），才可以放進 bedrock（[26](../cross-cutting/26-packaging-migration.md) §9.1）。
  - ~~哪些既有的整合層檢查要搬進 `bedrock/lifecycle`，由 F-00 列出（決定審查 B2 舉的例子是折疊和細化的檢查、和事件發動者有關的可達性、在可達快照上評估 guard）〔待討論〕。~~ 2026-12-08 照 F-00 設計提案 §6 列出如下。
  - **搬進 `bedrock/lifecycle`**〔推得：D325〕：折疊（投影到一個 member、依 merge 表合併狀態，~~鏈遞移合併、循環時沒有結果，~~找出非決定性）；只用一組指定事件時走不到 final 的可達狀態；有沒有改變狀態的可達轉換（空的狀態機）；事件序列重放和第一個走不通的位置；可達快照在某些 member 上的投影，可以限定某個事件可以發生（跨模型 guard 檢查的通用部分，D263）；可用事件表。specdesk 自己的可達圖列舉和上限刪掉，預算只剩 bedrock 一套。
    - 這六項的輸入都是 bedrock 本身的概念（member、狀態、事件集合、merge 表、事件序列），能寫成參數化的通用 API，通過 D344 的判準；API 名稱、診斷和文件照通用的說法寫，不提 SpecDesk：例如空的狀態機只回報「沒有改變狀態的可達轉換」，「應該改寫成 Rule」的診斷留在 specdesk；指定哪些事件（使用者能無條件發動的事件）由 specdesk 選〔推得：D344〕。
    - 折疊只接收平坦的 merge 對應；D301 的鏈式合併和循環的判斷是 SpecDesk 撰寫格式的語意，由 specdesk 的編譯器先正規化（§7.2），所以從上面那一項劃掉〔推得：D343、D344〕。
  - **留在 specdesk**〔推得：D325〕：fold 鏈的正規化（D301，〔推得：D343、D344〕）；缺用語、過渡步驟只有一種結果、只有中斷事件離開（欄位是 specdesk 的）；條件事件沒有 condition Rule（錨點）；選出「使用者能無條件發動的事件」、排除過渡步驟、D296 的資訊歸屬；跨模型 guard 檢查的組合（guard、條件事件、D282 的假設說明，D307）；衍生 Scenario 的文字和 mermaid；編譯器；四種診斷的歸屬。測試計畫照舊在 bedrock。
  - 細化檢查（D250 第 1 階段不做）、比較時隱藏事件、數量不固定的主體（D250 時機已定）不在這份清單裡〔推得：D250〕。
- ~~不做 data-aware 的 model checking〔共識：D263〕。~~ 2026-12-14 改寫：Lifecycle 的模型不含資料；guard 抽象（下面）是模型外的一層〔共識：D263、D405〕。
  - 2026-12-27 修訂，**還沒實作**〔共識：D501、D562〕：流程和資料一起檢查改成做，在[狀態模型](17-state-model.md)。Lifecycle 的格式照舊不含資料，guard 抽象照舊存在，只有三種主張在條件符合時改由狀態模型回答（17 章 §8.2）。在那之前照這一節。
  - W-03 之後的 spike 研究有限資料變數（列舉、有上限的計數器）和 guard 抽象（決策表條件當布林狀態一起探索）；時間仍用事件表示，不做 timed automata。spike 的結果可能修訂這一條和 D243，要 owner 確認；在那之前這一條照舊〔共識：D345〕。
    - 2026-12-15：有限資料變數的結論是不改模型，有上限的計數器寫成合成裡的 member，是狀態，不是資料，「模型不含資料」照舊；寫法和成本見 §7.5「次數和時間」〔共識：D416、D419〕。
  - 2026-12-13：guard 抽象不等 spike，排進計畫補做（W-05，[plan/phase-1](../../plan/phase-1.md)）；有限資料變數照舊留在 spike。做在 specdesk 的整合層，和跨模型 guard 檢查同一層，Lifecycle 的撰寫格式和 `bedrock/lifecycle` 的模型不改，資料不進模型；上面條件事件是環境的自由選擇的分析照舊，guard 抽象是另外加的一層，附自己的假設〔共識：D396〕。~~結果的歸類、假設說明的文字和上限還沒有定，在 W-05 的設計階段由 owner 確認〔待討論〕。~~ 2026-12-14 定下〔共識：D405〕：
    - 原本的分析推翻了、加上 guard 之後反例其實走不到的 assertion：不再算已知矛盾，改列資訊，並寫明假設。
    - 加上 guard 之後才出現的問題：assertion 被推翻算已知矛盾，附上反例的值；走不到的狀態算未完成，衍生路徑保留、標成走不到。
    - 假設說明：~~上面固定的假設說明不動~~；guard 抽象的結果另外附一句「條件照決策表判斷，用到的值在整條路徑上不變」。
        - 2026-12-15 修訂〔共識：D418〕：固定說明的第三句改寫成「不算次數，除非作者把次數寫成模型裡的狀態；沒有時間」，見 §7.5「次數和時間」；guard 抽象另外附的那一句不變。
    - guard 的組合設上限，超過時是檢查沒有完成，寫出查了幾組、共幾組，原本的分析結果照舊；上限的數值等量過再定（D414），之後改成可以調整（D415）。
    - 2026-12-15 實作（W-05，`src/platform/semantic/guard-abstraction.ts`）的判讀〔推得：D405〕：
      - **值**：guard 所在的表的輸入欄依來源合成變數（同一個名詞、公式、Predicate 是同一個變數；讀這份 Lifecycle 自己的狀態的欄從快照讀，不是變數；沿定義讀到它的狀態的見下面「跟著狀態變的值」）。表的區域把每個變數的值分成幾類，每一類取一個代表值；公式和 Predicate 當成獨立的變數，不展開它們讀的名詞（可能多算組合，不會少算）。
      - **跟著狀態變的值**〔推得：D405、D503 (3)、D523〕：欄沿公式、Predicate、決策表的輸出或由定義算出的名詞讀到這份 Lifecycle 的狀態時（操作的條件讀不會被它改到的 member，或決策表的 guard），值在路徑上會變，不能當成不變的變數。在每個快照把那時的狀態代進去：狀態就決定的是一個值，`if` 的條件由狀態決定時取那一支，`all` 有一項不成立、`any` 有一項成立就決定了（照求值的順序，前面的求不出值時整條也求不出；讀到的決策表輸出在那個狀態沒有答案時不看順序，整條都求不出）；還要看名詞的，剩下的條件是變數；還要看操作的 `params` 的投影掉。代不出來的（例如決策表同時用狀態和名詞算出一個數）在 guard 抽象裡，讀到 `params` 而且證得出一定求得出值的也投影掉（只會放寬），讀到 `params` 但是可能求不出的算不確定（見下面「不確定的邊」），其他的是 `lifecycle.guard_check_incomplete`。例子列的 `eventPath` 經過被操作觸發的事件時，也用那一步的狀態判斷：狀態就決定不成立的是 `example.mismatch`，剩下的還要看 `params` 的不限，代不出來或不確定求不求得出值的是 `example.not_evaluable`，不管讀不讀 `params`（D523）。
      - **組合**：每一組值在整條路徑上不變（D355）。guard 落在「不產生」的區域時那條邊不存在；表沒有決定（缺口、矛盾、不可能，或有一欄求不出值，例如拿沒有給的名詞去比）時照原本的分析留著那條邊；證不出一定求得出值的欄，「求不出」也算一類〔推得：D405，2026-12-27 補〕；操作推出的 guard 也一樣，見下面「由操作觸發的事件」〔共識：D565〕。因為求不出值才留著的邊是**不確定的邊**，見下面「不確定的邊」〔共識：D568〕。一組值落在某張不讀這份 Lifecycle 狀態的表的不可能區域時，那一組不算。
      - **結論**：invariant、轉移、可恢復、回應類的 assertion 在任何一組不成立就是不成立；可達類的在任何一組成立就成立。巢狀 `defs` 的 assertion 照原本的結果。反例的值寫出那一組的代表值。~~狀態的謂詞（`enabled`、`deadEnd`）照模型本身的可用事件判斷：guard 讓一個不是終點的狀態所有出口都不產生時，「之後一定會」的 assertion 會在那裡失敗，「不會卡住」（`deadEnd`）的 invariant 抓不到。~~ 2026-12-16 改成：狀態的謂詞也照那一組的 guard 判斷，被拿掉的邊上的事件在那個快照不算可用，所有出口都被拿掉的非終點狀態是 `deadEnd`〔共識：D429〕。2026-12-16 實作：`bedrock/lifecycle` 的邊過濾 `allowTransition` 本身照這個規則判斷每個被分析的宣告自己的狀態謂詞，guard 只拿掉根宣告的邊，所以這裡只影響根上的謂詞；用 `member` 選的謂詞照那個 member 自己的模型判斷，不看 guard（guard 拿掉的是根的邊，對不上 member 的模型）〔推得：D429〕。`specdesk-spec` 的「有未解的衝突時不能 merge」在 guard 之下改成成立。
      - **不確定的邊**〔共識：D568〕（2026-12-28）：因為求不出值才留著的邊，不知道那個事件會不會發生。包括環境事件的 guard 表有一欄求不出值、操作的條件求不出值、決定結果的表有一欄求不出值（它給得出的每一個結果都會觸發時不算），和由失敗的結果觸發、決定結果的表有缺口而且有規則給得出那個失敗。同一條邊另外有一個操作確定會觸發時是確定的。同一個操作的好幾個結果都觸發這個事件時合起來看：不管求不出值的條件成不成立、沒有答案的表給出哪一個結果，選到的都是其中一個，就是確定的，也不看 Rule 的先後；不同的操作各看各的。例子列也一樣。一次要試的組合超過 1024 種時不試，算不確定〔推得：D568、D565 (5)〕。環境事件的表和成功的結果只因為缺口留著的邊照舊算確定，決定結果的表互相矛盾的列也照舊（[plan/strictness](../../plan/strictness.md)）。
        - 每一組值裡，不確定的邊各自可能在、可能不在。不管哪些在都成立才是成立，不管哪些在都不成立才是不成立，其他的是沒有查完。實際的算法是兩個保守的上下界，不逐一試〔推得：D568〕：

          | 種類 | 這一組成立 | 這一組不成立 |
          | --- | --- | --- |
          | `invariant`、`transition` | 不確定的邊都算進去，走得到的快照（轉移）都符合 | 只走確定的邊就走到反例 |
          | `reachability` | 只走確定的邊就走得到 | 不確定的邊都算進去也走不到 |
          | `recoverability` | 可能走得到的每一個快照，都有只走確定的邊的路回去 | 只走確定的邊就走到一個快照，不確定的邊都算進去也回不去 |
          | `response` | 可能走得到的每一個起點，接下來的每一種走法都在步數內到；沒有確定出口的快照算可能停在那裡 | 只走確定的邊就走到一個起點，不管不確定的邊在不在，都有一種走法不會到 |
          | 謂詞 `enabled`、`deadEnd`（在根上） | 要不確定的邊在不在都符合 | 要不確定的邊在不在都不符合 |

        - 各組合起來：`reachability` 有一組成立就成立，都不成立才是不成立；其他種類有一組不成立就是不成立，都成立才是成立；剩下的是沒有查完。
        - 沒有查完的是 `lifecycle.guard_check_incomplete`，位置是那個 assertion，附那一組的值、走法，和走法上不確定的事件：哪個操作或決策表的哪一個條件求不出值。不擋 merge。
        - 決定結果的表有一欄沒有規則看、又跟著狀態變時，那個狀態代不出來就當成求不出：只有那條邊不確定，其他的照樣查〔推得：D568〕。
        - 走不到的狀態和 `unreachableUnderGuards`：不確定的邊算走得到。
      - **其他地方**：交接的 Lifecycle 加上這一句假設，assertion 附 guard 之下的結論，衍生路徑標 `unreachableUnderGuards`（MCP 的衍生 Scenario 也標）；覆蓋的「必要 assertion 失敗」照 guard 之下的結論，沒有查完的不算失敗，算檢查沒有完成〔共識：D568〕；已知矛盾的豁免範圍（D410）加上當 guard 的決策表和它們的依賴。~~寫入的回應照舊只附原本的分析。~~（2026-12-18 由 D472 修訂：寫入回應改用和 validate 相同的結論，同一筆問題只有一個級別，見 [research/modeling-extension](../research/modeling-extension.md) §13.4）
      - **由操作觸發的事件**〔共識：D463〕：guard 的區域是所有觸發它的（操作、結果）各自被選中的區域的聯集，`params` 投影掉；作者不再為它寫 `guards[]`，`guards[]` 只留給環境事件。guard 抽象照舊把 Workspace 的名詞固定在整張圖上；guard 讀的名詞在~~路徑上某個結果的~~任何沒有軟刪除的操作的任何結果的 `changes` 裡時，分析結果加註「這個值會被操作改，結果假設它不變」，列成資訊（[research/modeling-extension](../research/modeling-extension.md) §1.6）。
        - 2026-12-21 改寫「路徑上某個結果」〔推得：D463 (4)、D405 (3)〕：D463 (4) 寫「guard 讀的名詞在某個結果的 `changes` 裡時加註『這個值會被操作改』」，D405 (3) 寫「guard 讀的名詞在某個操作結果的 `changes` 裡」，都沒有限在路徑上；guard 抽象把名詞固定在整張圖上，也不知道哪個結果發生在路徑上。guard 讀的名詞沿 Predicate、公式和 `definedBy` 遞移；列成這份 Lifecycle 的 validate 的資訊。
        - 建立主體的結果〔共識：D533〕：結果 `creates` 這份 Lifecycle 時，它的 `changes` 是新主體的初值（D493 (3)），不加註。這個操作的 condition、permission（連到的 Predicate 或決定結果的決策表）、這個結果的 `effect` 或 `choice` 讀到那個名詞操作前的值時（沿定義讀到也算）照舊加註；`creates` 的是別的 Lifecycle 時也照舊。直接設定、沒有讀舊值的共用值會漏報（[plan/strictness](../../plan/strictness.md)）。
        - 被觸發的事件都套用〔共識：D493 (4)〕：不論有沒有標成條件事件。
        - 區域的細節〔推得：D463 (1)(3)(4)〕：結果 W 被選中的區域是合成時給出 W 的區域，加上觸發的事件的 `whenUnavailable` 是 W 的結果被選中的區域（不可用的條件投影掉，遞移）。只有文字的錨點的欄是固定的變數（和其他 guard 一樣在整條路徑上不變）。讀到 `params` 的欄投影掉，包括讀到參數的公式、Predicate 和決策表的輸出；也讀這份 Lifecycle 狀態的，狀態就決定得出值時不投影掉；例子列代不出來的也不投影掉（見上面「跟著狀態變的值」）〔推得：D503 (3)、D523〕。
        - 求不出值的條件〔共識：D565〕（2026-12-27 補；原本沒有寫，程式當成事件不會發生）：condition、permission 的 Predicate 和決定結果的決策表，證得出不會選到觸發的結果才拿掉那條邊，可能求不出值（或一定求不出值）時照原本的分析留著，和環境事件的 guard 表一樣。另一條條件不成立時照樣拿掉。決定結果的表有一欄求不出值時整張表沒有答案（見「給結果的表沒有答案的輸入」），可能是它給得出的任何一個結果，有缺口時也可能什麼都沒給（有好幾個成功的結果時，每一個成功的結果都可能），不拿它的其他欄說不會發生，沒有規則看的欄也算；另一條 Rule 也讀同一欄時，那一欄只限制另一條 Rule，不能說兩條衝突。表怎麼填都選不到那個結果時照樣拿掉；有沒有答案結果都一樣的表（例如每一列都給同一個結果）當成不看它的欄。投影掉的欄（讀到 `params`）可能求不出值時，那張表的欄都不限。沿定義讀這份 Lifecycle 狀態的，照每個快照看求不求得出。例子列的 `eventPath` 照同一個規則：決定結果的表可能沒有答案時是 `example.not_evaluable`，不是 `example.mismatch`；這一列求不出的欄和沒有給的欄都當成不知道，讀它的表可能沒有答案（沒有規則看的欄也算，好幾張表可以各有各的原因）：不管它們是什麼都會觸發才算通過，都不會觸發（例如另一條條件已經確定不成立）照舊是 `example.mismatch`，其他的是 `example.not_evaluable`。狀態代進去之後剩下的條件不讀 `params`，但是前面讀 `params` 的那一段有的呼叫求不出時，整條就求不出，也算不知道；那個名詞在這一列有值也一樣，因為每次呼叫各自取值。由失敗的結果觸發的事件，決定結果的表有缺口時也一樣，有規則給得出那個失敗、又沒有排在前面的失敗已經確定時留著〔共識：D568〕（原本說不會發生）。少報的寫法見 [plan/strictness](../../plan/strictness.md)。
        - 現況〔實作：#298〕：推出的區域取代 `guards[]`，邊在區域外時拿掉；推出的 guard 讀的名詞和 `guards[]` 讀的同一個名詞是同一個變數。值會被操作改是 `lifecycle.guard_value_changed_by_operation`（資訊，一個名詞一筆，列出 `操作.結果`）；推不出區域（合成沒有完成）時是 `lifecycle.guard_check_incomplete`。好幾個 `success` 的合成沒有定下來的部分，每個 `success` 都算被選中（放寬）。
          - `lifecycle.guard_value_changed_by_operation` 也出現在沒有事件被操作觸發的 Lifecycle 上：決策表的 `guards[]` 讀的名詞被某個操作的結果改掉時也報（D463 (4)、D405 (3) 的加註不限推出的 guard）。
          - guard 抽象的訊息分「決策表的 guard」「由觸發事件的操作推出的 guard」或兩種都有，照實際套用的 guard 寫（不受限的事件、併成一個值後每組值都在區域裡的事件不套用，不算）；推出的 guard 實際套用時另外附一句假設：被操作觸發的事件只在觸發它的操作的 condition、permission Rule 選到觸發的結果（包括經過 `whenUnavailable` 換過來的結果）~~時發生~~，或那些 Rule 可能求不出值時發生（2026-12-27 由 D565 修訂），操作的 `params` 不固定〔推得：D405 (3)、D463 (3)(4)〕。決策表 guard 的那一句不變。
          - 成本〔推得：D405 (4)、D415〕：區域有不限任何欄的方塊（觸發的操作沒有 Rule，或被選中的結果不受條件限制）的事件不受限，不做組合；只有出現在區域裡的欄是變數；事件的區域只讀它獨佔的變數（沒有別的事件、決策表 guard 讀，也不是快照的狀態）時，整個區域併成一個「觸發它的操作的條件成立」的 boolean（那些變數在整條路徑上不變，事件只有發生和不發生兩種情況，分析結果相同），組合數從那些變數的組合數降成 2；每組值都在區域裡時事件不受限，沒有一組值在區域裡時事件不發生。區域只要讀到一個共用的變數就整個照樣展開，不逐個變數併：區域不一定是各欄條件的乘積（例如「x < 5 而且 y < 5，或 x ≥ 5 而且 y ≥ 5」），把其中一個變數換成 boolean 會丟掉它和其他變數的關聯，結果不等價。可能求不出值的欄多一類「求不出」；沿定義讀這份 Lifecycle 狀態的來源可能求不出值時，另外多一個「求不求得出」的 boolean，組合數乘 2（D565）；併成 boolean 時~~不另外多~~最多多一類「求不出」（D568）。有不確定的邊的那幾種要檢查兩次 assertion（D568）。找區域外的值先試幾組便宜的候選，找不到再依序列舉，組合數超過組合上限時不列舉、不併；找的過程算工作量、每 50 毫秒讓出一次（D415 (3)）。組合數超過 D415 的組合上限（`SPECDESK_GUARD_COMBINATION_LIMIT`，預設 1,048,576）或用完工作量上限（`SPECDESK_GUARD_WORK_LIMIT`，併的過程和組合檢查共用）時是檢查沒有完成；併的過程用完時，訊息照下面「上限」寫出設定、試了幾組和那些變數共幾組。推出的區域每份 Workspace 版本、每份 Lifecycle 算一次，validate 的 guard 抽象和例子表共用。
      - **上限**：可以調整〔共識：D415〕。兩個平台設定〔推得：D415〕：組合上限 `SPECDESK_GUARD_COMBINATION_LIMIT`，預設 1,048,576（~~暫定 256 組~~ ~~固定 4096 組，D414~~）；工作量上限 `SPECDESK_GUARD_WORK_LIMIT`，預設 50,000,000（~~固定 2,000,000~~），每一組、掃過的每一條有 guard 的邊、assertion 檢查本身的運算都算進去。超過時的訊息寫出是哪一個設定、查了幾組、共幾組。不用時間當上限：同一份規格在不同機器上會得到不同的結果。2026-12-15 改成可調時量的數字（雲端開發環境 4 核心，單次；每個工作量單位約 0.1 到 0.6 微秒）：一張表讀 20 個 boolean（1,048,576 組、被拿掉的邊只有兩種）約 6 秒、工作量 2,300 萬，預設之下做得完；22 個（約 419 萬組）超過組合上限，立刻回報檢查沒有完成。16 個條件事件各有自己的 guard（65,536 組、65,536 種被拿掉的邊）約 6.5 秒、工作量 1,380 萬；18 個（262,144 種）要 26 秒、工作量 6,130 萬，預設之下做到工作量上限、約 22 秒後回報檢查沒有完成；20 個（1,048,576 種）不設上限要 125 秒、多用約 410 MB。14 個條件事件後面再接 1000 個狀態約 17 秒、工作量 4,410 萬，做得完；一張表讀 16 個 boolean、後面接 1000 個狀態不設上限要 98 秒、工作量 10.5 億，預設之下約 5 秒後停。所以預設之下最久約 5 到 30 秒會做完或回報檢查沒有完成。記憶體：每一組的結果邊做邊合併、不留下來，「被拿掉的邊」用編號存；預設的工作量之內最多多用約 130 MB（改之前一百萬組約 330 MB、26 萬種約 840 MB）。檢查中途每 50 毫秒讓出一次，服務仍然回應其他請求。以下是 D414 定 4096 時量的數字，當時的做法：量過的數字：`specdesk-spec` 唯一的 Lifecycle 是 128 組、約 80 毫秒。2026-12-15 用合成的大表量（雲端開發環境，單次）：一張表讀 12 個 boolean（4096 組、被拿掉的邊只有兩種）約 20 毫秒；12 個條件事件各有自己的 guard（4096 組、4096 種被拿掉的邊，每種重做一次 assertion 檢查）約 250 毫秒，每個狀態多 3 條邊時約 420 毫秒，後面再接 800 個狀態時約 1.5 秒；13 個（8192 組）約 450 毫秒；14 個（16384 組）做到 11297 組時用完工作量上限，約 0.7 秒後回報檢查沒有完成。工作量每一組開始前都看一次：掃過每個快照的邊也算工作量，「被拿掉的邊」種類很少、狀態很多的模型（3072 組、5000 到 15000 個各有 guard 的狀態）做到幾十到一百多組就停，約 1 到 3 秒回報檢查沒有完成；原本只在遇到新的種類時才看，同一個例子要 7 到 27 秒（#176 的審查找到，同一個 PR 修正）。所以 4096 組以內最慢約 1 到 3 秒，再大或狀態太多由工作量上限擋住。14 個那一筆是修正前量的，修正後沒有重量。表不能分析（編譯不過、分析沒有完成）、或每一組值在表裡都不可能時也是檢查沒有完成。~~只看幾個資源的驗證（寫入的回應）不做 guard 抽象，照原本的分析。~~（2026-12-18 由 D472 修訂：寫入回應用和 validate 相同的結論，見上面「其他地方」那一條）
- ~~上表的「診斷」在寫入和 merge 時都只是診斷，在交接範圍內列進 `readiness.advisory`~~：2026-12-03 依 D265 改成下面的四種診斷（修訂 D241）。`define()` 的 error 擋寫入；目標不存在照 D110〔共識：D241〕。
- **診斷的種類**〔共識：D265〕：readiness 的診斷分成四種：

  | 種類 | merge | G2 |
  | --- | --- | --- |
  | 未完成 | 不擋 | 列進 `advisory` |
  | 檢查沒有完成（超過檢查的預算，§7.2） | 不擋 | 列進 `advisory` |
  | 已知矛盾 | ~~不擋~~ 擋這個 merge 新造成的（2026-12-18 由 D472 修訂） | 擋正式交付，可以由人豁免（見下方） |
  | 覆蓋缺口（§6） | 不擋 | 由 Workspace 設定決定，預設不擋（D90） |

  - **和問題的分級對應**〔共識：D472〕：未完成和檢查沒有完成是 D 級，已知矛盾是 C 級，覆蓋缺口是 E 級（[21](../cross-cutting/21-relations.md) §4「問題的分級」）。已知矛盾擋這個 merge 新造成的：merge 結果有、目標分支 merge 前沒有，用診斷碼、節點和位置比對，主張找到的反例再拿到目標分支重放（§6「證明和抽樣在哪裡算」）；新的也可以豁免；~~抽樣找到的反例只擋 G2~~抽樣找到的反例和證明找到的一樣〔共識：D505〕。每一種覆蓋缺口都可以由 Workspace 設定改成擋 G2，預設不擋。
    - 現況〔實作：#288〕：見 [21](../cross-cutting/21-relations.md) §4「問題的分級」和 [20](../cross-cutting/20-storage-identity.md) §2 的現況。
  - **操作的結果**〔共識：D463〕：有任何 Rule 給出失敗的結果時，取 `outcomes` 順序最前面的；全部通過時是唯一的 `success`，好幾個 `success` 要有決定它們的決策表；觸發的事件在目前狀態不可用時，改成那個事件的 `whenUnavailable`。合成後的表沿用交接的假設說明（[18](18-handoff.md) §2.1）。
    - 合成的細節〔推得：D362、D463、D489〕：一條 Rule 在 Predicate 不成立時給錨點的 `outcome`；只有文字的錨點當成一個自己的 boolean 欄，不成立時給 `outcome`；有結果的輸出的決策表照它的分析，輸出失敗的結果的區域給那個結果，輸出成功的結果就是通過。每個 Predicate、每個只有文字的錨點是各自獨立取值的 boolean 欄，不推論公式之間的關聯（決策表的 Predicate 欄和錨點連到的同一個 Predicate 是同一欄）；依結果的順序合成一張 `first` 的表，用 bedrock 的分析。「沒有 Rule 給出」看結構：實際上沒有刪除的 Rule 的錨點 `outcome`，或決策表適用這個操作的列輸出的結果；有結果的輸出的表有 B 級的 error 時，照樣照存放的列算，只有要用表的分析的「被蓋掉」和重疊不檢查。「被蓋掉」也排除 `whenUnavailable` 引用的和 `source: "environment"` 的結果：它們由模型或外部系統給出，不是「實際永遠回不到它」（D489 (3) 的「合成的檢查照樣排除」，設計 §1.4）。
    - 現況〔實作：#295〕：診斷在操作上，位置是那個結果 `/outcomes/<i>`：`operation.outcome_not_given`、`operation.outcome_shadowed`（未完成）、`operation.failures_overlap`（資訊，~~位置是後面的那個結果~~ 一個操作一筆，位置是 `/outcomes`，訊息列出每個結果排在哪些結果前面，2026-12-25 改；原本每兩個結果一筆，失敗結果一多就蓋過其他診斷）；`operation.success_undecided`（未完成）和 `operation.composition_check_incomplete`（檢查沒有完成，決策表或合成後的表超過預算）的位置是 `/outcomes`。操作已軟刪除時不檢查；錨在它上面的決策表有 validate 的 error、編譯不出來時不檢查被蓋掉和重疊（給出照存放的列算）。每份索引先建「操作 → 錨在上面的 Rule」的對照，每條 Rule 的表只編譯、分析一次，錨在它上面的操作共用（實作細節）。只看幾個資源的驗證寫到操作時，一起讀錨在它上面的 Rule 和它們讀到的定義，結果和整個 Workspace 的驗證相同。~~事件不可用時的 `whenUnavailable` 在第 6 步。~~
    - 事件不可用〔共識：D463 (3)、D493 (2)(3)〕（2026-12-21 第 6 步）：例子列換結果的規則見 §6「受測的操作和結果」。操作上的檢查〔推得：D463 (3)、D472〕：事件在模型可達的快照不可用又沒有 `whenUnavailable` 是未完成，位置是那個事件 `/outcomes/<i>/events/<j>`；同一個結果 `creates` 這份 Lifecycle 時只看初始狀態；可達快照超過預算時是檢查沒有完成；Lifecycle 已軟刪除時不檢查；交接照合成的檢查處理，檢查沒有完成的列進 `advisory`〔共識：D579〕。照狀態分開的 `whenUnavailable`〔共識：D578〕（還沒實作）：每個可達的狀態各自看，照寫的順序，第一個寫到那個狀態的算，沒寫狀態的一項算其他狀態；沒有寫到的狀態等於沒寫；永遠輪不到的一項是未完成；同一個可達的狀態換下去會繞回走過的結果是 B 級。同一份 Lifecycle 的好幾個事件依序判斷〔共識：D494〕：從每個可達的快照照 `events` 的順序走，走到這個事件時不可用才報，前面的事件不可用時後面的不判斷，所以「先 arm 再 fire」這種依序成立的寫法不報 fire。Lifecycle 不存在或已軟刪除時不檢查的依據〔推得：D110、D472〕：操作上已經有結構的診斷（不存在是 `operation.event_lifecycle_missing`，B 級；已軟刪除是 `operation.event_lifecycle_deleted`，warning），可用性的檢查跳過、不重報。現況〔實作：#298〕：`operation.event_unavailable_unhandled`（未完成）、`operation.event_check_incomplete`（檢查沒有完成）。
    - 交接〔推得：D411、D423、D486〕：交接展開的操作（只因依賴展開進來、不在範圍內的定義）上的合成檢查（`operation.outcome_not_given`、`operation.outcome_shadowed`、`operation.success_undecided`、`operation.composition_check_incomplete`、`operation.failures_overlap`）不列進 readiness（2026-12-29 由 D579 修訂：檢查沒有完成的 `operation.composition_check_incomplete`、`operation.event_check_incomplete` 要列進 `advisory`）；沒有寫怎麼算的回傳名詞（`operation.return_not_computed`）、沒有寫改成什麼的名詞（`operation.change_not_computed`）、沒有輸入選得到的結果（`operation.outcome_never_selected`）也是未完成，同樣不列，交接也不等它的主張〔推得：D411、D423、D515、D530、D531〕。別的操作改了回傳的名詞（`operation.changes_returned_noun`、`operation.param_computed_returned_noun`）是 B 級，照 D486 (3) 擋〔推得：D486、D515〕。D411、D423 對只因依賴展開進來的定義只列已知矛盾，持有它的 Rule 的其他診斷照舊不列；D486 (3) 對展開的定義另外擋的是 B 級和失效的引用，合成的檢查是未完成、檢查沒有完成和資訊，都不在這兩類裡（檢查沒有完成的已由 D579 修訂）。D472 定的是級別，沒有定展開的定義要列哪些。範圍內的節點照 D241 列 `advisory` 的規則不變。現況〔實作：#295〕照這一點實作（#293 曾照 D472、D486、D241 列進 `advisory`，#295 改回）。
  - **建模擴充的新檢查**〔共識：D463、D464、D469、D470、D472〕（各檢查的級別見 [research/modeling-extension](../research/modeling-extension.md) §13.3）：
    - 未完成：沒有 Rule 給出的失敗結果（`whenUnavailable` 引用的和 `source: "environment"` 的除外）；被前面的結果完全蓋掉的失敗結果；好幾個 `success` 卻沒有決策表（只在事件不能發生時得到的成功不算，扣掉之後一個都不剩也是未完成〔共識：D578〕，還沒實作）；事件在可達的快照不可用又沒有 `whenUnavailable`；「已表達、模型不可驗」。宣告的主張超過證明上限照 D360 只標證據層級、不產生診斷；只有需要證明才算完成的檢查證不出時，才是檢查沒有完成〔推得：D360、D472〕。
        - 沒有輸入選得到的結果〔共識：D531〕：證明沒有任何合法輸入選得到一個結果時是 `operation.outcome_never_selected`，未完成（D 級，不擋 merge，也不擋交接），位置是 `/outcomes/<i>`，`target` 是結果。訊息只列合起來不可能的條件（一組最小的：拿掉其中一個就不能證明了）和怎麼改；單獨就沒有輸入通過的條件有好幾個時全部列出來，因為只改好一個不夠。決策表宣告不可能的組合（`infeasible`）和表的列分開算，和原因有關時也列出來。例子：條件寫「庫存 ≥ 5 而且 ≤ 3」，成功的結果把上限 9 的庫存設成 20；沒有一次下單會成功，所以結果的檢查找不到輸入，以前一筆診斷都沒有。
          - 合成一筆〔共識：D531〕：同一個操作裡原因相同的結果只報一筆，位置和 `target` 是 `outcomes` 順序最前面的那個，訊息列出全部的結果；原因不同的分開。一個條件寫錯，後面的結果常常全部選不到，分開報只是重複。
          - 前提和「結論衝突的比對」用同一份（合成、換結果、可達的狀態、決策表宣告不可能的組合都算）〔推得：D495 (1)、D517〕。求不出值、或合成沒有決定的輸入可能選到它時不報；`source: "environment"` 的結果不報。
          - 不重複〔共識：D531〕：同一個結果已經報了 `operation.outcome_not_given` 或 `operation.outcome_shadowed` 時不報。被蓋掉的檢查把每個 Predicate 當成獨立的欄，不看內容；要看內容才知道的由這一項報（例如先檢查「庫存 ≥ 5」，後面的「庫存 ≥ 3」就永遠給不出失敗）。同一個結果的 invariant 照樣報 `anchor.invariant_vacuous`：它在 Rule 上，交接只列得到那一筆。
          - 主張〔推得：D499〕：一個操作一個，一次算完每個結果，不管它有沒有 `effect` 或 invariant（分開算的話，前面的結果找到的原因不能拿來用，每個結果都要從頭證）；操作沒有條件、決策表和事件時不問。它雖然不會擋 merge，merge 照樣等它的結果（下面的「merge 不等」不分主張的種類）。超過主張數量的上限時最先不查這一種。整個前提查不完時（例如有一個條件是兩個名詞相乘），再看單獨一個條件、和拿掉一個條件之後的其他全部：條件少一點就已經沒有輸入，加回去也不會有。沒有查、或在工作量上限內證不出也找不到輸入，是 `operation.selection_check_incomplete`（檢查沒有完成），訊息教人加一列會走到這個結果的例子；條件本身有錯（引用、型別）時只留那個錯的診斷。
          - 例子列〔推得：D464、D523、D531〕：沒有查完的結果，有例子列在檢查時真的算出它，就不報：那一列本身證明選得到。超過主張數量的上限而沒有查的也一樣，訊息只列還沒有列走到的結果。算數的列要輸入合法、結果算得出來，而且算出的就是它；預期欄這樣寫、算出的是別的不算，預期欄寫別的、算出的是它照算。例子表不合法、Scenario 已軟刪除、求值預算用完沒有檢查到、表上沒有結果欄（也沒有 after 欄）而沒有算結果的，照舊報。只寫文字的條件排在前面、或只有它給這個結果時，列算不出結果，加了也照舊報：先把條件寫成 Predicate，訊息這時會多說這一句。
            - 列的輸入要和主張問的合法輸入是同一件事，不確定就不算〔推得：D355、D379、D517、D531〕：(1) 同一份 Lifecycle 的狀態欄要一起落在某個可達的快照，快照列不出來時不算。(2) 不在宣告不可能的組合裡：看這個操作自己的決策表，和條件讀到輸出的上游表；只看宣告寫到的欄，那些欄沒給齊就不知道，不算。其他表的宣告和這個主張無關，不影響列算不算數。(3) 有別的矛盾的列（路徑上的事件觸發不了、違反 invariant 等，預期欄和算出的不同除外）寫錯了，也不拿來當證據。例子：`refused` 只有燈在「壞掉」時才會給，而「壞掉」沒有路徑走得到；列寫了「壞掉」、算出 `refused`，不能證明選得到。
          - 證明了選不到、卻有列算出它，是工具的錯：兩個檢查一定有一個不對，`operation.outcome_never_selected` 照樣報，不拿列去蓋掉證明〔推得：D531〕。主張的結果不看例子列，改例子不會重算主張〔推得：D499〕。只看幾個資源的驗證寫到操作時，測它的 Scenario 和它們的檢查要讀的東西也讀進來，結果才和整份驗證相同〔推得：D464、D531〕。例外是例子列共用的求值預算用完時：兩邊檢查的例子表不同，用完的地方也不同，沒有檢查到的列不算數，所以整份驗證可能多報這一種〔推得：D276、D531〕。
    - 已知矛盾：同一個操作、同一個結果對同一個名詞的兩個 `effect` 算得出不同的值；`effect` 之後違反同一個結果的 invariant（條件都通過、before 滿足 invariant 時，照 D361 的性質證明）；例子列的結果或 after 不符（D464）；Flow 照 Lifecycle 重放走不通、Variant 的範例資料不符合 `represents`（D469，[14](14-ui-spec.md)）；i18n 的語系漏了宣告的變數、`select` 沒涵蓋 enum 值（D470，[15](15-i18n.md)）。
      - **結論衝突的比對**（建模擴充第 7 步）：
        - 2026-12-27 修訂，**還沒實作**〔共識：D561〕：`effect` 之後違反 invariant 的，狀態模型查得出走不到時才降成未完成（[17](17-state-model.md) §5.4）；在那之前一律照下面。
        - 前提〔共識：D495 (1)〕：兩個 `effect` 的比對和 `effect` 之後 invariant 的證明，前提都是 D463 (3) 合成選到這個結果的區域（單一 `success` 是條件都通過；失敗的結果是它是第一個被給出的失敗；好幾個 `success` 是決策表選到它；`source: "environment"` 的結果不受限；`whenUnavailable` 換成的結果併進換到它的區域），invariant 另外加上 before 滿足 invariant（讀到的值全部只屬於這一次呼叫時不加，D521）；合成求不出時是檢查沒有完成。
          - `source: "environment"` 的結果，前提加上這個操作的決策表沒有宣告為不可能的組合（`infeasible`）〔共識：D517〕，補充上面的「不受限」。它發不發生仍然由外部系統決定，不受表的其他列限制。例如表寫明「訪客」不可能「已付款」，檢查「付款閘道逾時」之後的 invariant 時，不拿「已付款的訪客」當反例。
            - 兩個 `effect` 的比對、invariant 的證明、讀到沒有給的值，和操作後的值合不合型別（D519）都用這個前提，和例子列落在宣告的組合是 `example.infeasible` 一致〔推得：D517、D379〕。這裡的一致只指這個操作的表：別的操作的表宣告的組合，例子列照 D380 會報 `example.infeasible`，這個檢查不算。
            - 只算適用這個操作的宣告；別的操作的表、操作欄寫明是別的操作的宣告不算〔推得：D517、D489 (2)〕。
            - 宣告只看它自己寫的欄：別的欄求不出值時，組合照樣不可能；它自己的欄求不出值時，不算落在裡面。這一點對這個操作的每個結果都一樣，不只 `source: "environment"` 的：落在宣告的組合裡時，別的欄求不出值不是反例，也不算檢查沒有完成〔推得：D517、D379〕。
            - 換結果時也排除〔推得：D517、D463 (3)、D495 (1)〕：別的結果照 `whenUnavailable` 換成這種結果時，換過來的那一條路一樣排除宣告的組合，也一樣受下一點「不知道宣告了什麼」影響；這種結果自己有事件、換成別的結果時，它的區域併進換到的結果，所以那個結果的前提也跟著排除。
            - 有宣告的表不合法或分析沒有完成時，宣告了哪些組合不知道，`source: "environment"` 的結果是檢查沒有完成（讀到沒有給的值只看合成確定的部分，和其他結果一樣不另外報）；沒有宣告的表不影響。其他結果照下面「給結果的表沒有答案的輸入」：別的 Rule 已經確定的結果不因為這張表變成求不出〔推得：D517、D495 (1)〕。
          - 區域轉成前提〔推得：D361、D463 (3)、D495 (1)〕：合成後的表的欄照來源換回運算式：Predicate 欄換成那個 Predicate（不成立時是它的否定），名詞、公式、決策表輸出的欄換成比較，別的 Lifecycle 的狀態欄換成 `{ state, in }`，只有文字的錨點投影掉（任何值都可能）；好幾個方塊是「任一個」。2026-12-22 修訂（#299 第四輪 review）：前提直接照每條 Rule 給的結果寫，規則和例子列的合成相同，見下面「給結果的表沒有答案的輸入」。~~好幾個 `success` 時沒有決策表決定的輸入（`operation.success_undecided`）不算選到其中任何一個。~~ 2026-12-22 修訂（#299 第二輪 review）：好幾個 `success` 時沒有決策表決定的輸入（`operation.success_undecided`，或決定它們的表有缺口）是合成求不出，照 D495 (1) 是檢查沒有完成：在那些輸入上可能選到的 `success`，和它們換結果會換到的結果，比對和 invariant 證明都是檢查沒有完成〔推得：D495 (1)、D463 (3)〕。原本的「不算選到」會把只靠沒有表決定的輸入選到的結果的前提變成空的，invariant 誤報 `anchor.invariant_vacuous`（「永遠選不到」不是事實，是合成沒有決定），和 `operation.success_undecided` 重複；「不證」也不選：不證時層級維持例子一致、不留下任何訊號，作者看不出這個結果的比對沒有做。
          - 一部分求不出〔推得：D464 (2)、D472、D495 (1)〕（2026-12-22 修訂，#299 第三輪 review）：合成常常只有一部分求不出，不能因此整個結果都不查。前提是「合成選到這個結果的區域」，合成已經決定的區域加上換結果算得出的快照就在裡面，那裡的反例算得出不同的值，是確定的已知矛盾（D464 (2)）；D495 (1) 的「合成求不出時是檢查沒有完成」只管求不出的那一部分。確定的部分找到反例時報已知矛盾；確定的部分沒有反例、又有求不出的部分時是檢查沒有完成，invariant 不升到證明，也不報 `anchor.invariant_vacuous`；沒有求不出的部分時照原本的規則。原本整個結果都不查，忘了寫 `whenUnavailable`、或決定 `success` 的表多一個缺口，就讓確定的矛盾變成不擋 merge 的檢查沒有完成，之後補好反而算新造成的而擋下 merge。兩個 `effect` 在確定的部分一致時，讀那個名詞的 invariant 也照樣在確定的部分查。~~操作的合成整個算不出（一張表不合法、超過預算）時，`source: "environment"` 的結果的區域仍然是確定的（不受限）；其他結果沒有確定的部分。~~ 2026-12-22 修訂（#299 第四輪 review）：一張表不合法、超過預算時，只有那張表在每一組輸入都沒有答案，見下面「給結果的表沒有答案的輸入」；`source: "environment"` 的結果仍然不受限（2026-12-25 補充：那張表有宣告不可能的組合時除外，D517，見上面）。
          - 事件和換結果〔推得：D463 (3)、D493 (2)、D494、D495 (1)〕：前提照實際選到這個結果的情況，不放寬。D463 (3) 的換結果（D493 (2)、D494）是「選到這個結果」的一部分，放寬會把實際選不到的輸入算進來，正是 D495 (1) 的例子要避免的誤報。決策表選到的結果 Y 觸發事件時，Y 的那一部分另外加上「Y 的事件照 D494 依序都可用」的狀態條件（操作之前的快照，寫成 `{ state, in }`，只取可達的快照；`creates` 的 Lifecycle 從初始狀態判斷，D493 (3)）。照 D493 (2) 換到這個結果時，併進來的是「Y 的區域，而且 Y 的事件不可用」，不是 Y 的整個區域（換成的結果再照同一條規則判斷，遞移）。~~不可用的事件沒有 `whenUnavailable`（D463 (3) 的未完成）、換結果遇到循環（D493 (2) 的求不出）的快照不選任何結果。~~ 2026-12-22 修訂（#299 第二輪 review）：換結果求不出的快照（不可用的事件沒有 `whenUnavailable`、指到不存在的結果、遇到循環）不能當成不選任何結果：D493 (2) 的循環是求不出，D495 (1) 合成求不出時是檢查沒有完成。~~那條換結果的路經過這個結果時（這個結果可能就是實際選到的那個），這個結果的比對和 invariant 證明是檢查沒有完成；路不經過它的快照不影響它〔推得：D495 (1)、D493 (2)、D463 (3)〕。~~ 2026-12-22 修訂（#299 第三輪 review）：求不出的快照只在這個結果可能真的是選到的那個時，算這個結果求不出的部分：它在循環上，或它是最後那個缺 `whenUnavailable`（或指到不存在的結果）的結果。路上已經確定換掉的結果不算：它的事件不可用，照 D493 (2) 確定不是它。其他快照照算，見上面「一部分求不出」〔推得：D495 (1)、D493 (2)、D463 (3)〕。換結果的規則和例子列共用同一份實作（§6「受測的操作和結果」）；不可用的事件有一個沒有 `whenUnavailable`（D463 (3) 的未完成），或 `whenUnavailable` 指到不存在的結果時，都是求不出。事件的 Lifecycle 讀不到、可達快照超過預算時，那個事件可不可用不知道，可能受它影響的結果有求不出的部分，不放寬；好幾份 Lifecycle 的快照組合太多（超過 256 種）時，換到這個結果的部分是求不出，這個結果自己的事件依序都可用的部分不必列組合，仍然是確定的。合成會選到（或沒有決定）的每個結果各自判斷，只看照 `whenUnavailable` 走得到這個結果的，和它走得到的結果觸發的 Lifecycle；不會被選到的結果、和這個結果無關的結果，它們的 Lifecycle 讀不到、組合太多，不影響這個結果〔推得：D495 (1)〕。
          - 決策表的輸出〔推得：D464 (2)、D468〕：前提、`effect` 和 Predicate 讀到的決策表輸出照表算：輸出的值要落在表決定這個值的區域裡（表的精確分析，表又讀另一張表的輸出時遞移），~~表沒有答案的輸入不算~~（2026-12-22 修訂，見下面「表沒有單一答案的輸入」）。D464 (2) 的已知矛盾要「算得出」不同的值，D468 的下游用算出來的值，所以找到的反例都要是真的。~~表不合法、分析沒有完成或有操作欄（只在受測的操作裡有值）時寫不出：輸出當成自由的值，證明成立照樣成立，找到的反例可能不是真的，改報檢查沒有完成。已知限制：這時不另外做具體求值的抽樣。~~（2026-12-22 修訂，見下面「表沒有單一答案的輸入」。）2026-12-22 補充（#299 第二輪 review）：這個條件只對操作前的輸出成立。證明裡輸出是一個變數，`effect` 之後不重算（`followUp` 只改 `changes` 的名詞），所以 invariant 的 Predicate 在操作後讀到的輸出還是操作前的值。輸出所在的表（遞移：表讀的定義、表讀另一張表的輸出）讀到這個結果 `changes` 的名詞，或這個結果觸發、建立的 Lifecycle 時，操作後的輸出算不出來，不證（見「不證的情況」）；可以給操作後的輸出另一個照操作後的值算的變數，但要把表的區域代入 `followUp` 的運算式，這一步不做。兩個 `effect` 的比對只讀操作前的值（兩個運算式直接比、不經 `followUp`），前提的條件對它成立，沒有這個問題〔推得：D464 (2)、D468〕。2026-12-22 補充（#299 第三輪 review）：由決策表輸出算出的名詞（`definedBy: { output }`）編譯時照舊是名詞（§2），但它的值就是那個輸出（D468「下游用算出來的值」），不能當成自由的值：前提加上「名詞等於輸出」和輸出的條件（遞移），操作後照輸出的規則判斷要不要證。名詞的定義算不出來（目標不存在、型別不同、在循環上，validate 另外報）時，~~操作前當成自由的值、找到的反例改報檢查沒有完成~~ 操作前求不出（2026-12-22 修訂，同下面「表沒有單一答案的輸入」），invariant 讀到它時不證；`effect` 寫了由定義算出的名詞（validate 另外報）時，操作後的值照定義、不照 `effect`〔推得：D464 (2)、D468〕。
          - 表沒有單一答案的輸入〔推得：D464 (2)、D468、D472、D495 (1)〕（2026-12-22，#299 第四輪 review）〔實作：#299〕：下游用算出來的值（D468），表沒有答案時沒有值可以用，讀它的前提、`effect`、Predicate 在那裡求不出，和合成求不出一樣是檢查沒有完成（D495 (1)），不能當成不會發生。把它當成不會發生時，只在缺口上不成立的 invariant 會被證成成立，只在缺口上成立的會誤報 `anchor.invariant_vacuous`，和例子列的 `example.not_evaluable` 互相矛盾。
            - 求不出的輸入：表的缺口（有 Lifecycle 欄時只算可達的組合，§8），和規則互相矛盾的重疊（表的矛盾另外報；任選一個值當反例不是算得出的值。和例子列一樣，矛盾的是別的輸出時整張表也沒有答案）。上游的表求不出時，下游的表和由輸出算出的名詞也求不出（遞移）。表不合法、已刪除、在循環上、有操作欄（只在受測的操作裡有值），或分析沒有完成而且不能確定沒有缺口和矛盾時，全部的輸入都求不出。分析超過預算、但確定沒有缺口也沒有矛盾時，每個輸入都有值，只是寫不出是哪個：輸出當成自由的值，證明成立照樣成立，找到的反例可能不是真的，改報檢查沒有完成。宣告成 `infeasible` 的組合不會發生，不算求不出。每條規則都要給每個輸出值（§8，寫入時檢查），所以沒有「規則沒填輸出」這一種。
            - 結果照「一部分求不出」：先查求得出的輸入，那裡的反例照報已知矛盾；沒有反例、而前提成立的情況可能碰到求不出的輸入時是檢查沒有完成，invariant 不升到證明，也不報 `anchor.invariant_vacuous`。證明得出前提已經排除那些輸入時，照求得出的部分的結果。
            - 一個 Predicate 或一個 `effect` 讀到的輸出有一個求不出，整個就求不出，不看 `if`、`any` 用不用得到它；一張表的欄讀到的值有一個求不出，整張表就沒有答案（和例子列的求值相同，§6）。性質和前提都沒有讀到的輸出不影響。
          - 給結果的表沒有答案的輸入〔推得：D388、D463 (3)、D464 (2)、D495 (1)〕（2026-12-22，#299 第四輪 review）〔實作：#299〕：單一 `success` 的前提是「條件都通過」（D495 (1)）。condition、permission 的表在缺口上沒有答案，不能算通過，合成在那裡求不出。原本算通過，會在作者還沒寫完的地方報出確定的已知矛盾、擋 merge，例子列在同樣的輸入卻是 `example.not_evaluable`；D388 對 guard 是同一個道理：表還有缺口時那些輸入兩邊都不算，補完之後結果會變。
            - 沒有答案的輸入：表的缺口（只算可達的狀態組合）、規則互相矛盾的地方、欄讀到的值求不出的地方；表不合法或分析沒有完成時是全部的輸入。有操作欄的表只看這個操作的那一部分。宣告成 `infeasible` 的組合不會發生（只看宣告自己寫的欄，見上面）。
            - 哪些輸入仍然確定，照例子列的合成（§6「受測的操作和結果」）：沒有答案的表可能給的，是它適用這個操作的規則輸出的那些結果。它可能給的失敗結果排在已經確定的失敗結果前面時求不出；排在後面，或就是同一個失敗結果（別的 Rule 已經確定給了）時不影響。只輸出 `success` 的表不影響選不選得到失敗，單一 `success` 時等於通過。好幾個 `success` 時，沒有表決定、好幾張表決定不同的，或可能給 `success` 的表沒有答案時求不出〔推得：D463 (3)、D489 (2)〕。連到 Predicate 的錨點，Predicate 求不出時同樣處理：讀到沒有的值、除以 0、公式的值超出宣告的範圍都是求不出，表的公式欄、Predicate 欄也是，不看它在合成裡排第幾個〔推得：D495 (1)、D498 (1)〕（公式的文字有 100 字以上的 `maxLength` 時沒有寫法，照舊不算進來）；錨點的 `outcome` 不是這個操作的結果（`anchor.outcome_missing`）而且 Predicate 不成立時，給什麼不知道。
            - 在那些輸入上可能選到的每個結果（包括排在後面的失敗結果和 `success`），和它們照 `whenUnavailable` 換到的結果，都有求不出的部分，處理照上面「一部分求不出」。`source: "environment"` 的結果不受影響（只排除宣告不可能的組合，D517）。
            - 只管這項比對：推出的 guard（D463 (4)）照舊用放寬的區域，合成的診斷（`operation.*`）和例子列不變。
            - 已知限制：決定結果的表自己宣告的 `infeasible` 組合，對這個操作的每個結果都排除；它讀到的上游表宣告的，只有前提或性質讀到那個輸出時才排除（「性質和前提都沒有讀到的輸出不影響」）。前提和性質都沒讀到時，那些輸入照樣算，可能在上游宣告不可能的輸入上報出已知矛盾或證明成立；例子列的合成在那裡也算得出結果。
            - 已知限制：求不出的輸入會不會發生由證明層判斷，證不出時保守地算檢查沒有完成。~~好幾個 `success` 時，決定它們的表有缺口、但別的條件已經排除那些輸入時，仍然是檢查沒有完成。~~ 前提直接寫每個 Predicate，不把它們當成各自獨立的欄（D362 的簡化只用在合成的診斷和 guard），所以別的條件排除的輸入看得出來。
          - 好幾個 `success` 時，哪些輸入不知道是哪一個〔推得：D463 (3)、D495 (1)〕（2026-12-26，#347 第 34 項）：分析完的表，每個輸入落在一個結果的列、缺口或矛盾裡，所以只有一張表給 `success` 時，沒有給失敗就是它給的那一個，沒有剩下的輸入；缺口和矛盾照上面各自列成求不出。好幾張表時，剩下的是兩張給的不同的輸入。沒有表時是全部的輸入；另外有錨點給 `success`、或有來源給的結果不屬於這個操作時（validate 都另外報錯）也是。已知限制：兩張表都給 `success`，而欄或別的條件讀清單、把兩個名詞相乘時，兩張一致也可能查不完，改成一張表決定就查得下去。原本把「不知道是哪一個」和別的條件、invariant 一起交給證明，它們讀清單或把兩個名詞相乘時證不完，表寫得完整也變成檢查沒有完成。
          - 可達的狀態〔推得：D263、D355 (1)〕：證明讀到的 Lifecycle 狀態只取可達的狀態（不可達的狀態不是任何一列會經過的快照）。~~已知限制：可達快照列不出來（超過預算、模型不合法）時照宣告的全部狀態；同一個 member 只在部分快照有狀態時不限制。~~ 2026-12-22 修訂（#299 第三輪 review）：反例要是真的（D464 (2)），所以讀到同一份 Lifecycle 好幾個 member 的狀態時，它們要在同一個可達的快照裡：反例落在走不到的組合時，把可達的組合加進前提再查一次；組合超過 256 種時是檢查沒有完成。Lifecycle 的可達快照超過 256 個時，選到結果的快照只用分得開它們和其他快照的 member 寫（事件讀到的那幾個），免得條件超過定義的大小上限；還是超過 256 種時是檢查沒有完成（2026-12-22，#299 第四輪 review）。前提只在走不到的 member 組合上成立時，前提永遠不成立（`anchor.invariant_vacuous`），不算證明成立。可達快照列不出來（超過預算、模型不合法）時照宣告的全部狀態證明，證明成立照樣成立，找到的反例改報檢查沒有完成〔推得：D355 (1)、D464 (2)〕。
        - 比對〔共識：D464 (2)、D495 (2)〕〔推得：D361〕：同一個操作、同一個結果，好幾條 Rule 的 `effect` 改同一個名詞時，每一對都比：list 只比兩個都改的欄位，兩對各自相等推不出第三對相等，所以不能只和第一個比。兩個運算式在操作前的值上直接比，不經 `followUp`（經過 `followUp` 時，算出的值超出名詞範圍的樣本會被捨棄，只在那些輸入上的不一致會漏掉）；純量名詞是兩個值相等（集合是互為子集合）。運算式有 `if` 時逐支比，結果和直接比相同，只是證明比較做得完（#299 第五輪 review）。enum 和 enum 集合的兩邊先當成名詞（或 list 的欄位）的完整值域再比〔推得：D375、D464 (2)〕（2026-12-22，#299 第四輪 review）：D375 把值沒有交集的比較當成寫錯的比較，但兩個 `effect` 設成 `gold` 和 `basic` 正是算得出不同的值，是已知矛盾，不是型別錯誤。`map` 把 list 的 enum、集合欄位設成的值和 invariant 的 Predicate 裡的字面值沒有交集時，同樣是性質要回答的問題（#299 第五輪 review；證明層改寫 `followUp` 時不套用 D375，作者寫的比較照舊檢查）。證明或抽樣的內部錯誤是檢查沒有完成，不影響其他檢查。list 名詞以欄位為單位，只比兩個都用 `map` 改的欄位：每一筆兩個 `map` 算出的欄位值相同；沒有共同的欄位不比，有一邊不是 `map` 時寫不出逐筆的比較，是檢查沒有完成。
        - invariant〔共識：D464 (2)、D495 (1)〕〔推得：D361、D495 (2)〕：前提加上操作前 Predicate 成立，`followUp` 是這個結果的全部 `effect`（只取 `changes` 列的、而且 Predicate 讀得到的名詞，包括經過公式、Predicate、`definedBy` 讀到的：別的名詞的 `effect` 不影響 Predicate，它讀的表有缺口、算出的值超出範圍都不算進來；好幾個 `effect` 改同一個 list 時照欄位合併），`holds` 是 Predicate 讀操作後的值；沒有 `effect` 時操作後的值就是操作前的值。
          - 操作後求不出值的輸入〔共識：D539〕〔推得：D495 (1)、D360〕（2026-12-27）：D361 的證明只說「求得出值時成立」，而公式宣告的範圍可以直接用，所以操作後每一組都除以 0 時原本也標成證明。沒有反例之後另外問：操作後 `effect` 和 Predicate 是不是都求得出值（讀到沒有的值、除以 0、公式的值超出宣告的範圍、並列、沿參數的 ref 讀到已經移除的筆都是求不出）。找到求不出的輸入時是檢查沒有完成，訊息寫出那組輸入和是哪一條公式；證不出、抽樣也沒有找到時只標抽樣通過。操作前 Predicate 就求不出值的輸入不在前提裡，照舊由公式自己報；前提有「操作前成立」、操作又沒有改到它讀的值時，前提已經說它求得出值，不另外問；只讀這一次呼叫的參數的沒有那個前提（D521），照樣問。證明層看不出前提有沒有輸入、但合法的輸入不多（最多 2,000 種，沒有清單）時每一種都看，全部不符合就是前提永遠不成立（`anchor.invariant_vacuous`），不是檢查沒有完成。判斷矛盾是不是 merge 新造成的時，這種檢查沒有完成算查完了。例子：每組人數是「6 ÷ 組數」、宣告 0 到 6，操作把組數改成 0，「每組人數不超過 6」是檢查沒有完成。
            - 好幾個 `effect` 改同一個名詞〔推得：D464 (2)、D495 (1)、D539〕：每一個都要求得出值。它們一不一致只比兩個都求得出的輸入，所以有一個求不出時，那組輸入沒有答案：不算證明，也不算反例，是檢查沒有完成。每一個都求得出的輸入上違反 invariant 時照舊是已知矛盾。例子：一個把 `a` 改成 `b`，另一個改成「`b` 和 0 × (6 ÷ `b`) 取大的」，`b` 是 0 時第二個求不出，「`a` 至少 1」和「`a` 不超過 2」在那裡都沒有答案。
          - `edit` 和整份換掉〔推得：D464 (2)、D518〕：操作後的值不在宣告的範圍內、或 ref 指不到的輸入不算數，所以證明之後另外找一組檢查得到的輸入，找不到時是檢查沒有完成，不說證明了。這個結果也改了 ref 相連的另一個清單、Predicate 又沒有讀它操作後的值時，只抽樣通過的也是檢查沒有完成；這種清單有 `effect` 時，找檢查得到的輸入也連它的 `effect` 一起看，找不到就不說證明了。
            - 只屬於這一次呼叫的參數（列在 `params`、沒有列在這個操作任何結果的 `changes`）不留到操作後：它的 ref 操作前要指得到，操作後指到已經移除的筆不算錯，例子列也一樣。這個結果對清單都只用 `map` 時照舊檢查〔共識：D518 (3)〕。Predicate 操作後沿著參數的 ref 讀到已經移除的筆是求不出值，不說證明了〔推得：D518 (3)〕。
          - `returns`〔推得：D515、D464 (2)〕：`followUp` 也取這個結果的 `returns` 列的名詞。Predicate 讀到（沿定義讀到也算）這個操作回傳的名詞時，不論有沒有 `definedBy`，前提不加「操作前 Predicate 成立」（回傳的資料只屬於這一次呼叫）。這樣找到的反例，加上那個前提就沒有時是檢查沒有完成；加上還有時是已知矛盾（只由 `effect` 算出的名詞操作前沒有值，前提裡任取一個值，所以前提限制不到算出它的存著的資料）。算出 Predicate 的值用到的（Predicate 和相關的 `effect`）全部是這個操作的 `params`、回傳的名詞和由它們算出的、也沒有讀 Lifecycle 的狀態時，反例直接是已知矛盾，不管選到這個結果的條件讀什麼〔共識：D525〕。同時列在這個操作任何一個結果的 `changes` 裡的參數算存下來的資料，不算這裡的 `params`。~~判斷不了讀什麼時（例如只有文字的條件，或用 `ref` 指到存下來的 list）照檢查沒有完成。~~ 只有文字的條件不影響〔共識：D525〕；參數用 `ref` 指到存下來的 list 時照下面 D521 的寫法，只看參數自己的值，沿著 `ref` 讀到 list 才算用到存著的資料〔推得：D521、D525〕。
          - 只讀這次呼叫的參數〔共識：D521〕：Predicate 讀到的值全部只屬於這一次呼叫時，前提不加「操作前 Predicate 成立」，要對每一次呼叫成立。例如「數量」是 1 到 10 的參數，主張「數量的兩倍不超過 5」，數量 3 是反例，是已知矛盾。讀到存著的資料的照舊加。
            - 只屬於這一次呼叫的參數和 D518 (3) 同一個意思：列在這個操作的 `params`、沒有列在它任何結果的 `changes`〔推得：D518 (3)、D521〕。列在 `changes` 的（別的結果列的也算）是存著的資料，照舊加。別的操作改不改它不影響：這個操作發生時，它的值由呼叫端給。
            - 沿定義讀到的都算讀到，看最後讀到的名詞〔推得：D468、D515、D521〕：公式、Predicate、`definedBy`、決策表的輸出（表的欄讀的）。一部分是參數、一部分是存著的資料時照舊加。只當型別的不算讀到。
            - 讀到 Lifecycle 的狀態（包括決策表的欄讀的）時照舊加：狀態是存著的〔推得：D463 (2)、D521〕。看不出讀什麼的也照舊加。
            - 什麼都沒讀到的（例如「1 等於 2」）不加：沒有存著的資料可以假設，結果選得到時，不成立就是已知矛盾〔推得：D521〕。
            - 參數用 `ref` 指到存著的清單、Predicate 只讀參數自己的值時不加；沿著 `ref` 讀到那一筆的欄位，或讀那份清單時，是讀到存著的資料，照舊加〔推得：D467 (3)、D521〕。
            - 找到的反例直接是已知矛盾，不管選到這個結果的條件、permission 讀什麼（讀存著的資料、Lifecycle 的狀態，或只有文字）〔推得：D464 (2)、D495 (1)、D521〕：不加的前提只限制這次呼叫的值，沒有限制存著的資料，所以反例和其他 invariant 的一樣。同一個主張改成讀由參數算出、交給呼叫端的名詞時，結果相同〔共識：D525〕。
            - 沒有輸入選得到這個結果時，照舊是 `anchor.invariant_vacuous`；型別或條件就保證成立時，照舊是證明〔推得：D360、D521〕。原本因為「選到這個結果時參數一定不滿足 invariant」而報 `anchor.invariant_vacuous` 的，現在是已知矛盾。
        - `effect` 求不求得出值〔共識：D540〕〔推得：D360、D495 (1)〕（2026-12-27）：選得到這個結果的輸入裡，有一組讓 `effect` 自己寫的除法除以 0 時報 `effect.evaluation_failure`（未完成），位置和 `effect.value_absent` 相同，附那組輸入。只在自己寫了除數不是固定數字的除法時問；引用的公式和 Predicate 自己報，讀到沒有的值和並列照 D498；這些當成有某個合法的值再看自己寫的除法，所以同一組輸入上兩邊都會報，結果不受寫的順序影響。證不出、抽樣也沒有找到時不報；選得到這個結果的條件算不出來、不知道選不選得到的輸入會除以 0（附那組輸入），或沒有查完時，是 `effect.value_check_incomplete`。
        - 操作後的值合不合型別〔共識：D519〕〔推得：D361、D455 (3)、D464、D495、D515、D518〕：選到這個結果時，`changes`、`returns` 列的名詞，全部 `effect` 合起來（合法見 §6）的值要是名詞收的值，名詞的 ref 也要指得到。不靠例子列，在模型上找反例；合不合法和例子列的求值用同一套規則。
          - 值放不進型別：超出範圍、太長、樣式不合、`onlyIf` 的條件不成立卻有值、識別值重複、超過 `maxItems`。純量名詞、`record`、`map`、`edit`、整份換掉都算。
          - ref 指不到：這個結果寫的 ref 指到沒有的筆；或這個結果移除、整份換掉一份清單、改了它的識別欄位，還有別的名詞的 ref 指到原本的筆。後一種的名詞不一定列在 `changes`，也問。兩份 ref 相連的清單一起改時，看兩份操作後的值。
          - 不檢查 ref 的：只屬於這一次呼叫的參數（D518 (3)，上面）；只列在別的操作的 `params` 或 `returns`、沒有任何操作的 `changes` 列它的名詞，這個操作發生時沒有它的值，但這個操作自己讀得到它時（condition、permission、決定結果的決策表、`effect`、錨在這個操作上的 invariant，沿定義讀到也算；只當型別不算）有它的值，照樣檢查〔推得：D515、D518 (3)、D519〕；只被別的名詞、公式或決策表的輸出拿來當型別的名詞（下一點）；由定義算出的名詞；結果列了、卻沒有 `effect` 的名詞（「已表達、模型不可驗」）。一個名詞指到兩份清單、其中一份是最後這種時，是檢查沒有完成。
          - 只當型別用的名詞〔推得：D520〕：有別的名詞、公式或決策表的輸出沿用它的型別，而且沒有任何地方用到它的值。用到值的地方是：操作的 `params`、`changes`、`returns`、`choices`；Rule 的公式、Predicate、性質、`effect`、錨點的 `assume` 和決策表的輸入欄；例子表的欄；以它為型別的範例資料；別的名詞指到它的 ref（指到的是它的一筆資料；名詞、公式和決策表的輸出沿用它的型別時，它指到自己的 ref 在那裡還是指到它，也算）。形狀錨點和說明文字裡的引用不算。實際上已刪除的資源都不看。沒有人沿用它的型別、也沒有地方用到它的值的名詞，不是只當型別用，照樣檢查。
          - 不重複報：兩個 `effect` 不一致的輸入由 `effect.conflict` 報，求不出值的由 `effect.value_absent`、`effect.evaluation_failure` 等報，`effect` 改寫錯的由 A、B 級的診斷報；公式超出自己宣告的型別由 `formula.result_out_of_range` 報。不一致的比對沒有完成時，這個名詞也不另外報。
          - 前提有一部分求不出是不是這個結果時，連那一部分一起證得出來就沒有問題，證不出來是檢查沒有完成。只抽樣通過的不報（D360）。沒有任何輸入檢查得到、又沒有別的診斷說明時，是檢查沒有完成；選到這個結果的每一組輸入，`effect` 求不出值都證得出只是因為讀的公式超出自己宣告的範圍，而且那些公式已經報了（有些輸入是別的原因時照報），或問 ref 時相關的名詞已經報了值放不進型別，都算已經說明。
          - 主張的數量：每個結果的每個相關名詞一個（值和 ref 一起問）。超過主張數量的上限時，先不查有沒有輸入選得到結果（D531），再來是這一種，其他主張的順序不變〔推得：D499〕。
        - 不證的情況〔推得：D355 (3)、D455 (3)、D464 (1)、D493 (1)〕：invariant 讀到這個結果 `changes` 列了、沒有 `effect` 的名詞（「已表達、模型不可驗」）；讀到這個結果觸發或建立的 Lifecycle 的狀態（操作後的狀態照 D493 (1) 跟著事件走，不是名詞值的函數，性質寫不出來）；讀到兩個 `effect` 已知不一致的名詞（矛盾另外報，錨點照 §6 不算依據）；2026-12-22 補充（#299 第二輪 review）：讀到的決策表輸出（遞移，包括由輸出算出的名詞）讀這個結果 `changes` 的名詞或它觸發、建立的 Lifecycle（操作後的輸出算不出來，見「決策表的輸出」，D468）。只當公式型別（`{ noun }`）的名詞不算讀到它的值。~~這些情況不另外報，層級維持例子一致。~~（2026-12-26 由 D530 修訂，見下）層級維持例子一致。
          - `returns`〔推得：D515、D455 (3)〕，都只看沒有 `definedBy` 的名詞：讀到這個結果的 `returns` 列了、沒有 `effect` 的；讀到這個操作別的結果才回傳的；讀到的決策表輸出讀這個操作回傳的。
          - `choices`〔推得：D524、D455 (3)〕：讀到這個操作別的結果才挑的名詞（同時是 B 級，§2）。
          - 沒有證、也沒有抽樣時要報〔共識：D530〕：`anchor.invariant_not_checked`，未完成（D 級，不擋 merge，也不擋交接），位置是錨點 `/anchors/<i>`，`target` 是 Predicate。訊息寫哪個結果、為什麼、怎麼改。例子：invariant 讀「可以賣」，它是讀「庫存」的決策表的輸出；下單把庫存從 1 改成 0，操作後不能賣，以前沒有人說這件事沒有查。
            - 不報的只有原因已經由別的診斷報了的：結果的內容形狀不對（A 級），讀到兩個 `effect` 已知不一致的名詞（`effect.conflict`），讀到系統只在別的結果才挑的名詞（`anchor.operation_reads_chosen_noun`，B 級）〔推得：D524、D530〕。
            - 錨在操作上的 invariant 一定要寫結果（D489），所以一個錨點最多一筆；讀的名詞這個結果沒有回傳時也要報。
            - 列在 `changes` 的名詞沒有 `effect`，另外報在操作上（§2 的 `operation.change_not_computed`）；讀它的 invariant 照樣報，因為 invariant 沒有查是另一件事。
            - 判斷矛盾是不是 merge 新造成的不變〔推得：D505、D530〕：目標分支上沒有查、merge 之後找到的反例重放不出來，照樣算新造成的，擋 merge。
        - 系統自己挑的值〔共識：D524〕：證明把它當成任意一個符合限制的值，兩個 `effect` 的比對、操作後的值、讀到沒有給的值和 invariant 對每一種挑法都要成立。
          - 只有讀到挑的名詞的主張才加限制，而且只加讀到的名詞的〔推得：D524 (5)〕。沒有讀到的主張不受 `choice` 影響，所以寫在 `choice` 裡的別的條件不會替它少查輸入。讀到挑的名詞的 invariant 和讀到回傳的名詞一樣，不假設操作前就成立（D515、D521）；挑的名詞算只屬於這一次呼叫的值，所以算出 Predicate 的值沒有用到存著的資料時，反例直接是已知矛盾，不管 `choice` 和選到這個結果的條件讀什麼〔推得：D524 (6)、D525〕。
          - 挑不到：確定選到這個結果的每一組輸入，都要有一個符合限制的值；一起被限制的名詞一起看。每個有 `choices` 的結果一個主張，算進主張數量的上限〔推得：D499、D524〕。
            - 有一組輸入證明了沒有值符合，是已知矛盾（`operation.choice_impossible`，位置是 `/outcomes/<i>/choices`，附 `sampling`，`claim` 是 `choice`），照 D505 擋 merge，可以重放〔共識：D524 (4)〕。識別值的型別有範圍、已經用滿時，`fresh` 也是挑不到〔推得：D524 (2)(4)〕。
            - 一組挑得到的都沒有找到，或某一組既找不到值也證不出沒有，是檢查沒有完成（`operation.choice_check_incomplete`）〔共識：D524 (4)〕。
            - 限制寫「挑的值等於某個值」時，那個值要寫得成挑的名詞的型別才算挑得到：範圍、小數位數、文字的長度和樣式都要符合。例如挑的是整數、限制是「等於數量的一半」，數量是 1 時挑不到。看不出寫不寫得成時不當成挑得到〔推得：D523 (2)、D524 (4)〕。
            - 證不出每一組都挑得到、也沒有找到挑不到的，要檢查到至少 10 組不同的、選到這個結果的輸入，每一組都挑得到，才是抽樣通過，不報；不到 10 組時是檢查沒有完成，判斷是不是 merge 新造成的時算查完了（診斷的 `sampling.settled` 是 true），和其他主張相同〔推得：D360、D524、D526、D529〕。能選到這個結果的輸入本來就只有那幾組、全部檢查過時，算抽樣通過〔推得：D526〕。為了找該挑什麼而試的那幾組不算樣本；試了好幾組、每一組都要挑別的值而看不出規律時，也是檢查沒有完成〔推得：D523 (2)〕。
            - 讀到的清單沒有寫上限、或上限超過 8 筆時，只用八分之一的證明預算〔推得：D499〕：這種主張多半證不完，用完整的預算一個要 1–3 秒，查到的筆數只多 1–3 筆。證不完時照上一項抽樣。求不出是不是這個結果的輸入不查：那些主張本來就報檢查沒有完成〔推得：D524〕。
          - 和「沒有輸入選得到的結果」（D531）分開〔推得：D524、D531〕：選不選得到只看條件，不看 `choice` 和 `fresh`。真的沒有輸入選得到時只報 `operation.outcome_never_selected`，不報挑不到，挑不挑得到沒有查完也不報；有輸入選得到、但沒有值可挑時只報挑不到，就算每一組輸入都挑不到也一樣。
          - 限制對某些輸入一個值都不收時，加上限制的前提會默默不查那些輸入。例如 `choice` 寫「選到的人有空，而且金額大於 5」，金額是 0 時挑不到，「做完之後金額大於 5」卻看起來已證明。所以讀到挑的名詞的證明另外看挑不到的結果〔推得：D523 (2)、D524 (5)〕：
            - 證明了每一組都挑得到，照用；挑的值什麼都可以時也成立的，和限制無關，也照用。
            - 只抽樣通過時，證明降成抽樣通過。有挑不到的輸入，或沒有查完時，這個主張是檢查沒有完成，訊息寫明前提還沒確認，不顯示已證明；沒有查完只是因為檢查到的輸入太少時，和「挑不挑得到」自己一樣算查完了〔推得：D529〕。
            - 成立的 invariant 讀到挑的名詞時（經過 `effect` 讀到也算），覆蓋的主張寫明是對每一個符合限制的值都成立，並列出靠哪幾條 `choice` 和哪些 `fresh`；和限制無關的，寫明挑什麼值都成立；降成抽樣通過的，寫明抽樣的是「挑不挑得到」。假設另外寫一條：挑的值符合列出的限制〔推得：D361、D523 (2)、D524〕。
          - 目前的限制〔推得：D472、D524〕：挑的是 `record`、清單或集合，限制經過決策表的輸出、清單公式或 `record` 的欄位讀到挑的名詞，挑的值等於兩個名詞相乘、又不一定寫得成它的型別，或 `choice` 本身可能求不出值時，多半只能到檢查沒有完成。限制直接讀決策表的輸出時也是；改讀 `definedBy` 指到那個輸出的名詞就查得出來，訊息寫明這個改法。清單沒有寫 `maxItems` 時，選「某一筆」的多半只到抽樣通過；沒有上限的清單配上至少 2^63 種值的識別值，當成用不完。
        - 結果〔推得：D347、D360、D361、D368、D472、D483 (3)、D491 (1)〕：證明成立不報（invariant 的層級升到證明，§6）；證明層或抽樣找到的反例是已知矛盾，新造成的擋 merge（抽樣的原本只擋 G2，2026-12-23 由 D505 修訂）；抽樣沒有反例時不報（層級是抽樣通過）；沒有完成是檢查沒有完成；invariant 的前提證明了永遠不成立是未完成，比照 `property.vacuous`。兩個 `effect` 的前提永遠不成立時不報：這個結果永遠不會被選到，沒有輸入讓兩個 `effect` 都算；選不到的結果由 `operation.outcome_never_selected` 報〔共識：D531〕（~~由合成的檢查報~~：合成的檢查只看失敗的結果，也不看條件的內容）。
        - 上限〔推得：D483 (3)、D499〕：和公式的證明、抽樣一起算進主張數量的上限（§6「證明和抽樣在哪裡算」，2026-12-22 起取代一次 validate 的抽樣預算）；超過的比對是檢查沒有完成。目標分支在同一個節點、同一個位置、同一個目標超過上限而沒做時，靠重放分出新舊；重放不出來的只擋 G2（§6，D505）；同一個結果另一個名詞的比對沒做，不影響這個名詞已經比過的矛盾。
        - 和 base 比對時用結果 ID、錨點的身分代替位置〔推得：D459、D463 (1)、D483 (2)〕：`effect.conflict` 的位置是結果的順序，`anchor.effect_breaks_invariant` 的是錨點的順序；比照 D483 (2) 的列 ID，比對新造成的已知矛盾和 `preExisting` 時結果換成結果 ID，錨點換成錨點內容的 digest（錨點沒有元素 ID，和豁免的 `finding` 同一種寫法，§7.4「豁免已知矛盾」），在前面插一個結果或錨點不會讓既有的矛盾變成新的。錨點的換法對錨點位置上的全部已知矛盾都適用（例如錨點的 `assume` 下的反例）。診斷本身的位置不變。後果（2026-12-22 補充，#299 第二輪 review）：只改錨點的內容（例如 `assume`、`outcome`）而矛盾還在時，比對的位置變了，那筆矛盾算這個 merge 新造成的，會擋 merge（可以豁免）；這和豁免一致：豁免的 `finding` 也用錨點內容的 digest 寫（§7.4「豁免已知矛盾」），錨點內容改了，原本的豁免就對不到這筆矛盾。調換錨點的順序、在前面插錨點不再算新的。
        - 現況〔實作：#299〕：兩個 `effect` 不一致是 `effect.conflict`，在操作上，位置是那個結果 `/outcomes/<i>`，`target` 是名詞；`effect` 之後違反 invariant 是 `anchor.effect_breaks_invariant`，在 invariant 的 Rule 上，位置是錨點 `/anchors/<i>`，`target` 是 Predicate；兩種都附 `sampling`（`claim` 是 `effect` 或 `invariant`，反例、`found`）。沒有完成是 `effect.conflict_check_incomplete`、`anchor.invariant_proof_incomplete`（預算用完時 `sampling.budgetExhausted`；算完了的帶 `sampling.settled`：`anchor.invariant_proof_incomplete` 只是分不出反例走不走得到，D527；檢查到的輸入太少，D529，其他主張的檢查沒有完成也一樣；或有輸入求不出值，D539，性質也一樣；或性質讀的決策表有輸入沒有單一答案，D542），invariant 的前提永遠不成立是 `anchor.invariant_vacuous`，沒有證也沒有抽樣是 `anchor.invariant_not_checked`（D530）。操作後的值放不進型別是 `effect.result_out_of_range`，ref 指不到是 `effect.ref_target_missing`，沒有查完是 `effect.result_check_incomplete`，位置都是 `/outcomes/<i>`；`target` 是那個名詞，ref 指不到時是持有 ref 的那一個〔實作：D519〕。結果依索引快取，覆蓋和 validate 用同一份。已知矛盾牽涉的節點（D410）：操作上的（`effect.conflict`、`effect.result_out_of_range`、`effect.ref_target_missing`）是操作、錨在它上面的 Rule 和它們讀的定義、名詞，加上結果觸發、建立的 Lifecycle，和有 ref 指到它改的清單的名詞；`anchor.effect_breaks_invariant` 是那條 Rule 的範圍再加上同樣的這些，只限那個錨點的位置（同一條 Rule 其他位置的矛盾照原本的範圍）。只看幾個資源的驗證寫到 Rule 時，一起讀錨在同一個操作上的 Rule 和結果觸發、建立的 Lifecycle；寫到操作時，一起讀有 ref 指到它改的清單的名詞，和引用那些名詞的操作（D519）。
    - 資訊：兩條 Rule 給出同一個操作不同的失敗結果；guard 讀的值會被操作改。
    - 現況〔實作：#296〕：例子列的結果或 after 不符是 `example.mismatch`，`effect` 超出範圍是 `example.effect_out_of_range`（已知矛盾；沒有例子列碰到時由上面「操作後的值合不合型別」找，D519）；「已表達、模型不可驗」是 `example.model_unverifiable`（未完成），沒有 `effect` 的 `changes` 名詞~~和外部決定的結果都~~是（外部決定的結果 2026-12-29 起照填的算，不報這個〔共識：D578〕）。其他新檢查在之後的步驟。 2026-12-21 第 7 步〔實作：#299〕：兩個 `effect` 不一致、`effect` 之後違反 invariant 見上面「結論衝突的比對」。2026-12-21 第 6 步〔實作：#298〕：事件在可達的快照不可用又沒有 `whenUnavailable` 是 `operation.event_unavailable_unhandled`，guard 讀的值會被操作改是 `lifecycle.guard_value_changed_by_operation`。

  - 未完成和檢查沒有完成永遠不擋 merge，理由同 D81〔共識：D265〕（2026-12-18：D472 之後照舊，D 級不擋 merge）；在 G2 照 D241 列進 `advisory`〔推得：D241、D265〕。
  - 已知矛盾的例子：決策表在 unique hit policy 下的矛盾（§8）、必要 assertion 被推翻〔共識：D265〕。deny-overrides 下決定結果的那組規則不一致也算〔共識：D392〕。
  - ~~「未完成」的定義，以及既有的診斷各屬於哪一種，還沒有決定~~：2026-12-04 依 D276 決定如下。
  - **各診斷的歸屬**〔共識：D276〕：

    | 種類 | 意思 | 診斷 |
    | --- | --- | --- |
    | 未完成 | 作者還沒寫完的地方 | 決策表的缺口；條件事件沒有 condition Rule；「狀態 × 操作」沒答案的格子；空的狀態機；dead end；過渡步驟只有一種結果；到不了的規則 |
    | 檢查沒有完成 | 預算用完 | Lifecycle 的 check_incomplete；決策表的 check_incomplete；決策表的 reachable_check_incomplete（P1-33）；`eventPath` 的 replay_incomplete |
    | 已知矛盾 | 規格自己打架 | unique 下的決策表矛盾；deny-overrides 下決定結果的那組規則不一致（D392）；必要 assertion FAIL；手寫 Scenario 的 `eventPath` 在模型上走不通（手寫 Scenario 和模型兩份權威不一致，D261）；可達快照上 guard 永遠成立或永遠不成立（D263）；例子和公式、決策表、Lifecycle 不一致（D312）；公式在輸入都在宣告範圍內時算出超出範圍的結果（D314） |
    | 覆蓋缺口 | 驗證依據不足 | §6 的測試依據覆蓋（D264） |

    - **決策表本身的 guard 診斷**〔共識：D388〕：不看 Lifecycle 的可達快照、表本身就永遠不產生或永遠產生條件事件的 guard（§8 的 `guard_never_occurs`、`guard_always_occurs`），表沒有缺口也沒有矛盾時算已知矛盾，還有缺口或矛盾時算未完成：那些輸入兩邊都不算，作者補完之後結果會變。
    - **跨模型的 guard 診斷**（2026-12-15，P1-33）：在可達、而且條件事件可以發生的快照上永遠不產生或永遠產生條件事件的 guard（§8 的 `guard_never_occurs_reachable`、`guard_always_occurs_reachable`），種類照上表算已知矛盾〔共識：D263、D276〕；那個範圍裡表還有缺口或矛盾時算未完成，理由和上一條相同〔推得：D276、D388〕。表本身的 guard 診斷已經成立時不重複回報〔推得：D388〕。超過預算、算不出可達組合時是檢查沒有完成（`reachable_check_incomplete`），缺口照表上宣告的狀態回報〔推得：D263、§7.2〕。
    - **結構化內文的一致性檢查**〔共識：D312〕：例子和公式、決策表、Lifecycle 不一致算已知矛盾，和「手寫 Scenario 的 `eventPath` 走不通」同一類（兩份權威不一致，D261），照 D265 擋 G2、~~不擋 merge~~（2026-12-18 由 D472 修訂：擋這個 merge 新造成的）、可以用 Decision 豁免；公式求不出值算未完成；solver 不支援的證明算檢查沒有完成；跨層缺口（合規 Predicate 不成立、決策沒有規則處理）算未完成。
      - 「solver 不支援的證明算檢查沒有完成」由 D360 補充讀法：指需要證明才算完成的檢查證不出時；宣告的主張證不出、抽樣也沒有反例時只標證據層級，不產生診斷〔共識：D360〕。
    - **公式的結果超出範圍**〔共識：D314〕：公式在輸入都在宣告範圍內時算出超出宣告範圍的結果，範圍和公式都是權威、彼此衝突（比照 D261），算已知矛盾，照 D265 擋 G2、~~不擋 merge~~（2026-12-18 由 D472 修訂：擋這個 merge 新造成的）、可以豁免。輸入本身超出範圍是例子寫錯，見 §2 的寫入錯誤。
    - 「抽樣通過」不是四種診斷，也不是驗證依據的種類，是證據層級的顯示類別（§6）〔共識：D312〕。
    - 例子列落在 invariant 錨定處、Predicate 卻不成立，是已知矛盾；D312 的「合規 Predicate 不成立是未完成」只適用沒有連到錨點或決策的 Predicate〔共識：D327〕。
    - 抽樣放進 validate：seed 由內容決定；反例算已知矛盾（D314）；通過只顯示「抽樣通過」〔共識：D328〕。
    - 抽樣改成從 expression 的定義產生的 property-based testing（§6）；找到的反例縮成最小輸入後，轉成建議的例子列：預期值留空，由人照需求填，不照抄公式算出的值（D328 的提醒）。走不到的 if 分支提示那段公式不會生效〔共識：D347〕。~~建議的例子列和提示的形式、提示屬於哪一種診斷或只列成資訊，由 W-03 的設計定案〔待討論〕。~~
      - 建議的例子列〔推得：D347〕：PBT 的反例、沒涵蓋的邊界、存活的 mutant 都產生同一種建議 `{ values, reason }`，輸入填好、預期留空；建議跟著診斷或讀取結果回傳，Workbench 顯示，不儲存，人採用並填了預期之後才是規格內容。
      - 提示的歸屬〔共識：D360〕：證明走不到的 if 分支和永遠不成立的 `assume` 是未完成；只是抽樣沒走到的分支、存活的 mutant 是資訊。
    - D345 擴大證明能處理的片段（區間分析、線性算術、有長度上限的展開，§6）：證得出的性質標成「證明」；上面「solver 不支援的證明算檢查沒有完成」只剩擴大後仍處理不了的片段（例如非線性）〔共識：D345〕。這句的讀法由 D360 補充：只用在需要證明才算完成的檢查，宣告的主張證不出時只標證據層級〔共識：D360〕。一致性檢查的矛盾附上例子列的來源標示（§6），歸屬不變〔共識：D345〕。
    - 沒有例子的邊界只列成資訊，不屬於四種（§6「邊界覆蓋」）〔共識：D328〕。
    - ~~W-03 新增的診斷碼和歸屬清單由 W-03 的設計定案〔待討論〕；W-03 設計第二版 §3 是草案。~~ 2026-12-09 定下 W-03 新增的診斷的歸屬；診斷碼的名稱是實作細節，草案見 [W-03 設計第三版](../research/w03-design-v3.md) §3.9：
      - 已知矛盾〔推得：D276、D312、D314、D327、D368〕：例子的預期和算出的值不同（層級標明是公式、Predicate、決策或 Lifecycle；決策產生的條件事件和 Scenario 的路徑不同也算）；輸入都在範圍內時結果超出宣告的範圍（來自例子或 PBT 的反例）；列落在 invariant 錨定處、Predicate 不成立；invariant 錨點在 `assume` 下抽樣找到的反例（D368）；作者撰寫的性質不成立。
        - 例子落在不可能的組合：列的輸入落在決策表宣告的不可能的組合裡（不論有沒有預期那張表的輸出，D380），和「例子的預期和算出的值不同」同一類，附上例子列的來源提示〔共識：D379〕。
      - 未完成〔推得：D276、D312、D327、D355、D360〕：預期求不出值（預期寫的就是「求不出值」、而且要讀的欄都在表裡時是相符〔共識：D578〕，還沒實作）；依 `demonstrates` 進範圍的列求不出 invariant 的 Predicate；invariant 錨點的範圍是空的；這一列的條件組合沒有規則處理；PBT 找到合法輸入讓公式除以 0，或讓 `effect`、性質和錨點的 `assume` 自己寫的除法除以 0〔共識：D540〕；公式、Predicate、性質、`effect` 或錨點的 `assume` 可能讀到沒給的值、取第一筆時可能並列〔推得：D498 (1)、(2)〕；證明某個 if 分支走不到、性質或錨點的 `assume` 永遠不成立（錨點的是 D579）。
        - guard 缺輸入：`eventPath` 經過有 guard 的條件事件，列沒給那張決策表需要的輸入；每個 Scenario 的每個 guard 事件合併成一筆，列出缺的輸入和列〔共識：D381〕。
        - 列落在決策表規則互相矛盾的區域：預期的輸出或 guard 的決策沒有單一的答案，是 D312 第 5 點的「求不出值」；表本身的矛盾照舊在表上報已知矛盾（§8）〔推得：D276、D312〕。
      - 檢查沒有完成〔推得：D276、D312〕：例子求值、抽樣、方塊代數加上 solver 後援的預算用完；編譯後的定義超過節點、深度或位數的上限。例子求值的預算是一次 validate 共用的一份，數值是實作細節。
        - **證明的上限**〔共識：D421〕：specdesk 自己帶證明的上限，是平台設定，不用 bedrock 的預設；bedrock 的預設不動。細節〔推得：D421〕：設定是 `SPECDESK_PROOF_CASE_LIMIT`（一個主張最多拆成幾種情況，預設 4,096，1 到 1,048,576），工作量和節點數的上限照比例跟著走（bedrock 預設是 1,024 種情況、2,000,000 工作量、10,000 個節點）：量測裡只放大其中一個沒有用。用在作者撰寫的性質、宣告的範圍、invariant 錨點和走不到的 if 分支；邊界建議和 mutant 照舊用 bedrock 的預設（它們是資訊，一次要算很多個）。超過時那個主張改用抽樣，不算證明。量測（2026-12-15，同上的環境）：篩選後加總的性質，明細 3 筆在 1,024 就證得出；4 筆要 4,096（產品的管線 155 毫秒，1,024 時證不出、186 毫秒）；5 筆要 8,192，6 筆要 16,384。證不出的主張最久：1,024 大約 0.1 秒，4,096 大約 0.4 秒，8,192 大約 0.9 秒，16,384 大約 2 秒；65,536 時 7 筆要 6 秒、8 筆 8 秒還證不出。預設取 4,096：每多一筆明細成本大約加倍，4 倍是還在半秒以內的最大一級。（這些是組 0b 之前的數字；之後同樣的上限做得完更多筆，證不出的主張也因為多查限定大小而更久，見下面「主張的數量有上限」。）證明不在寫入的鎖裡跑，結果依內容快取。
        - **證明和抽樣在哪裡算**〔共識：D499〕：在背景算，讀一個 commit 的內容，不佔鎖；結果照主張讀到的定義快取。寫入不等、每個主張的狀態、merge 和交接等待的方式分步驟做，見[計畫](../../plan/phase-1.md)「補格式」組 0。以下是第一步的細節：
          - **主張**是可以單獨重算的一份〔推得：D347、D464 (2)、D499〕：一個公式、Predicate 或性質；一筆寫了 `assume` 的 invariant 錨點；一筆 `effect` 會不會讀到沒給的值〔推得：D498 (1)〕；同一個結果的 `effect` 對一個名詞的比對；一筆錨在操作上的 invariant 在 `effect` 之後的證明。沒涵蓋的邊界的建議列、規格 mutation 判斷每個 mutant 的那一段也要做證明，照主張的方式算。例子列、決策表和 Lifecycle 的檢查不是主張，照舊和其他檢查一起跑。
          - **只看得到自己讀的內容**〔推得：D328、D499〕：先切出主張讀得到的資源（沿內容裡每一個解析得到的 ID，主張讀操作的結論時加上錨在那個操作上的 Rule），只拿它們去算。快取鍵是這些內容、檢查的上限和檢查的版本。算的那一邊看不到別的東西，所以結果不會靠沒算進鍵裡的內容，也和計算順序、機器速度無關。只改 statement 不會重算；單位是資源，同一條 Rule 的別的公式改了會重算。
          - **結果不隨內部 ID 改變**〔推得：D57、D328、D499、D523〕：ID 是隨機配發的，同一份內容寫進兩個 Workspace，每個主張的結論、層級、提醒和反例都相同。做法是算之前把內容裡的每個 ID 換成由它指的東西的內容算出來的，算完再換回來；算的那一邊看不到原本的 ID。沒有意義的順序（物件的欄位、清單型別的 `fields`、結果的 `changes` 和 `returns`、操作的 `params`）也一樣。
            - 只驗證寫到的檔案時（寫入的回應），讀進來的內容要包含主張切得到的全部，結論才和整個 Workspace 的驗證相同。
            - 內容分不出來的兩個元素（例如兩個型別相同、用法也相同的名詞）誰先誰後不影響結論，照名稱排，名稱也相同時任選一個。只有這時，改 `key` 可能讓反例裡的這兩個對調，結論不變。
            - 一個主張要看別的主張有沒有報同一件事時（避免重複報），看的是那個主張用自己的內容算出來的結果，不會出現兩邊都以為對方會報。
            - 不涵蓋：超過主張數量的上限時先查哪些，照 ID 的順序（見下）。
          - 例子：Rule A 的公式用到 Rule B 的公式，改 B 會重算兩個；只改 A 的 statement、或改不相干的 Rule C，都用快取的結果。錨在同一個操作上的 Rule 多一條，那個操作的比對要重算。
          - **算不出來不當成通過**〔推得：D499〕：計算的地方中途死掉時重試一次，再死就是沒有結果，不快取成結果。validate 把那個主張標成 `unavailable`，merge 不執行（`merge.checks_unavailable`，和還在算分開），交接失敗；背景不自己一直重試，validate 帶 `wait`、再按一次 merge 時再算一次。它和「檢查沒有完成」不同，後者是同樣的內容一定得到的結果，不擋 merge。寫入已經成功，回應不能跟著失敗：其他診斷照樣列，沒有結果的主張列在 `checks`。讀節點也照樣回內容：沒有結果的公式、Predicate、性質，或節點自己的矛盾，標 `checksUnavailable`，和還在算（`checksPending`）、和超過主張數量的上限（`checksSkipped`）、通過都分得開。
          - 現況〔實作：#302〕（組 0 的第一步）：證明和抽樣在伺服器的 worker thread 算，處理請求的執行緒不會被它們停住；例子表求值、決策表和 Lifecycle 的檢查、規格 mutation 換進去重跑例子表的那一段還在處理請求的執行緒上，這次沒有動。同樣的內容跨 commit、變更集和專案只算一次。Workbench 每個主張的標記見下面「讀取不等」，「算完後 merge」見「merge 不等」。
          - **等的時候不佔鎖**〔推得：D499〕〔實作：#302〕：寫入的回應、讀節點、validate、覆蓋、交接和 Workbench 的檢視都先在鎖裡讀好內容，放掉變更集的鎖、儲存引擎的讀鎖、git 鎖和寫入閘門之後才算，回應對應讀到的那一份，不混到後來的寫入。merge 和分支合併不等（見下）。
          - **背景排隊**〔推得：D499〕〔實作：#303〕：變更集寫入、同步、改目標之後，和伺服器啟動時，把開啟中的變更集還沒有結果的主張排進背景：這個變更集改到的先，再來是其他的，最後是 base 上的；各自照 ID 的順序。變更集又寫入、merge 或放棄之後，沒有人要也沒有人在等的停掉，正在算的也停。找出要算的主張和排進去都分段做，中間讓別的請求做事。結果只在記憶體，重開之後重新算，結果一定相同。
          - **validate 不等**〔推得：D499〕〔實作：#303〕：馬上回目前有的診斷，加上 `checks`：`complete`；全部、算完、還在算、排隊中、沒有結果、超過上限不檢查的各幾個；`open` 列出沒有結果的每一個（節點、位置、種類、狀態，最多 100 個）。`complete` 是 false 時，診斷裡**少了**那些主張會找到的矛盾，不能當成通過。帶 `wait` 時等到都算完，或等 40 秒（MCP 的用戶端通常 60 秒放棄），再回那時的內容和結果。base 上還有沒算完的時多一個 `baseOpen`，那時 `preExisting` 可能少標。merge 會等的主張裡還有沒結果的時多一個 `mergeOpen`，那時不知道 merge 會不會被擋，`mergeBlocked` 是 null（[22](../cross-cutting/22-access-approval.md) §3）〔推得：D472、D499〕。寫入的回應也帶 `checks`，只算這次寫入影響到的主張：`total` 是 0 表示這次沒有影響到任何主張，不是整份都查過；看不出影響到哪些時全部算進來，或回 `complete: false`。
          - **merge 不等**〔推得：D499〕〔實作：#303〕：變更集、合併變更集和分支合併都一樣。只看這個 merge **影響到**的主張：目標分支上沒有這個主張，或它讀到的內容不同。只是內容和別的主張相同的（例如複製一條 Rule）照樣是新的〔推得：D472、D526〕。兩邊都有、讀到的內容也相同時結果一定相同，不會是新造成的，有沒有結果都不擋。影響到的還沒算完時不執行，回 `merge.checks_pending`（分支合併是 `branch_merge.checks_pending`）和 `checksPending: { remaining }`，不佔變更集的鎖、目標分支的佇列和寫入閘門，也不記成「退回」；放掉鎖之後最多等 3 秒，算完就從 fetch 開始重做一次，所以小的主張不必再按一次（3 秒只算等的時間）。等的時候不算進行中的 merge，所以每次重做之前重新看還接不接受 merge；專案封存或伺服器關閉時，正在等的馬上停，回 `merge.stopped`（D185）。之後再 merge 時照當時的內容重新檢查。變更集和合併變更集可以按「算完後 merge」由伺服器等（D506，[23](../cross-cutting/23-git-team-server.md) §5 第 7 點）。
            - **「新造成的」用重放判斷**〔推得：D472、D483 (3)、D499、D505〕：主張找到的反例（公式和 Predicate 超出範圍、性質、錨點的 `assume`、`effect` 的比對、錨在操作上的 invariant），目標分支的同一個位置上沒有時，把同一組輸入拿到目標分支的定義重放一次：
              - 那裡也不成立：本來就有的，只是那裡沒有查到，不擋。
              - 那裡成立，或沒有這個主張（定義不在、Rule 已刪除、錨點內容改了）：新造成的，擋。
              - 那裡算完了，只是分不出這個反例走不走得到（§7.4 的 invariant，D525）：那裡不算已知矛盾，所以是新造成的，擋〔共識：D527〕。「算完了」說的是重放這一組輸入：目標分支自己對整個主張沒有查完，但這組輸入在那裡重放得出「分不出走不走得到」時，一樣是新造成的，和重放得出「成立」時相同〔推得：D483 (3)、D527〕。
              - 重放不出來（那組輸入在那裡不合法、讀到別的名詞、求不出值）：看目標分支自己對同一個主張查的結果。上一點那種算完了的檢查沒有完成算查完了〔共識：D527〕；檢查到至少一個符合前提的輸入、沒有反例，只是不到 10 種的，也算查完了〔共識：D529〕；求得出值的輸入沒有反例，只是有的求不出值的，也算查完了〔共識：D539〕；讀到的決策表有單一答案的輸入沒有反例，只是有的沒有答案的，也一樣〔共識：D542〕。查完了就是新造成的；沒有查完（檢查沒有完成）時分不出來，只擋 G2，理由同 D483 (3)，也不標 `preExisting`。公式的範圍和求不求得出值是兩個主張，一個沒有查完不影響另一個。例子：數量的範圍從 9 放寬到 20，反例的數量是 10。`main` 上這條公式證明過不會超出，擋；`main` 上超過主張數量的上限、沒有查，不擋。
              - 名詞、欄位和 enum 的值照 ID 對，改 `key` 不影響；目標分支沒有的名詞和欄位拿掉。決策表的輸出不照抄，用目標分支的表對這組輸入決定的值；操作的結論裡，Lifecycle 的狀態要在目標分支走得到，可達的狀態列不出來時算重放不出來。操作有一部分求不出（D495 (1)）時，只有反例落在那個部分才算重放不出來。
              - 重放和其他主張一樣在背景算，沒有算完時 merge 回 `checksPending`，算過沒有結果時回 `merge.checks_unavailable` 並再算一次；目標分支上那個主張自己也算不出結果時不等，照下面的當成新造成的。`validate_change_set` 和交接的 `preExisting` 用同一個判斷，所以本來就有、目標分支沒有查到的矛盾也會標。例子表、決策表、`eventPath` 這類不帶反例輸入的矛盾照舊只比位置。
            - 重放之後那裡成立，而目標分支上同一個位置的主張還沒算完時，也算還沒算完：它可能有別的反例，不知道是不是本來就有。
            - 目標分支那一邊算過、沒有結果時，當成目標分支上沒有這個矛盾，照新造成的擋。例子：`main` 上 Rule A 的主張每次都讓 worker 死掉。只改 Rule B 的變更集照常 merge；把 A 改到算得出來、沒有矛盾的，能 merge；改了之後找到反例的，擋下來，要修好或豁免。
          - **主張的數量有上限**〔共識：D507〕〔推得：D421、D499〕〔實作：#303〕：一份內容最多檢查 `SPECDESK_CLAIM_LIMIT` 個主張（預設 5,000，1 到 20,000，要重啟才生效），照持有它的資源的 ID 取前面的，其他的各列一筆檢查沒有完成（D 級，不擋）。每個主張有自己的證明上限，數量也有上限，所以一定會算完。只看內容，不看誰改到、誰先算，所以同樣的內容在變更集、目標分支和重開之後檢查的是同樣的主張；代價是真的超過時，沒檢查的是最後建立的 Rule。它取代一次 validate 共用的抽樣樣本數。覆蓋、追溯、交接的證據和讀一條 Rule 都用同一個上限，所以 validate 檢查過的，這些地方不會說沒檢查；找邊界的建議列另外有自己的抽樣預算，不變。預設值照主張的數量定：`specdesk-spec` 現在 14 個主張，補格式之後可以檢查的 Rule 約 566 條，每條一到三個主張，5,000 大約留三倍（這個數量是估的，時間量過，見下一點）。
            - 量測（2026-12-23，Node 24.15.0，開發用的 Mac，load 3–4，每種 4 次；`specdesk-spec` 的 `ef37316`，後兩欄另外加上合成的 Rule，每條三個很小的公式；經過變更集服務，不含 HTTP）：

              | | 現在的內容（15 個主張） | 加 566 條（1,713 個） | 加 1,700 條（5,115 個，超過上限 115 個） |
              | --- | --- | --- | --- |
              | 寫入的回應，改一條 Rule 的公式 | 1.1–1.2 秒 | 1.4–1.5 秒 | 2.0 秒 |
              | 寫入的回應，只改說明 | 0.8–1.0 秒 | 1.0–1.1 秒 | 1.2–1.3 秒 |
              | validate，寫入之後第一次 | 0.5–0.6 秒 | 0.8–1.1 秒 | 1.5–2.0 秒 |
              | validate 帶 `wait`，全部的主張重算 | 1.0–1.1 秒 | 2.2–2.3 秒 | 4.6–4.7 秒 |

              這些呼叫進行時，處理請求的執行緒最久停約 0.05 秒。15 個是原本的 14 個加上量測時新增的一個。最後一列不含建索引（前一次 validate 已經建好）；最右欄重算的是上限以內的 5,000 個。第二、三列量的時候，背景也在重算主張和推備份，數字可能偏高，沒有量差多少。
            - 難的主張要另外算（2026-12-23，同一台 Mac，直接呼叫檢查，不經過服務）。時間大致和工作量成正比，每秒約 700–1,000 萬。一個主張會做好幾次證明：公式問範圍、求值會不會失敗，讀到可以不給的值時再問一到兩次，有 `if` 時另外分析分支；性質也可能多問幾次。每一次通常最多約 2,400 萬工作量（整個範圍、限定大小、門檻各 800 萬），約 3 秒。
              - 量到最久的：`sum(max(a, b)) - sum(a)`，宣告最小 0，清單 `maxItems` 10。欄位必填時 3,200 萬、3.8 秒；可以不給時 4,800 萬、5.9 秒。再加 `if` 或更多次證明時還會更久，沒有量。
              - 每個用完上限的主張以 6 秒計，背景只用一個 worker：1,700 個主張裡有 5%（85 個）時約 8.5 分鐘；5,000 個全部都是時約 8 小時。這兩個是推算，沒有實際跑過。
            - 已知限制〔推得：D483 (3)〕：目標分支上超過上限、沒檢查的主張，變更集刪掉前面的 Rule 讓它進到上限以內，同時又把它改出矛盾，而且反例在目標分支重放不出來時，不算新造成的，不擋 merge，只擋 G2。理由和 D483 (3) 相同：目標分支那一邊沒檢查過，分不出是不是本來就有。重放得出來的照重放的結果（D505）。沒有超過上限的內容不會遇到。
          - **先算誰**〔推得：D499〕〔實作：#303〕：排隊的分三級：有人在等這一個（規格 mutation）；有人在等一批（validate 帶 `wait`、交接、記錄豁免、merge 在鎖外面等）；背景的。在背景排隊的有人開始等時往前提。背景的只用一個 worker，另一個留給有人在等的；高的一級一直有主張時，低的每被越過 4 次就輪到一個，所以背景的一定算得到。已經在算的不為了讓位停掉。量測（2026-12-22，load 4–5）：背景排著 20 個各要好幾秒的主張時，讀一個小主張從 4.9 秒變成第一次 0.17 秒（含開第二個 worker）、之後約 4 毫秒；背景排著 300 個小主張時，從 0.37 秒變成 0.01 秒以內。一次停掉 400 個慢的，處理請求的執行緒從卡 3.3 秒（review 量到 6.2 秒，途中開了 393 個 worker）變成 2 毫秒，不多開 worker。
          - **處理請求的執行緒最久停多久**〔實作：#303〕：建索引、切內容、找缺的主張、排隊，和 validate 的其他檢查，每做約 15 毫秒讓出一次。量測（2026-12-22，合成的內容，每條 Rule 三個公式，load 3–5；分段之前是同一台機器上 review 的數字）：
            - 566 條 Rule（1,698 個主張），寫入一次之後：一段卡 0.94 秒，變成總共約 0.3–0.5 秒、最久一段約 0.03–0.05 秒；之前建索引的 0.2 秒，最久一段約 0.03 秒。
            - 1,700 條（5,100 個）：一段卡 3.2 秒，變成總共約 0.7–0.8 秒、最久一段約 0.03 秒；建索引約 0.5–0.6 秒，最久一段約 0.05–0.07 秒。
            - merge 第一次檢查兩份 566 條的內容：最久一段從 0.66–0.73 秒變成約 0.05 秒；1,700 條從 1.7 秒變成約 0.06–0.08 秒。
          - 量測（2026-12-23，`specdesk-spec` 的 `ef37316`，改一條有公式的 Rule，跑 6 次，load 4）：寫入的回應多了讀整份索引 0.25–0.32 秒和找出影響到的主張 0.03–0.1 秒，最久停 0.04 秒；這份索引之後的 validate、交接和背景排隊共用。最大的 Feature（33 條 Rule）的交接，第一次約 0.2 秒（最久停約 0.15 秒，花在算整份內容每個節點的 digest，每份索引一次，不是主張），之後 0.02–0.04 秒。
          - 量測（2026-12-22，`specdesk-spec` 的 `ef37316`，14 個主張，跑 5 次）：寫入之後在背景排隊時，處理請求的執行緒讀整份索引 0.4–0.7 秒（照 tree 快取，影響確認和 validate 共用），找出哪些主張還沒有結果 0.04–0.15 秒，不跑其他檢查；worker 算完 14 個主張 0.06–0.4 秒。同一份內容再問一次 validate 約 5 毫秒。條件：Node 24.18.0，同時有別的工作（load 5–6）。補格式之後的內容量還不能量。
          - **寫入不等**〔共識：D499〕〔實作：#307〕：回應列出這次影響到的主張算到哪裡，欄位和 validate 的 `checks` 相同（沒有 `baseOpen`），位置和 `validation` 一樣用名稱（D353）〔推得：D499〕。影響到的是寫到的資源自己的主張，加上寫入之前沒有的、或讀到的內容變了的，所以包含讀到它的別的 Rule。定義沒變的照用已經有的結果。
            - 還沒算完時，`validation` 可能少了這幾種：公式超出宣告的範圍或求值會失敗、`if` 分支走不到、性質的反例、`assume` 的反例、兩個 `effect` 不一致、`effect` 違反 invariant，和直接用了可能沒有的值（D498 (1)，包括 `effect` 用到的）。例子列、決策表、Lifecycle、引用和型別的問題照舊一定在回應裡。
            - `validation` 只列寫到的資源的診斷，別的 Rule 的矛盾要用 validate 看。例子：改名詞 `count` 的範圍，讀它的 5 條 Rule 沒有寫到；`checks` 列出它們的主張，找到反例時只有 validate 列得出來。
            - 算不出影響到哪些（例如讀不到 Git）時，寫入照樣成功，`checks.complete` 是 false。
          - **讀取不等**〔推得：D499〕〔實作：#307〕：內容馬上回，沒有結果的標在它自己上，不能看起來像通過，也不能看起來像缺口。讀了就在背景算，下一次讀就有；算過沒有結果的，這次讀會再算一次。不完整的結果不快取。Workbench 有東西還在算時自己重讀，一直讀到算完：第一次隔 3 秒，之後越隔越久，最久 30 秒〔實作：#311〕；分頁在背景時不讀。
          - **交接等，等不到就不給**〔推得：D499〕〔實作：#307〕：見 [18](18-handoff.md) §2.1「還沒算完時」。
          - **記錄豁免**〔推得：D499〕〔實作：#307〕：豁免要那個版本真的有這個矛盾。現在的結果裡已經有，就馬上記，不等別的主張。沒有、而錨點的節點還有主張沒算完時，最多等 40 秒：還沒算完就說「沒有這個矛盾」會拒絕一份該記的豁免，記下去又可能是一份沒有對象的豁免。等不到時不記，回 `review.checks_pending`。「接受為驗證依據」不看矛盾，不等。
          - 還沒算完時每一個地方怎麼回〔推得：D499〕〔實作：#303、#307〕：

            | 地方 | 還沒算完 | 沒有結果（`unavailable`） |
            | --- | --- | --- |
            | validate（MCP、HTTP） | 馬上回，`checks.complete` 是 false；`wait` 最多等 40 秒 | 一樣，`open` 裡標 `unavailable` |
            | 寫入的回應 | 馬上回，`checks.complete` 是 false | 一樣，`open` 裡標 `unavailable` |
            | merge、合併變更集、分支合併 | 在鎖外面最多等 3 秒，之後 409 `checks_pending` | 409 `checks_unavailable` |
            | 交接（整份、分頁、用 `uri` 讀一個節點） | 只看範圍內的，最多等 40 秒，之後 409 `handoff.checks_pending` | 409 `handoff.checks_unavailable` |
            | 記錄豁免 | 只看錨點的節點的，最多等 40 秒，之後 409 `review.checks_pending` | 409 `review.checks_unavailable` |
            | 讀節點：公式、Predicate、性質 | 馬上回，那一個標 `checksPending` | 那一個標 `checksUnavailable` |
            | 讀節點：節點自己的矛盾和缺口（Workbench） | 馬上回，節點標 `checksPending` | 節點標 `checksUnavailable` |
            | 覆蓋、追溯矩陣、Feature 頁的 Rule | 馬上回，那一列標 `checksPending`；沒有別的依據時狀態是 `undecided`，不算有依據也不算缺口 | 一樣，標 `checksUnavailable` |
            | 沒涵蓋的邊界的建議列（Scenario 的邊界、Rule 的例子、覆蓋） | 馬上回，那一筆標 `suggestionsPending` | 標 `suggestionsUnavailable` |
            | 規格 mutation | 要求了才算，等到算完 | `status` 是 `unavailable`，寫明再要一次 |
            | 語意 diff、Impact、影響確認、outline、搜尋、試算、Gherkin 匯出、CLI | 不用主張的結果 | 不用主張的結果 |
          - **慢的主張不擋別人的小主張**〔推得：D499〕〔實作：#302〕：平常一個 worker；一個主張算超過 0.25 秒、又有人在等別的主張時開第二個。知道是慢的主張同時最多算一個，另一個 worker 留給還不知道快慢的；兩個都被慢的佔住時停掉後開始的那一個，之後從頭算，每個主張最多停一次。時間只決定先算誰，不影響結果。量測：一個 Workspace 有三個各約 20 秒的主張時，另一個 Workspace 的 11 條小 Rule 從等 62 秒變成 0.6 秒。
          - 量測（2026-12-22，`specdesk-spec` 的 `ef37316`）：現在的規格只有 14 個主張，全部算一次約 0.1 秒 CPU，最慢的一個約 0.05 秒；整份 validate 約 1–1.2 秒 CPU，改之前和之後分不出差別，時間都花在讀檔和其他檢查，在主執行緒上。差別在重的主張：三層的 ref、每個 list 10 筆，整份 validate 約 14 秒 CPU，改之前主執行緒停住整段時間（約 19 秒），改之後最久停 0.03 秒；同樣的內容再檢查一次從 12 秒變成 0.01 秒。覆蓋裡邊界的建議列原本讓主執行緒停 15 秒，搬走之後最久停 0.1 秒。很多小主張第一次算會比較貴：900 個小主張在同一個程序裡逐段量，算本身約 1.0 秒，切內容和雜湊 0.07 秒、傳過去 0.03 秒、worker 重建每條 Rule 的內容約 0.2 秒，合計多約三成（一條 Rule 的主張共用切好的內容之前，前兩段是 0.10 和 0.08 秒）；實際還要加上 worker 第一次執行時編譯程式的時間。整個程序的 CPU 時間在這台機器上每次差到兩倍，不拿來比。條件：Node 24.18.0、4 核的開發機、同時有別的工作（load 5–9），CPU 時間各跑 3 次取中位數。
      - 資訊，不屬於四種〔推得：D328、D355、D360、D368〕：沒有例子的邊界；存活的 mutant；只是抽樣沒走到的 if 分支；依位置進來、求不出 Predicate 的列；invariant 錨點的樣本全部不滿足 `assume`，而且沒有證明它永遠不成立（D368、D579）。
      - 不產生診斷〔推得：D360〕：宣告的主張證不出、抽樣也沒有反例，只標證據層級。
      - 寫入時拒絕的錯誤用 `semantic.*`；牽涉其他資源的引用和型別錯誤是 validate 的 error、擋 merge，目標已軟刪除只警告〔推得：D110、D250〕。2026-12-18 由 D472 修訂：引用和型別錯誤不論牽不牽涉其他資源都是 B 級，寫入時只拒絕 A 級。
    - 只是資訊、不屬於四種的：輸出一致的重疊、first 下不會生效的規則（屬於未完成的「到不了的規則」）以外的提示、折疊檢視的非決定性。
    - 事件沒有 title 或發動者、狀態沒有敘述，照「作者還沒寫完」的定義算未完成〔推得：D276〕。
    - `define()` 除了 dead end 以外的 warning（到不了的狀態、不會發生的事件、沒有用到的宣告）也算未完成，比照「到不了的規則」〔推得：D276〕。
    - 探索性 assertion 的 FAIL 只列成資訊，不屬於四種〔推得：D265、D277〕。交接把它列在 `advisory`、種類標成資訊（[18](18-handoff.md) §2.1，P1-25 的驗收）〔推得：D265、D363〕。
    - 過渡步驟的出口全部是 `interrupt` 事件（沒有正常的結果）也算未完成〔推得：D276、D300〕。
    - D279 的「檢查有完成」只看 `define()` 和 `verifyAssertions`；整合層 lint 或檢視自己的列舉超過上限時，另外列「檢查沒有完成」的診斷，不改變這個判斷〔推得：D279〕。
    - 「只用使用者能無條件發動的事件，走不到 final」這項整合層 lint 只列成資訊，不屬於四種：很多模型本來就要靠系統事件或有條件的事件才走得到 final〔共識：D296〕。
  - assertion 標成必要或探索性，只有必要 assertion 的 FAIL 算已知矛盾〔共識：D265〕。~~標示放在 Lifecycle 外殼的 `assertions`（§7.2），作者明確標成必要才算必要，沒標示算探索性，避免既有模型一升級就擋交付〔共識：D277〕。~~ 2026-12-07 由 D323 修訂：標示寫在 assertion 元素上，必填，沒有預設值〔共識：D323〕。
  - G2 的閘門本身照計畫在第 6 階段實作；第 1 階段只在 `readiness` 呈現〔共識：D265〕。
- **豁免已知矛盾**〔共識：D265〕：人可以 resolve 錨定在那個節點上的留言串，並記錄 Decision（D76，[27](../cross-cutting/27-review.md) §4）來豁免；Decision 綁定節點的 digest（D247），內容改變時豁免失效。
  - 記錄 Decision 需要那個分類的「定案」權限，所以 Agent 和沒有定案權限的發起人都不能豁免（[27](../cross-cutting/27-review.md) §2）〔推得：D122、D125、D265〕。
  - 豁免和「人在 review 接受的其他依據」（§6）用同一套機制：在節點上開留言串，resolve 時記錄 Decision，Decision 帶種類「豁免」或「接受為驗證依據」，綁定節點當時的 digest，內容改變就失效；不需要新的資源〔共識：D278〕。
  - Lifecycle 的矛盾綁 `model` 的 digest（[18](18-handoff.md) §2.1 交接用的那份）：矛盾來自模型，只改外殼的說明不會讓豁免失效〔共識：D278〕。D323 之後綁行為投影的 digest，只改說明照樣不會讓豁免失效〔推得：D278、D323〕。
  - **牽涉多個節點的矛盾**〔共識：D329〕：豁免的 Decision 綁定每個牽涉節點的 digest，加上矛盾的識別（診斷碼和位置）；任何一個 digest 改變，或那個矛盾不再出現，豁免就失效。修訂上面「綁定節點的 digest」的單一節點寫法；歸檔格式見 [27](../cross-cutting/27-review.md) §4。
    - ~~綁定欄位的形狀由 W-03 的設計定案〔待討論〕。~~ 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §4.3 定下形狀〔推得：D84、D265、D278、D329、D353、D357〕：Decision 帶 `kind`（`waive` 或 `accept_as_evidence`，D278 的兩種）、`binds[]`（每個牽涉的節點一筆 `{ node, digest }`；例子列另外寫 `row`，D357；Lifecycle 用行為投影的 digest）和 `finding`（診斷碼和位置，位置用 validate 那一層的元素 ID 位置，改 `key` 不改變，D353）。
      - 牽涉多個節點時 `finding` 必填，任何一個 digest 改變、或那個 `finding` 不再出現，豁免就失效；只綁一個節點時 `finding` 選填，沒寫時照 §6 的現行規則涵蓋那個 digest 下全部的已知矛盾，寫了就只涵蓋那一個；`accept_as_evidence` 沒有 `finding`。歸檔格式見 [27](../cross-cutting/27-review.md) §4。
    - **牽涉的節點**〔共識：D410〕：回報矛盾的那個單位，加上那項檢查依賴的全部節點，沿公式、Predicate 和決策表遞移，和 Impact 的依賴範圍相同（[21](../cross-cutting/21-relations.md) §5）。例如例子列的預期欄和決策表算出來的不一致：那一列、它的 Scenario、持有那張表的 Rule、表讀的名詞；任何一個改了，豁免就失效。
      - 各種位置的範圍〔推得：D329、D410〕：例子列的預期欄是那一列、它的 Scenario 和 `eventPath` 的 Lifecycle、那一欄指向的公式、Predicate 或決策表的依賴、列引用的範例資料，同一列的其他欄不算；例子列的其他位置（落在不可能的組合、`eventPath` 上的 guard、invariant 錨點）是整列的依賴，加上列在範圍內的 invariant 錨點（持有錨點的 Rule、Lifecycle、Predicate）；`eventPath` 走不通是 Scenario 和那份 Lifecycle；Rule 上的矛盾（決策表的矛盾、公式超出範圍、性質和錨點的反例）是那條 Rule，加上它的公式、Predicate、決策表、性質和錨點的依賴；Lifecycle 的必要 assertion 不成立只有它自己。
    - 2026-12-14（W-03h2）實作時定的細節，還沒有經 owner 確認（[plan/handoff](../../plan/handoff.md) §3）〔推得：D265、D278、D298、D329、D353、D357〕：
      - 綁定由系統在記錄時、照留言串指定的版本算出來，呼叫端不能自己給 `binds`。之後牽涉的節點變多（例如表多讀了一個名詞），新的節點不在綁定裡，豁免就不涵蓋。一份 Decision 最多綁 500 個節點。
      - `finding` 的位置：例子列寫列 ID。Rule 的錨點沒有元素 ID，順序又不算進 Rule 的 digest（§7.3），位置寫那筆錨點內容的 digest；錨點的內容一改，Rule 的 digest 就變，豁免照 D329 失效。同一個位置、同一個診斷碼有好幾筆矛盾時，一份寫了 `finding` 的豁免全部涵蓋。
      - 記錄時拒絕（`review.invalid_input`，訊息寫明原因）：`finding` 的節點不是留言串錨定的節點；留言串錨定在例子列上而位置不在那一列；那個版本沒有這個已知矛盾；沒寫 `finding` 而那個節點沒有已知矛盾，或它的矛盾都牽涉別的節點；`accept_as_evidence` 不是記在 Rule 上，或帶了 `finding`；留言串不是錨定在節點或例子列上；牽涉的節點超過 500 個。錨定在整個 Scenario 上的留言串可以豁免其中一列的矛盾，錨定在某一列上的只能豁免那一列的。
      - 有種類的 Decision，說明被標記刪除之後種類、綁定和效力保留（D298）。定案權限只看留言串錨點所在的分類，綁定裡別的分類的節點不另外檢查。
- 和手寫的抽象模型比對細化關係，第 1 階段不做〔共識：D250〕。merifold 0.2.0 的 `alignment: 'project'` 檢查的是保守擴充（新版只多了名稱、舊的行為不變），不是細化，不能拿來代替細化檢查。

### 7.5 衍生物

- **檢視**〔共識：D250〕：每個 member 一張狀態圖；依 `fold` 算出的抽象圖（fold 先由 specdesk 的編譯器正規化成平坦的分割，再交給 `bedrock/lifecycle`，§7.2〔推得：D343、D344〕）；可用事件表（狀態 × 事件，每格是能不能發生、會到哪裡）。這些都從模型計算，不另外存。
- 「狀態 × 操作」這類表屬於 Lifecycle 的權威範圍，只當 Lifecycle 的呈現或撰寫方式〔共識：D235〕。不要求每格都有答案，沒有答案的格子是診斷〔共識：D241〕。
  - 例外：權限類的「狀態 × 操作」表可以寫成決策表，這時決策表是權威，不用 Lifecycle 的自我迴圈表達；順序仍然以 Lifecycle 為準（§8）〔共識：D262〕。
- **Gherkin 和測試路徑**：從模型的路徑衍生〔共識：D231〕。
  - 衍生的 Scenario 不儲存，匯出和檢視時計算〔共識：D250〕。
  - 覆蓋方式由 specdesk 選定，預設是「每個公開事件 × 它在 member 層造成的每個轉換」一個案例，用 merifold 0.2.0 的 `generateTestPlan(def, { coverage: { kind: 'effects' } })`，每個不同的事件效果一個最短案例（D234）。試作的變更集模型用 merifold 的全部可達邊覆蓋加上 `compact` 是 160 個案例（0.2.0 不加 `compact` 是 188 個），用這個覆蓋是 52 個，加上 `compact` 是 40 個〔共識：D250〕。（數字依 P1-23 在 merifold 0.2.0 上實測更正，2026-12-04）
  - 步驟的寫法〔共識：D250〕：一條路徑 e1…en 對應一個案例，目標是最後一個轉換。Given 是 e1…e(n-1) 走到的狀態的敘述，When 是 en 的 title，Then 是 en 改變的那些狀態的敘述。
    - en 沒有改變任何狀態（自我迴圈）時，Then 列收到這個事件的 member 的（沒變的）狀態敘述，也就是 merifold 的「事件效果」，所以 Then 不會是空的，符合 §2 的 `Given* → When+ → Then+`〔共識：D284〕。
  - 標題〔共識：D284〕：用最後一個事件的 title；同一個事件有多個案例時加「(k/n)」。識別靠 `@spec:path:`，標題只求好讀。
  - 識別〔共識：D250〕：衍生的 Scenario 沒有內部 ID，不帶 `@spec:id:`；改帶 `@spec:lifecycle:<Lifecycle ID>` 和 ~~`@spec:path:<事件序列>`~~ `@spec:path:<摘要>`（D338），路徑相同就是同一個案例。衍生的 Scenario 匯出到另一個檔案，手寫 Scenario 的檔案維持 spec-tool 的兩種 tag（§2）。
    - ~~D323 之後 `@spec:path:` 的事件序列用元素的 `key` 還是 ID（例如 ID 路徑的摘要，改名時產品測試的追溯不斷），由 F-00 和 W-03 的設計定案〔待討論〕。~~
    - `@spec:path:` 是 `lifecycleId` 和事件 ID 序列的 SHA-256 摘要，取 Crockford base32 的前 16 個字元；改 `key` 不改變 tag〔共識：D338〕。衍生路徑本身照 D337 用 ID 衍生的名稱算出，所以改名也不會換掉路徑〔推得：D337、D338〕。
    - ~~雜湊輸入的序列化和 base32 的大小寫 D338 沒有寫，由 F-04b 提出、owner 確認〔待討論〕。F-00 的提案：UTF-8，`lifecycleId` 和各事件 ID 依序用 `\n` 連接、結尾不加換行，base32 用小寫。~~
    - 序列化〔共識：D348〕：UTF-8；`lifecycleId` 和各事件 ID 依序以 `\n` 連接，結尾不加換行；ID 用連字號的小寫 UUID 原文，不是 `x…` 編譯名稱；SHA-256 取前 10 個位元組，用 Crockford base32（字母表 `0123456789abcdefghjkmnpqrstvwxyz`、高位在前、小寫、不補位）編成 16 個字元；沒有事件的路徑（global 的初始案例）只有 `lifecycleId`；不加版本前綴，要分版本就換 tag 名稱。
  - 計算量〔共識：D250〕：衍生的案例數量有上限，超過時截斷並附上診斷；數值在實作時決定。
    - 實作的數值：一份 Lifecycle 最多 1000 個衍生案例，超過的部分截斷，回報有截斷〔推得：D250〕。
  - 依事件效果的覆蓋涵蓋每個可達的公開事件，所以「錨定的事件出現在衍生路徑上」等於「錨定的事件可達」〔共識：D250〕。§6 的「事件可達」只看這一點；「衍生路徑的證據」另外涵蓋錨定的狀態出現在衍生路徑上，而且要求錨點所在的 Lifecycle 檢查通過（§6、[21](../cross-cutting/21-relations.md) §2）〔共識：D264〕。
- **手寫 Scenario**〔共識：D250〕：保留。帶資料的例子照樣手寫，可以帶 `eventPath`（Lifecycle ID 和事件序列）；工具從模型的初始狀態開始重放，走不通時產生診斷。
  - 走不通、超過預算沒有完成的重放結果都不擋 merge〔推得：D241〕（2026-12-18 由 D472 修訂：走不通是已知矛盾，擋這個 merge 新造成的；超過預算照舊不擋）；走不通算已知矛盾（擋正式交付，可以豁免），超過預算算檢查沒有完成（§7.4）〔共識：D276〕；`eventPath` 的 Lifecycle 或事件名稱不存在是引用問題，照 D110 擋 merge，Lifecycle 已軟刪除只警告。
  - 重放的檢查標示（§6）只在 Lifecycle 沒有軟刪除、重放成功時標上，標在 `demonstrates` 的 Rule~~ 和 Clause~~（追溯矩陣的列）；`demonstrates` Feature~~ 或 Contract~~ 時不展開〔推得：D110、D250〕。
  - `events` 不能是空的，~~事件名稱不是英文識別名稱時寫入拒絕（不可能存在於任何模型，§7.2）~~〔推得：D250〕。D323 之後 `events` 存事件元素的 ID，ID 格式不對時寫入拒絕（§7.3），MCP 輸入可以寫 `key`；讀取和重放的輸出每個事件帶 `{ id, key }`，到達的狀態用顯示用的路徑字串〔推得：D323、D342〕。不儲存的重放（24 §1）輸入可以寫 `key` 或 ID。重放輸出的到達狀態和可用事件照元素 ID（編譯名稱）排序，不照 `key`，所以改 `key` 不改變輸出的先後〔推得：D337、D351〕。
- **次數和時間**〔共識：D243〕：~~模型數不了次數，也沒有時間。次數、重試和時間一律用具名事件代表結果（例如「已到重試上限」「已逾時」），這條指引寫進 skill。~~
  - ~~W-03 之後的 spike 研究有上限的計數器（例如重試最多 3 次）；時間仍用事件表示。結果可能修訂 D243，要 owner 確認，在那之前這一條照舊〔共識：D345〕。~~ 2026-12-15 研究完（S-01，[報告](../../research/2026-12-15-s01-checking-capability-spike/README.md)），owner 照報告的建議定下 D416–D419（D420 是量詞，見 §2 的名詞）。
  - 2026-12-15 由 D416 修訂〔共識：D416〕：預設照舊用具名事件代表次數和重試的結果（例如「已到重試上限」）。次數會影響之後能發生什麼、而且上限是固定的小數字時，可以把計數器寫成合成裡的一台 member（狀態 `c0`…`cN`），由同一個公開事件同時推進工作的 member 和計數器；公開事件要所有目的地都可用才可用，所以計數器到上限時這個事件不可用。時間照舊用具名事件（例如「已逾時」），不做 timed automata。大小的指引：上限 10 以內；有好幾個計數器時，各計數器（上限 + 1）的乘積大約 1,000 以內。這是寫給作者的指引，系統不擋。這條指引寫進 skill 的 Lifecycle 撰寫方法（P1-29）。
  - 上限狀態 `cN` 標成 `final`，只為了避開 dead end 的診斷，其餘檢查結果相同；會歸零的計數器也可以寫，每個狀態都有回到 `c0` 的轉移，上限狀態不用標 `final`，這時檢查到的是每一輪的上限，不是整體的上限〔共識：D417〕。
  - 寫法〔推得：D416、D417〕：
    - 計數器 member 只有加一的事件（例如 `inc`），會歸零的再加一個歸零的事件；推進次數的公開事件列兩個目的地：工作 member 的事件和計數器的 `inc`，其他公開事件只送給工作的 member。計數器不需要 guard，也不用列進 `finalMembers`：整體能不能結束由工作的 member 決定。
    - 例子：`retries`（`c0` → `c1` → `c2` → `c3`，`c3` 是 `final`），公開事件「重試」送給推送 member 的 `retry` 和 `retries` 的 `inc`；到 `c3` 時只剩「放棄」可以發生。assertion 寫得出「到上限時不能再重試」（invariant）、「上限走得到」（reachability）和「一定會結束」（response，最多 2N+3 步）。
    - 會歸零的計數器：「整體一定會結束」不成立（可以一輪接一輪，這是對的），要寫成「每一輪 2N+1 步內結束」。
    - 作者的代價：每個計數值是一個狀態，要各寫一句敘述（否則是 `lifecycle.state_wording_missing`，未完成），而且會出現在狀態圖和衍生 Scenario 的 Given、Then 裡（例如「已重試 2 次」）；會歸零的計數器每個計數值多寫一條轉移。上限寫死在模型裡：上限是名詞（例如每個 Workspace 可以設定的值）時寫不出來，照舊用具名事件。改上限就是增刪狀態元素（§7.3，D323），digest、衍生 Scenario 和 Impact 都會跟著變（報告的推論，沒有實際走一遍）。
    - 上限狀態不標 `final` 時，每個計數器多一筆 `lifecycle.define_warning`（dead end，未完成）；狀態、assertion 的結果和衍生路徑都和標了相同（2026-12-15 比對上限 [3] 和 [3,3]，工作量差 2 到 4）。
  - 成本〔推得：D416〕：2026-12-15 在產品的管線（`importLegacyLifecycle` → `checkLifecycle`）重跑，Node 24、雲端開發環境、單次執行，當時生效的上限是工作量 1,000,000、快照 20,000、轉換 100,000；上限之後如果改變，這些數字仍然只代表那時的上限。量的是最壞的情況：計數器彼此獨立、模型有 final 閘門（`finalMembers`）、上限狀態是 `final`、兩條必要 assertion；有 final 閘門時引擎把計數器的乘積列舉出來，沒有 final 閘門、彼此獨立時引擎會分解，乘積不出現（報告 1.3）。
    - 做完：[10,10,10]（乘積 1,331；0.5 秒，define 的工作量約 49 萬、assertion 約 76 萬）、[10,10,11]（1,452）、[5,5,5,5]（1,296）、[3,3,3,3,3]（1,024）、[2]×6（729）、[1]×9（512）、[100,20]（2,121）、[30,30]（961）、[9,9,9]（1,000）、[8,8,8]（729）。
    - 檢查沒有完成：[12,12,12]（2,197，assertion 的工作量用完）、[13,13,13]（2,744）、[10]×4（14,641）、[5]×5（7,776）、[3]×6（4,096）、[2]×7（2,187）、[2,2,2,2,2,2,1]（1,458）、[1]×10（1,024）、[50,50]（2,601）。
    - 讀法：量到的組合裡，乘積 1,000 以內的都做完（最多量到 9 個上限 1 的計數器，乘積 512）；超過 1,000 之後，計數器愈多愈早用完（10 個上限 1 的計數器，乘積 1,024，沒有完成；3 個上限 10 的，乘積 1,331，做完）。用完的是工作量，不是快照數。衍生路徑：`effects` 覆蓋都完整；`global` 加 `compact` 從乘積約 216 起截斷（1000 個案例的上限）。
    - 會歸零的計數器：單獨一個，上限 3、10、100 都做完，沒有 dead end；一個上限 10 的歸零計數器加上兩個上限 10 的獨立計數器（乘積 1,331）是檢查沒有完成，因為它的五條 assertion 共用一份 assertion 的工作量。
    - 2026-12-15 上限改成設定之後〔推得：D421〕：預設的工作量是 4,000,000（§7.2「上限」）。同樣的量法重跑，做完：[10,10,10]（0.6 秒）、[12,12,12]（0.8 秒）、[13,13,13]（1.2 秒）、[15,15,15]（4,096；1.5 秒）、[6,6,6,6]（2,401；1.2 秒）、[2]×7（1.8 秒）、[1]×10（1.1 秒）、[50,50]（0.6 秒）。檢查沒有完成：[20,20,20]（9,261）、[100,100]（10,201）、[5]×5、[3]×6、[1]×11（2,048）。會歸零的計數器沒有在新的預設下重跑。
  - 沒有驗證的：計數器加上 guard 抽象（W-05；guard 抽象關掉引擎的分解，報告 1.5 的「決策表可以讀計數器的值」是讀程式的推論）；計數器經過 MCP 寫入、Workbench 顯示和 Gherkin 匯出；彼此會互相影響（共用事件）的計數器。
  - 專用的計數器語法等 dogfood 再決定，會看資料的 model checking 照舊不做（[backlog](../backlog.md) §11）〔共識：D419〕。
  - 2026-12-27 修訂，**還沒實作**〔共識：D562〕：次數和時間預設寫成名詞，由[狀態模型](17-state-model.md)檢查；具名事件和計數器 member 照舊能用；專用的計數器語法不做。在那之前照上面。
- **數量不固定的主體**（例如 N 個變更集）由 specdesk 的整合層處理（D234）；做法在重寫 specdesk 自己的規格時決定〔時機已定：D250〕。

### 7.6 改名〔共識：D250〕

- **2026-12-07 由 D323 修訂**〔共識：D323〕：Lifecycle 的元素帶內部 ID，引用方存 ID，改名只改元素的 `key`，是單一資源的寫入，引用方不動，不需要改名紀錄。行為差異以 ID 對齊，分得出改名和刪除加新增。下面 D250、D286、D287、D299 的改名規則只留作歷史紀錄；Lifecycle 名稱不再是「名稱就是契約」的識別（[20](../cross-cutting/20-storage-identity.md) §3）。

- ~~狀態、事件、member 名稱被錨點、決策表的條件、`eventPath`、衍生的 Gherkin 和產品測試使用，所以是契約（[20](../cross-cutting/20-storage-identity.md) §3）。~~
- ~~改名透過通用的原子改名（D57）：用 merifold 0.2.0 的 `renameConfig(config, renames)` 改模型（D234）。~~
  - ~~`renames` 的每一筆是 `{ kind: 'state' | 'event' | 'member' | …, path?, from, to }`，`path` 是宣告所在的位置（預設是最上層）；member、狀態、事件各自是不同的命名空間，也可以互換名稱。~~
  - ~~成功時回傳新的 Config 和 `changes`（每一處被改寫的 key 和值，附上路徑）；specdesk 依 `changes` 在同一個交易裡更新外殼的 key、所有錨點、決策表的條件和 `eventPath`。~~
  - ~~失敗時（例如名稱衝突、超過檢查預算）回傳診斷，沒有任何部分被套用，specdesk 整批拒絕。~~
  - ~~直接修改模型、不透過改名操作時，等於刪掉舊名稱、新增新名稱，引用照 §7.3「名稱被刪掉時」處理。~~
  - ~~改名之後的 Impact 和行為差異：先對舊的 Config 套用同樣的改名，再和新的比較（`compareBehavior(define(改名後的舊 Config), 新的)`）；試作的 C2（改一個狀態名稱）這樣比較的結果是「相同」，全部可達邊覆蓋加上 `compact` 的 160 個案例都沒變。~~
- ~~**引用方**〔共識：D286〕：~~
  - ~~已軟刪除的 Rule、Clause、Scenario 也一起改寫，復原後仍然有效。這是 D252「刪除時內容不變」的例外：改名是不改變意思的機械重構，目的是不留下舊名稱。~~
  - ~~引用方的數量不設上限：改名必須原子，不能拆批。工具說明寫明這一點，回應附上改到的檔案數量。~~
  - ~~有任何引用方在衝突中時整批拒絕，要人先解決衝突；改名不代替人決定衝突怎麼解，所以不套用 D230「帶目標版本的 revision 就以目標版本改寫」的做法。衝突中的資源只要任一邊（變更集自己的版本或目標版本）引用這份 Lifecycle，或者讀不懂，就算引用方；Lifecycle 本身衝突中也整批拒絕〔推得：D286〕。~~
- ~~**改名紀錄**〔共識：D287〕：每次改名在變更集的資料庫紀錄裡記下 Lifecycle ID、`renames`、改名前後的 `model` digest；上面「改名之後的 Impact 和行為差異」依序套用這些紀錄（[21](../cross-cutting/21-relations.md) §5）。變更集 merge 或放棄後，紀錄隨變更集的紀錄保留。改名紀錄是撰寫過程，不是規格內容，不進規格分支；它隨變更集的備份保存，照備份還原時一起復原〔共識：D299〕。~~
  - ~~加上這次的紀錄會讓下一份備份超過備份 commit 的大小上限時，拒絕這次改名，請呼叫端先 merge 或在另一個變更集繼續；重建變更集時，紀錄對齊實際採用內容的寫入序號：刪掉序號較大的、補上備份裡有而資料庫沒有的〔推得：D287、D299、D208〕。~~
  - ~~套用紀錄前比對 `model` digest 鏈；接不上時（例如資料目錄和 worktree 都回到舊版本）把那次改名當成刪除加新增〔推得：D287〕。中斷的寫入在復原時連同改名紀錄一起寫入；帶不回紀錄的改名寫入不收進變更集〔推得：D287〕。~~

## 8. 決策表〔共識：D250〕

- Rule~~ 和 Clause~~ 可以選擇用決策表當內文：條件有有限的 domain，可以引用 Lifecycle 的成員狀態；輸出有 domain；hit policy 只有 unique、first、deny-overrides〔共識：D235〕。2026-12-07 由 D326 修訂：格式和檢查改由 `bedrock/decision` 承載，三種 hit policy 的意思不變（下一條）。
- **`bedrock/decision` 是唯一的決策模型**〔共識：D326〕：`bedrock/decision` 新增決策表的格式（規則 ID、三種 hit policy、不可能的組合~~和理由~~；理由 2026-12-08 由 D344 修訂，見下一條），Rule~~、Clause~~ 存這個格式（2026-12-08 由 D343 修訂，見下一條），取代下面 D250 的格式和 P1-20 的檢查器。
  - **存 SpecDesk 的格式、分析時編譯**〔共識：D343〕：Rule 存 SpecDesk 自己的決策表格式（規則 ID、理由、條件用 ID 引用名詞、公式、Predicate 和 Lifecycle 元素），分析時編譯成 `bedrock/decision` 的決策表格式，診斷對回規則和條件的 ID；`bedrock/decision` 的格式不帶理由文字，只收不可能的組合，理由（包括不可能的組合的理由）留在 SpecDesk 的格式〔共識：D344〕；`bedrock/decision` 仍是唯一的決策語意和檢查引擎。和 Lifecycle（§7.2）、公式和 Predicate（§2）是同一個模式；bedrock 的格式演進不等於 Workspace 的 schema 改變。
    - 編譯名稱照 D337 用 ID 衍生的名稱（§2）〔推得：D337、D343〕。
    - ~~編譯器放在 bedrock 還是 specdesk，照 D325 依內聚判斷，由 W-03 的設計定案〔待討論〕。~~ 決策表和 expression 的編譯器都放在 specdesk：編譯器讀的是 SpecDesk 的格式（節點和定義的 ID、Lifecycle 元素、理由、guard），要用 SpecDesk 的詞彙才說得清楚，和 Lifecycle 的編譯器同樣的理由（§7.2）。編譯的結果是完全具體的 bedrock 輸入：名詞的型別內嵌、Predicate 欄是 boolean、公式欄是公式宣告的型別、Lifecycle 欄是以狀態 ID 衍生名稱為值的 enum，所以 bedrock 的決策表格式不需要外部的值域〔推得：D325、D343、D344〕。
  - unique、first、deny-overrides 是 bedrock 決策表的原生語意，維持三種，意思照下面「重疊和矛盾照 hit policy 的意思判斷」〔共識：D326〕。
  - **`bedrock/decision` 的決策表和 match**（W-03c1；格式和結果的寫法見 `packages/bedrock/docs/decision/table-format.md`）：
    - 輸入落在宣告的不可能的組合裡是值域之外的輸入：match 和超出範圍的值一樣回傳 `INPUT_DOMAIN`，列出落在哪些不可能的組合，不依規則算狀態。例如宣告「訪客 × 金卡」不可能時，訪客、金卡是值域之外，不是缺口；SpecDesk 這一側在 W-03f 呈現成「例子和宣告的不可能的組合衝突」〔共識：D371〕。
      - 例子列落在不可能的組合是已知矛盾；列給齊了表的全部輸入就檢查，不論有沒有預期那張表的輸出（§2「例子表」、§7.4）〔共識：D379、D380〕。
    - unique 下命中多條規則、輸出全部相同時是「決定」：這是重疊，不是矛盾（下面「重疊和矛盾照 hit policy 的意思判斷」；P1-20 的檢查器同樣處理），重疊由分析列出〔推得：D235、D326〕。
    - deny-overrides 的「一致」比較全部的輸出：決定時要回傳一組輸出，那組規則任何一個輸出不同就沒有單一的答案。deny 規則是 `then[deny.output]` 的值在 `deny.values` 裡的規則，依數學上的值比較〔推得：D235、D326、D369〕。
    - 數值欄的型別可以有 `min`、`max`（編譯時名詞的型別內嵌，沒寫的一邊延伸到無限大），輸入超出範圍是 `INPUT_DOMAIN`〔推得：D326、D343〕。
    - 儲存格寫範圍外的值時 define 照樣通過，那個條件只是永遠不成立（上面 validate 的 error 對儲存格不含範圍）；`then` 和 `deny.values` 的值超出輸出型別的範圍是錯誤（值不合型別）〔推得：D241、D250〕。
    - 決策表沒有單位：每一欄只和自己比較，數值的單位就是來源的單位，由編譯器處理〔推得：D359〕。
    - match 的輸出寫成正規形式〔推得：D369〕。
    - 分析（W-03c2；結果的寫法見 `packages/bedrock/docs/decision/table-analysis.md`）的輸出區域只看那一個輸出，依值的集合分組：每個可能的輸入（缺口除外）依決定結果的那組規則在這個輸出上給出的值的集合分組（例如 `{A}`、`{A, B}`）。specdesk 判斷 guard 時，集合 ⊆ `values` 的區域算產生條件事件，集合和 `values` 沒有交集的區域算不產生，其他區域兩邊都不算；這和 P1-20 的檢查器（決定結果的規則在這個輸出上的值全部在 `values` 裡算產生、全部不在算不產生）在任意 `values` 下都相同，所以結束條件 3 的表改寫前後 guard 的結果一致〔推得：D250、D263、D365〕。
    - define 拒絕的項目照上面 SpecDesk 格式的寫入時拒絕和 validate 清單，所以通過 SpecDesk 檢查的表編譯之後一定 define 得過〔推得：D250、D343〕。
  - 完整性、重疊、矛盾用方塊代數精確計算，結果是區域、完整列出，不列舉組合；solver 只當交叉驗證和後援〔共識：D326〕。
  - Rule 的決策內容是一張表，不是 decision 的圖；跨 Rule 的決策組合之後再開（[backlog](../backlog.md) §11）〔共識：D326〕。2026-12-18 由 D463 修訂：同一個操作的 condition、permission Rule 照結果的順序合成（§7.4「操作的結果」）；由 D468 修訂：決策表的輸出可以當公式、Predicate 和別的決策表的輸入。
  - 純量型別統一放在 bedrock 內部的 core，decision 原生支援 decimal 和 money；既有 `number`、`integer` 的語意不變〔共識：D326〕。
  - 決策表要有名稱，放進 Workspace 的名稱空間（§2「名詞、公式和 Predicate」）〔共識：D324〕。
  - ~~格式（D343 之後指 SpecDesk 的決策表格式和它的編譯規則）的欄位和 JSON 形狀、儲存格和區間的寫法、條件引用名詞或公式的寫法（是否照 D324 存內部 ID，由 F-00 和 W-03 決定）、guard 留在 specdesk 的寫法、預算和上限的數值，由 W-03 的設計定案〔待討論〕；W-03 設計第二版 §2.4 的形狀是草案。~~ 2026-12-09 照 [W-03 設計第三版](../research/w03-design-v3.md) §2.3、§3.11 定下，見下面「SpecDesk 的決策表格式」。
    - 條件引用名詞、公式、Predicate 時存定義的內部 ID，引用 Lifecycle 時存 `lifecycleId` 和 member 路徑（§7.2），MCP 寫名稱和 `key`；guard 的事件存事件元素的 ID（2026-12-08 照 F-00 設計提案 §3.5）〔推得：D323、D324〕。
  - **SpecDesk 的決策表格式**（2026-12-09）：
    - **欄位**〔推得：D306、D313、D324、D343〕：Rule 的 `decisionTable` 是 `{ id, key, title?, inputs, outputs, hitPolicy, deny?, rules, infeasible?, guards? }`。輸入欄 `{ id, source }` 一律指向定義：`{ noun }`、`{ formula }`、`{ predicate }`，或 Lifecycle 的 member `{ lifecycleId, member? }`；沒有表格自己寫的 domain，一張表不能有兩個欄指向同一個來源。欄沒有自己的 `key`，顯示用來源的名稱，這是實作細節。
      - 2026-12-18 由 D463、D468 補充：輸入欄的來源另外可以是決策表的輸出 `{ output }`（循環是 B 級，每張表各自檢查，下游的表把上游輸出的值域當成輸入的值域）和錨定的操作 `{ operation: true }`；輸出的型別可以是這個操作的結果〔共識：D463、D468〕。
      - 第 1 階段結束條件 3 的兩張表因此改寫：表格自己寫的 domain 改成名詞（`projectOperation`、`gitOperation`、`gitSignal`）（2026-12-18 由 D463 修訂：代表操作的名詞改成語意操作，用 `{ operation: true }`），規則 ID 改成 `key`，原本的 `source` 文字搬到 `why`；缺口、矛盾、到不了的規則和 guard 的結果和改寫前一致〔共識：D365〕。
    - **輸出**〔推得：D324、D343、D358〕：`{ id, key, title?, type }`，`key` 在表內不重複，不進名稱空間；例子表用「表 + 輸出」引用（MCP 寫 `paymentDecision.allowed`）。輸出和規則的 `key` 重複用 ASCII 小寫比較（`allowed` 和 `aLLOWED` 不能同時存在），整份取代時沒帶 `id` 的輸出、規則依 ASCII 小寫比對沿用 ID，只改大小寫是改名〔共識：D378〕。`type` 可以直接寫純量型別，也可以寫 `{ noun }`（實作細節）；直接寫的 enum 照名詞 enum 的寫法（D358），規則的 `then`、`deny.values`、`guards[].values` 存 enum 值的 ID。
    - **規則**〔推得：D235、D326、D343、D344〕：`{ id, key, title?, when?, then, why? }`，帶 ID 和 `key`（寫法和其他元素相同），順序有意義；`why` 是理由（片段陣列，選填）。不可能的組合 `infeasible: [{ id, when, why }]`，`why` 必填；理由都留在 SpecDesk 的格式，bedrock 的格式不帶（D344 第 4 點）。hit policy 是 `unique`、`first`、`deny-overrides`，deny-overrides 另外寫 `deny: { output, values }`。
    - **決策表的例子**〔共識：D440〕：Rule 可以帶選填的 `decisionTableExample`，指自己決策表裡的一條規則，Workbench 閱讀模式的第 2 層拿這條當例子（§6「節點檢視的分層和兩種模式」）；沒有寫時取第一條。它是顯示的提示，和 `notes`、`mainScenario` 一樣不算進 digest，只改它不讓引用方受影響、不讓交接過期；它指的是同一個檔案裡的規則，不是關聯；改了時語意 diff 列在 `hintsChanged`〔共識：D534〕。存規則的 ID，MCP 寫規則的 `key`（ASCII 小寫比對）或 ID，讀出寫 `key`；Rule 沒有決策表、寫的不是這張表的規則時寫入拒絕〔推得：D323、D440〕；2026-12-18 D472 之後照舊：引用同一個資源裡不存在的元素，A 級〔共識：D472〕。作者要挑單獨讀也成立的一列：first 表裡一列的意思是「前面的規則都沒有命中時」，工具不檢查這一點。
    - **儲存格**〔推得：D326、D358、D359〕：boolean 寫 `true`、`false`；enum 和 Lifecycle 欄存值或狀態的 ID（MCP 寫傳輸值和 `key`）；數值寫單一的十進位字串，或區間 `{ gt | gte, lt | lte }`（一邊或兩邊）；都可以寫成陣列表示聯集。來源可以不給的欄可以寫 `{ absent: true }`（沒有值）和 `{ absent: false }`（有值，不管多少）〔推得：D498 (1)〕：沒寫的欄是任何值，包括沒有值；單一的值和區間只在有值時成立，所以表沒有說沒給時怎麼辦就是缺口。數值在格點上判斷（來源型別的 `10^-scale`，integer 是 1），沒寫 `min`、`max` 的一邊延伸到無限大；數值是欄的來源型別的值，單位就是來源的單位（D359）。結構用物件、不用字串語法，是實作細節。
    - **guard**〔推得：D323、D343、D344〕：留在決策表裡，`guards: [{ event: <事件 ID>, output: <輸出 ID>, values }]`；`event` 要是同一條 Rule 的 condition 錨點的事件（§7.3）。guard 指向 Lifecycle 的條件事件，是不進 bedrock 的 SpecDesk 引用；specdesk 用 bedrock 回傳的輸出值區域判斷 guard。
    - **寫入時拒絕**〔推得：D250、D326〕：不認得的欄位；缺 `id`、`key`、`inputs`、`outputs`、`hitPolicy`、`rules`；`inputs` 或 `outputs` 是空的；元素 ID 格式不對或重複；`key` 寫法不對，輸出或規則的 `key` 重複；~~`source` 不是四種之一~~ `source` 不是允許的種類（原本的四種，加上 D468 的 `{ output }` 和 D463 的 `{ operation: true }`，2026-12-18 由 D468、D463 修訂），兩個欄同一個來源，~~兩個欄同一個顯示名稱~~ 用名稱寫的欄和別的欄顯示名稱相同（ASCII 小寫比較）〔共識：D377〕；`when` 的 key 不是這張表的欄，`then` 的 key 不是輸出或少了某個輸出，`infeasible[].why` 是空的；區間寫錯（同一邊寫了兩個、兩邊都沒寫、下界大於上界、空陣列）；hit policy 不是三種之一，deny-overrides 沒有 `deny` 或其他 policy 寫了 `deny`，`deny.output` 不是輸出；guard 的事件 ID 格式不對、不是這條 Rule 的 condition 錨點的事件（2026-12-18 由 D472 修訂：不是 condition 錨點的事件是 B 級，不擋寫入），`output` 不是輸出；型別在這條 Rule 裡看得出來時，值不合型別（2026-12-18 由 D472 修訂：B 級，不擋寫入）；欄、輸出、guard 各超過 64 個，規則、不可能的組合各超過 1,000 筆。組合數的上限拿掉：方塊代數不列舉組合。
      - 兩個欄都用 ID 寫時顯示名稱可以相同；讀取時顯示名稱撞在一起的欄，key 檢視的來源和 `when` 改寫 ID，讀出原樣寫回照樣成功（§2）。存檔用 ID 沒有歧義，事後才出現的撞名（名詞改名、同步帶進來的同名名詞）不另外出診斷〔共識：D377〕。
      - **整張表的大小上限**〔推得：D250、D343〕：上面的「通過 SpecDesk 檢查的表編譯之後一定 define 得過」要成立，寫入時另外限制整張表編譯之後的大小（規則、不可能的組合、`deny` 的工作量和 JSON 值的個數，照 `bedrock/decision` 的計法），並替欄和輸出的型別預留最壞的情形（64 欄加 64 個輸出、每個都是最多值的 enum）。型別超過預留的最壞情形時（例如狀態非常多的 Lifecycle 欄）define 可能用完工作量；用完時是檢查沒有完成（`decision_table.check_incomplete`，§7.4）。上限的數值是實作細節。
    - **validate 的 error**〔推得：D110、D257〕：欄或輸出型別的來源不存在、種類不對（list 名詞、不是純量）；Lifecycle、member、狀態不存在；儲存格的值不在來源的 enum 或狀態裡，數值欄寫了非數值，非數值欄寫了區間，端點或單一值不在格點上，一定有值的欄寫了 `absent`〔推得：D498 (1)〕。來源已刪除只警告。
- **格式**〔共識：D250〕（2026-12-07 由 D326 取代，表格保留作歷史紀錄）：

  | 部分 | 內容 |
  | --- | --- |
  | ~~`conditions[]`~~ | ~~`name`、`domain`；引用 Lifecycle 時改寫 `{ lifecycleId, member }`（單一 FSM 省略 `member`），不寫 `domain`，domain 是那個 member 目前的全部狀態~~ |
  | ~~`outputs[]`~~ | ~~`name`、`domain`~~ |
  | ~~`hitPolicy`~~ | ~~`unique`、`first`、`deny-overrides`；deny-overrides 另外指定哪個輸出的哪些值算 deny~~ |
  | ~~`infeasible[]`~~ | ~~宣告不可能的組合和理由~~ |
  | ~~`rules[]`~~ | ~~`id`、`when`（單一值、值的陣列，或省略代表任何值）、`then`~~ |

  - 條件引用 Lifecycle 的 member 時，D323 之後存元素的內部 ID〔共識：D323〕。

- Rule 的 statement 照樣必填，寫一句話的摘要；決策表是內文〔共識：D250〕。決策表是權威，statement 和決策表不一致是 review finding（§2）〔共識：D261〕。
- **權限類的「狀態 × 操作」表**〔共識：D262，修訂 D235〕：可以寫成決策表，這時決策表是權威，不用 Lifecycle 的自我迴圈表達；順序仍然以 Lifecycle 為準。
  - 會寫成自我迴圈的操作不改變主體的狀態，所以這類表只問「在某個狀態下准不准」〔推得：D262〕。
- **檢查**：完整性（宣告為不可能的組合除外）、矛盾和重疊、到不了的規則；引用的 Lifecycle 狀態不存在時報錯〔共識：D235〕。
  - 引用的 Lifecycle、member 或狀態不存在，照 D110 處理〔共識：D241〕。
  - 缺口、矛盾、到不了的規則產生診斷；在這個 hit policy 下永遠不會生效的規則也列出來〔共識：D250〕。
    - 重疊和矛盾照 hit policy 的意思判斷〔推得：D235〕：unique 下命中多條規則就是重疊，輸出不同時是矛盾；first 只看第一條命中的規則，後面的規則改列成不會生效；deny-overrides 只看決定結果的那組規則是否一致。這些診斷不擋寫入和 merge〔共識：D241〕（2026-12-18 由 D472 修訂：已知矛盾擋這個 merge 新造成的，其他照分級）；在交接範圍內照 §7.4 的四種診斷處理，例如 unique 下的矛盾是已知矛盾，擋正式交付〔共識：D265〕。
  - 條件引用 Lifecycle 的決策表，缺口只回報可達的組合；guard 在可達快照上永遠成立或永遠不成立時產生診斷（§7.4 的跨模型檢查）〔共識：D263〕。條件引用兩份不同的 Lifecycle 時，可達組合是各自可達狀態的直積，交接的假設說明寫明這一點〔共識：D282〕。
    - 2026-12-15 實作（P1-33）的讀法〔推得：D263、D282〕〔共識：D579〕：
      - 可達組合由 `bedrock/lifecycle` 的可達快照投影取得，走不到的狀態組合當成排除區域交給決策表的分析（D325 的兩半，組合在 specdesk，D307）。只有缺口改成只看可達組合；矛盾、重疊、到不了和不會生效的規則、輸出值的區域照舊看表上宣告的狀態。
      - 分析結果的 `gap`、`gaps` 換成可達組合上的結果，覆蓋的「通過檢查器」、Workbench 和交接都用它；表上宣告狀態的結果留在 `reachable.declared`。D388 判斷種類時看的缺口也是可達組合上的。
      - guard 的條件事件所屬的 Lifecycle 由持有決策表的 Rule 的 condition 錨點決定。表有讀那份 Lifecycle 時，只看條件事件可以發生的可達快照；沒有讀時，改看表讀到的 Lifecycle 的可達組合。條件事件在任何可達快照上都不能發生時不評估。
      - ~~已軟刪除的 Lifecycle 照樣限制可達組合。~~ Lifecycle 已軟刪除時，缺口看表上宣告的全部狀態〔共識：D579〕：表同時讀好幾份時，只有已刪除的那份不限制；缺口的訊息寫明那份 Lifecycle 已刪除。guard 照舊看可達的快照。
      - 診斷代碼：`decision_table.guard_never_occurs_reachable`、`decision_table.guard_always_occurs_reachable`（種類見 §7.4）；算不出可達組合時是 `decision_table.reachable_check_incomplete`（檢查沒有完成）。表上宣告的狀態本來就沒有缺口、也沒有 guard 時不列可達快照，Lifecycle 超過預算也不產生診斷。
  - 表格本身不一致時拒絕寫入〔共識：D250〕，見 §2 的寫入錯誤。
  - ~~條件 domain 的笛卡兒積超過上限時拒絕寫入，上限在實作時決定〔共識：D250〕。寫入時只算表格自己寫的 domain；引用 Lifecycle 的條件的 domain 屬於另一個資源，讀取時加上它超過上限，就回報「檢查沒有完成」的建議性診斷，不做分析〔推得：D250、§7.2〕。~~
    - 2026-12-07 D326 之後不列舉組合，笛卡兒積的上限由方塊代數的預算取代；~~預算、上限和超過時的處理由 W-03 的設計定案〔待討論〕。~~ 超過預算時改用 solver 判斷有沒有缺口和矛盾，附一個見證；solver 也超過預算時是檢查沒有完成，已經得到的區域照列、標明不完整〔推得：D312、D326〕。預算的數值（例如工作集最多 100,000 個方塊）是實作細節，實作時量測後調整。
      - 改用 solver 時（`fallback`）照列有見證的缺口和矛盾，以及已經算完的到不了的規則；重疊、不會生效的規則和輸出值的區域沒有算完，guard 也就沒有檢查，另外列一筆 `decision_table.check_incomplete` 寫明這幾項沒有檢查。覆蓋的「通過檢查器」（§6）在 `fallback` 下照 solver 的結果算（solver 在格點上精確），solver 也超過預算（`incomplete`）時不算〔推得：D264、D312、D326〕。
  - ~~也算表格本身不一致〔推得：D250〕：`then` 的值不在輸出 domain 裡、規則沒有決定每個輸出、`infeasible[]` 的 `when` 超出 domain 或沒寫 `why`、`deny` 出現在 deny-overrides 以外、名稱或 domain 的值重複、`when` 是空陣列、沒有任何輸出。~~
    - ~~D326 之後寫入時拒絕的清單照 bedrock 的決策表格式改寫，見 §2〔待討論〕。~~ ~~2026-12-08 依 D343：照 SpecDesk 的決策表格式改寫，見 §2〔待討論〕。~~ 2026-12-09 定下，見上面「SpecDesk 的決策表格式」〔推得：D250、D343〕。
- ~~**數值條件寫成區間**〔共識：D312〕：決策表的數值條件寫成區間。完整性、重疊和缺口：每個條件獨立的區間用區間掃描；多個輸入互相組合時用 `bedrock/decision` 的 solver。沒有數值條件的表照舊用上面的有限 domain 和笛卡兒積上限（D235）。~~
  - 2026-12-07 由 D326 修訂：數值條件仍寫成區間（D312），檢查改用方塊代數，沒有數值條件的表也一樣〔共識：D326〕。
  - ~~用 solver 檢查時，unique、first、deny-overrides 三種 hit policy 怎麼對應，W-03 設計時決定，開工前提出設計給 owner 確認〔時機已定：D318〕。~~
    - 由 D326 回答：三種 hit policy 是 bedrock 決策表的原生語意，solver 只當交叉驗證和後援〔共識：D326〕。
  - 開始使用 `bedrock/decision` 之前，先完成 D315 的條件式工作（[26](../cross-cutting/26-packaging-migration.md) §9.3）〔共識：D315〕。
  - ~~決策表的格式要不要整個改用 decision 的 wire 格式，仍待討論（§9 第 16 條）〔待討論〕。~~
    - 由 D326 回答：改用 `bedrock/decision` 的決策表格式〔共識：D326〕。2026-12-08 由 D343 修訂：存 SpecDesk 的格式，分析時編譯成 `bedrock/decision` 的決策表格式〔共識：D343〕。
- **和 Lifecycle 的連結**：D232 的 condition Rule 也接受決策表，用指定的輸出值當條件事件的 guard，並檢查「發生」和「不發生」都有規則產生〔共識：D235〕。
  - 寫法〔共識：D250〕：condition Rule 的錨點指向條件事件，決策表另外寫 `guards[]`：`{ event, output, values }`。檢查器確認每個條件事件至少有一個組合產生它，也至少有一個組合不產生它。
    - `event` 在 D323 之後存事件元素的 ID；~~`guards` 在 SpecDesk 的決策表格式（D343）裡的寫法由 W-03 的設計定案〔待討論〕。~~ `guards` 留在 SpecDesk 的決策表裡，寫法見上面「SpecDesk 的決策表格式」〔推得：D323、D343、D344〕。
- **Gherkin**〔共識：D250〕：決策表的列不自動轉成 Scenario。§2 的 Gherkin 限制（沿用 spec-tool）不支援表格和 Outline；每一列是一個條件組合，不是有步驟的情境，展開成 Scenario 只會產生大量重複的步驟。交接和 MCP 直接提供表格本身。

## 9. 問題紀錄

1. ~~Gherkin 要不要支援中文關鍵字~~：內部不帶語言，匯出時選擇（D66）。
2. ~~`notes` 要不要結構化~~：維持不屬於規格。來源用 `derivedFrom` 加上 Git 歷史；實作缺口不由 specdesk 追蹤（D69，D90 修訂）。
3. ~~撰寫工具的粒度~~：一個原子的批次寫入工具，加上幾個聚焦的讀取工具（D67，見 [24 MCP](../cross-cutting/24-mcp-skills.md)）。
4. ~~Lifecycle 和決策表的診斷擋不擋 merge、擋不擋 G2~~：寫入和 merge 時都只是診斷，在交接範圍內列進 `readiness.advisory`；`define()` 的 error 擋寫入；目標不存在照 D110（D241）。2026-12-03 依 D265 修訂：診斷分成四種，已知矛盾擋 G2、不擋 merge，可以由人豁免（§7.4）。2026-12-18 D472 之後新造成的已知矛盾也擋 merge。
5. ~~G2 的測試依據覆蓋要不要承認模型衍生的路徑~~：承認，只限錨定在轉換上的 permission、invariant Rule，顯示成「衍生」；condition、data Rule 仍然要有 Scenario 或測試案例；預設不阻擋（D242）。2026-12-03 依 D264 修訂：改成「至少有一個被接受的驗證依據」，permission Rule 不再算（§6）。
6. ~~Lifecycle 的撰寫格式~~：第 1 階段直接寫 merifold 的合成加外殼，guard 寫法等重寫完 specdesk 自己的規格再考慮（D243）。2026-12-03 依 D262：專用的撰寫格式列入 backlog，當長期研究；MCP 巨集操作在 dogfood 之後評估。2026-12-07 依 D323：Lifecycle 改存 specdesk 自己的格式，分析時編譯成 Config，backlog 的專用撰寫格式拿掉（§7.2）。
7. ~~次數、重試、時間怎麼表達~~：一律用具名事件，寫進 skill（D243）。2026-12-15 由 D416、D417 修訂：上限是固定小數字、會影響之後能發生什麼的次數，可以寫成計數器 member（§7.5）。數量不固定的主體仍是 §7.5 的草案。
8. ~~「狀態 × 操作」表是否要求每格都有答案~~：不要求，沒有答案的格子是診斷（D241）。權限類的表可以寫成決策表，這時決策表是權威（D262，§8）。
9. ~~§2「刻意排除的範圍」裡的「生命週期」~~：指語意節點本身的狀態，§2 已寫明（D243）。
10. ~~錨定在 `state` 的 invariant Rule 算不算 D242 的「衍生」~~：算，那個狀態出現在衍生路徑上時（D248，修訂 D242）。2026-12-03 依 D264 修訂：改成 invariant 錨點這種驗證依據，描述成衍生路徑的證據（§6）。
11. ~~Contract 的使用時機有三處互相衝突的說法~~：統一成「OpenAPI 表達不了的外部契約，或同時適用於多個 Feature 的義務」，其他寫成 Rule（D260，§2）。
12. ~~Rule 和 Clause 要不要合併成一種節點~~：~~dogfood 之後、第 6 階段發佈之前，依 dogfood 的資料（互轉次數、分類爭議）決定（D260）。2026-12-07 改成基礎重構期間用小型對照（D268 的方法）取得證據，由 owner 依結果決定（D322）。~~ 2026-12-08 依小型對照（F-B6）決定合併：只有 Feature 和 Rule，Rule 可以帶 `constrains`（D336，§2）。
13. invariant 錨點要不要連到 merifold 的 assertion〔時機已定：D261〕：dogfood 之後決定；在那之前照 §6 描述成衍生路徑的證據。
14. ~~要不要有專用的領域定義資源~~：要，領域定義寫成名詞節點，拿掉 Rule 的 `definition` 欄位（D321，§2）。原本照 D267 在 dogfood 之後決定。
15. 資源模型要不要調整〔時機已定：D270〕：暫時維持；dogfood 期間收集統計，dogfood 之後重新評估（見 [26](../cross-cutting/26-packaging-migration.md) §3）。2026-12-07 的例外：新增名詞節點、Rule 和 Clause 各自一個檔案（D321），Rule 和 Clause 合併與否改在基礎重構期間決定（D322）；2026-12-08 決定合併（D336）。
16. ~~Verdifold 和決策表的關係~~：2026-12-07 由 D326 決定：`bedrock/decision` 是唯一的決策模型，新增決策表的格式，§8 改存這個格式，三種 hit policy 是原生語意，檢查用方塊代數。原本的紀錄：D305 定了 merifold 和 verdifold 的分工，但沒有決定 §8 的決策表要不要改用 Verdifold；在決定之前 §8 照舊（見 [26](../cross-cutting/26-packaging-migration.md) §6.2）。決策表要不要改用 D307 的新共用格式，同樣待討論（26 §8.2）。2026-12-07 依 D312 定了方向：數值區間的檢查交給 `bedrock/decision` 的 solver（§8「數值條件寫成區間」）；格式要不要整個改用 decision 的 wire 格式仍待討論。2026-12-08 由 D343 修訂：§8 存 SpecDesk 的格式，分析時編譯成 bedrock 的決策表格式。
