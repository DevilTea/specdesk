# 補格式的整體設計（草案）

[← 索引](../README.md)

- 狀態：〔草案〕。2026-12-22 依 D496 (6) 提出，全部是提案，等 owner 看過再決定；沒有改任何規範段落，也沒有寫產品程式。
- 起點：D496 要 spec 裡跟邏輯有關的內容都能建模、能檢查。[盤點](logic-inventory.md)列出 `specdesk-spec` 和三個業務領域（[電商](logic-inventory-domains/commerce.md)、[排程](logic-inventory-domains/scheduling.md)、[協作](logic-inventory-domains/collab.md)）寫不出來的規則，這份設計把缺口接成一套格式。
- 依據：main 加上建模擴充第 0–7 步（分支 `docs/d496-logic-checkable`，`e8fb89ec`）的 RFC 11、`packages/bedrock/src/expression`、`src/platform/semantic`；上一輪的[建模擴充設計](modeling-extension.md)。
- 讀法：
  - JSON 是 MCP 的 key 檢視，名詞的 `title`、`definition` 和結果的 `code`、`title` 省略不寫。
  - 「求值過」指用 prototype 實際跑過。prototype 是為這份設計寫的小程式，不是產品程式，不在版控裡（§16）。
  - 「電商 6」「排程 55」「協作 59」「自家規格 94」是盤點檔裡的編號。
  - 條數都是用盤點的代碼算的推估，只有 §17 的 20 條真的寫成 JSON 跑過。

## 0. 摘要

### 0.1 要加什麼

| # | 新的東西 | 一句話 | 補的缺口（盤點代碼） |
| --- | --- | --- | --- |
| 1 | 資料形狀（§2） | 名詞可以是一筆有欄位的資料，欄位可以不給，可以裝清單 | `shape`、`null`、`nested-list` |
| 2 | 清單的一筆有名字（§3） | 每一筆取一個代號，量詞就能巢狀，也能照順序取出一筆 | `nested-quant`、`lookup`、`order`、`select-best`、`open-set` |
| 3 | 操作的輸出和清單增減（§4） | 操作可以回傳資料、新增和移除一筆；系統自己挑的值只寫限制 | `list-edit`、`emit`、`side-effect`、`history`、`nondet` |
| 4 | 文字（§5） | 樣式、擷取、拼接、不分大小寫、比先後 | `text-op`、`case` |
| 5 | 沿 ref 走、範圍、累算（§6） | 清單多兩種來源：沿上層一直走、從幾到幾；另外可以照順序一筆一筆算下去 | `recursion`、`sequence`、`fold` |
| 6 | 日曆（§7） | 日期、時區，和時間點互相換算 | `calendar` |
| 7 | 多步（§8） | 隨時成立、好幾步的例子、兩種做法比結果、兩人同時做、外面算的值 | `flow-data`、`concurrency`、`failure`、`independence`、`engine`、`digest` |
| 0 | 證據多一層「限定大小」，證明的搜尋改良（§1.3） | 巢狀和多步大多證不到清單的上限，改成標出證到幾筆 | 上面每一項都靠它 |

### 0.2 不加什麼

- 自訂函式、遞迴、迴圈。每一種寫法都會停，清單有幾筆就算幾次（§1.4）。
- 文字的文法解析、雜湊的演算法、「最後一定會發生」、從很多種組合裡挑最好的一組、沿著樹由下往上計算（§13）。

### 0.3 補了之後

| | 現在寫得出來 | 全部做完 | 還寫不出來 |
| --- | --- | --- | --- |
| 自家規格（邏輯 Rule 683 條） | 377（55%） | 665（97%） | 18 條（§17.5） |
| 三個領域（308 條） | 184（60%） | 304（99%） | 4 條（§17.5） |

寫得出來最低只保證例子求值。能證到哪裡，每一節各自寫明。

### 0.4 主 session 的七個假設

| # | 假設 | 結論 |
| --- | --- | --- |
| 1 | 清單增減是關鍵的一塊 | **成立，要補三件事**：操作要分得出「回傳的資料」和「存下的資料」（`returns`）；新增一筆需要一個模型算不出的新編號（`choices`）；「重複送達只生效一次」光有清單增減寫不出來，要能比較「送一次」和「送兩次」（§8.3） |
| 2 | 輸出內容是有形狀的資料加文字樣板 | **一半成立**：69 條 `emit` 逐條看過，27 條要的是「剛好列出這些」，靠算出一份清單（`collect`）；固定的說明文字應該寫成欄位，只有文字本身是規格時（檔名、tag）才需要樣板 |
| 3 | 巢狀量詞、取一筆、排名、挑最好的，共用「替一筆取名字」 | **成立，但挑最好的只到一筆**：排名就是「排在前面的有幾筆」，不用另外的格式。「挑最好的一組」要列舉所有組合，不在裡面。並列時怎麼辦必須另外定（§14 第 3 題）|
| 4 | 流程加資料：檢查有沒有漏掉會改它的操作和起始狀態 | **成立，還要有限步數的展開來判斷反例是不是真的**：逐一歸納會找到「從這個狀態做一步就壞」，但那個狀態可能根本走不到 |
| 5 | 並行：拆成讀和寫兩段交錯就檢查得到漏掉的更新 | **成立，而且比預期便宜**：只看兩個操作，拿交錯的結果和先後做的結果比，作者不用另外寫主張；5 筆的清單 0.3 秒證完。前提是作者寫了這個操作會先讀後寫 |
| 6 | 遞移關係：沿 `ref` 一直走，清單有上限所以會停 | **成立，會停的理由是每一筆只走一次**，所以有循環也停得下來，還能用它查循環。多對多的圖要另外指定一份連線的清單。沿著樹由下往上計算不在裡面 |
| 7 | 時區資料的版本要固定 | **成立**：同一個時區、同一天，Node 22.14 和 22.22 算出的時間點差一小時（§7.4） |

### 0.5 一張圖

```text
名詞的型別   純量（加：日期、時區、文字樣式、有大小順序的 enum）
             record（加）── 欄位可以不給、可以裝 record 和清單
             清單（加：有順序、集合可以裝任意文字）
                │
清單從哪來   名詞│欄位│公式算出的清單（加）│沿 ref 走（加）│從幾到幾（加）
                │  每一筆取代號（加），可以巢狀
                ▼
對每一筆做   都要／有一筆／幾筆／加總（既有）   取一筆、挑出一份、接成文字、累算（加）
                │
                ▼
操作         參數 → 條件 → 結果 ─┬─ 改名詞（既有）
                                 ├─ 清單新增、移除、改幾筆（加）
                                 ├─ 回傳資料（加）
                                 └─ 系統自己挑的值（加）
                │
多步（加）   隨時成立 │ 好幾步的例子 │ 兩種做法比結果 │ 兩人同時做
```

## 1. 擴充後的整體

### 1.1 為什麼這幾個概念夠用

盤點的 26 種代碼看起來很散。逐條看過 306 條寫不完整的自家 Rule 和 124 條領域規則之後，可以歸成四個原因：

1. **資料比現在的名詞複雜**。現在的名詞只有純量和平的清單，所以「哪些欄位、哪些可以不寫、輸出包含什麼」都沒有地方放。補 `record` 和可以不給的欄位（§2）。
2. **說不出「這一筆」和「那一筆」**。現在每一筆只能讀自己的欄位，兩筆之間沒有辦法比。替每一筆取代號之後，巢狀量詞、不重複、排名、取最大的一筆都寫得出來，不用各自發明運算（§3）。
3. **操作只能改既有的值**。補新增、移除和回傳（§4）。寄信、操作紀錄、歷史都是「在一份清單新增一筆」，不需要另外的概念。
4. **一次只看一個操作**。補把操作接起來的寫法（§8）。

剩下的文字（§5）和日曆（§7）是新的型別和運算，和其他部分互不影響。沿 `ref` 走、從幾到幾（§6）只是清單的另外兩種來源，用的是同一套「對每一筆做」。

### 1.2 每個缺口的結論

| 缺口 | 結論 | 在哪裡 |
| --- | --- | --- |
| 資料形狀 | 做：`record`、巢狀清單、引用別的名詞的形狀 | §2 |
| 選填和空值 | 做：`optional`；沒給和空的分得開；沒給的值不能直接拿來算 | §2.2 |
| 輸出內容 | 做：操作的 `returns`，內容用 `record` 和 `collect` 算 | §4.1、§4.2 |
| 文字 | 做一部分：樣式、擷取、拼接、正規化。文法解析、雜湊不做 | §5、§13 |
| 不分大小寫 | 做：`lower`，比較前先轉小寫 | §5 |
| 巢狀量詞 | 做：每一筆取代號 | §3 |
| 開放值的集合 | 做：`set` 可以裝任意文字、整數或某份清單的識別值 | §3.4 |
| 從清單取一筆 | 做：`pick` | §3.2 |
| 順序和排名 | 做：清單可以宣告有順序；排名用筆數表達 | §3.3 |
| 挑最好的 | 做單獨一筆；挑一組不做 | §3.2、§13 |
| 逐筆累算 | 做：`fold` | §6.3 |
| 清單增減 | 做：`edit` 的移除、改幾筆、新增 | §4.3 |
| 產生清單 | 做：`collect` 加「從幾到幾」 | §4.2、§6.2 |
| 日曆和時區 | 做：`date`、`timeZone` 和六種運算 | §7 |
| 遞移關係 | 做：沿 `ref` 走；由下往上計算不做 | §6.1、§13 |
| 流程加資料 | 換個方式做：隨時成立的 invariant 逐一操作檢查，加上有限步數的展開；Lifecycle 照舊不放資料 | §8.1、§8.2 |
| 並行 | 做：兩個操作、讀和寫兩段 | §8.4 |
| 失敗和重試 | 換個方式做：重試是系統發動的操作，外部結果照舊 `source: "environment"`；寫到一半當機只寫成「一次做完」的假設 | §4.5、§8.4 |
| 歷史 | 換個方式做：一份紀錄清單，用 `pick` 取最近一筆 | §4.5 |
| 對外動作 | 換個方式做：一份「寄出的信」「發出的請求」清單，新增一筆就是做了一次 | §4.5 |
| 不受某件事影響 | 做：名詞寫明由外面算、只看哪些輸入 | §8.5 |
| 允許多個正確結果 | 做：結果的 `choices` 寫限制，符合的都對 | §4.4 |

### 1.3 檢查到哪一層

D496 (2) 列了四層。這份設計把「有限範圍窮舉」落實成一個明確的層級：

| 層級 | 意思 | 畫面上的句子 |
| --- | --- | --- |
| 證明 | 宣告的範圍內，所有輸入都成立 | 「證明：清單最多 20 筆的所有情況」 |
| **限定大小**（新） | 縮小範圍之後，那個範圍內所有輸入都成立 | 「限定大小：每份清單最多 3 筆時全部成立；超過 3 筆沒有查完」 |
| 抽樣 | 大量輸入沒有找到反例 | 照舊 |
| 例子 | 寫出來的例子都對 | 照舊 |

D306 最低的「結構正確」照舊，所以全部是五層。限定大小有三種做法，畫面都要寫出範圍：

- **限定筆數**：把每份清單的上限當成 1 筆證一次，再 2 筆、3 筆，直到宣告的 `maxItems` 或預算用完，記下做完的最大筆數。數值照樣是整個範圍，所以在那個筆數內是真的證明。沒有 `maxItems` 的清單現在直接放棄證明，之後也有結果。從小的做起，反例也會是最小的。
- **限定步數**：從起始狀態走 k 步內的每個狀態（§8.2）。
- **限定範圍**：輸入的組合數得完、又在上限內時，全部算一遍。涵蓋整個宣告的範圍時就是證明；只涵蓋一部分時是限定大小。日期幾乎都靠這一種（§7.3）。

**證明的搜尋要先改良**。現有的求解器遇到「或」就逐一拆，沒有先刪掉已經不可能的選項，巢狀量詞在 2 筆就用完預算。prototype 換了搜尋順序（先用上下界刪掉不可能的選項，只剩一個就直接採用，選項最少的先拆），公式、整數線性的判定和求值器都沒換，也沒有加相依套件：

| 主張 | 現有的搜尋：最多幾筆 | 改良後：最多幾筆（時間） |
| --- | --- | --- |
| 巢狀量詞換一種寫法仍然相等（三份清單） | 1 | 4（1.3 秒） |
| 巢狀量詞推出較弱的主張 | 1 | 8 以上（0.07 秒） |
| 巢狀量詞寫錯，找反例 | 2 筆的反例找不到 | 2–8 筆都找得到（0.2 秒內） |
| 取一筆：沒有人比選到的更優先 | 2 | 3（0.2 秒） |
| 增減加排名：存檔之後不超過上限 | 2 | 8 以上（1.9 秒） |
| 沿 `ref` 走：上層看得到的，子項目也看得到 | 1 | 3（2.0 秒） |
| 沿 `ref` 走寫錯，找反例（要 4 層才出現） | 找不到 | 找得到（0.2 秒） |
| 送兩次等於送一次 | 2 | 5 以上（0.1 秒） |
| 兩人同時改，寫入前比版本 | 5 以上（0.01 秒） | 5 以上（0.3 秒） |
| 名額的 invariant，逐一操作（最差的那個操作） | 2 | 5（0.5 秒） |

- 每個主張用 specdesk 預設的上限（D421：4,096 種情況）。「以上」是只試到那個筆數。條件見 §16。
- 讀法：巢狀和取一筆大約 3–4 筆，增減和多步大約 5–8 筆。宣告的上限通常是幾十到幾百筆，所以這些主張實際拿到的多半是「限定大小」，很少是「證明」。
- 有一種主張反而變慢（倒數第二列從 0.01 秒變 0.3 秒），反例的內容也可能改變。改的時候要跑完現有的證明測試，並重新量 D421、D488 的數字。

### 1.4 為什麼不會變成程式語言

- 沒有自訂函式和參數。要重用一段計算就寫成有名字的公式，公式讀的是名詞，不收參數。
- 沒有遞迴和迴圈。清單的每一種來源都有限：名詞有幾筆、沿 `ref` 每筆只走一次、從幾到幾有上限。
- `fold` 只有一個累積的值，而且一定從第一筆走到最後一筆。
- 每個運算都有固定的中文說法，畫面上不用懂 JSON（§10）。寫不出中文說法的運算就不收。

## 2. 資料形狀

### 2.1 例子

自家規格 563：每筆不可能的組合有 ID、`when` 和必填的理由 `why`。現在的名詞只有平的清單，`when` 又是一份清單，放不進去；「必填」也沒有相反的寫法。

```text
要成立，否則回「缺理由」：
  「寫入的決策表 的 不可能的組合」的每一筆 c
  都要：
    c 的 理由（沒有就空著） 符合樣式 .*\S.*
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "decisionTableFile",
    "type": { "type": "record",
      "fields": { "key": { "type": "text", "pattern": "[a-z][A-Za-z0-9]*" },
        "infeasible": { "type": "list", "identity": "id",
          "fields": { "id": { "type": "text" },
            "when": { "type": "list", "identity": "column", "fields": { "column": { "type": "text" }, "value": { "type": "text" } } },
            "why": { "type": "text", "pattern": ".*\\S.*" } }, "optional": true } } } } }
{ "kind": "noun",
  "data": { "key": "writtenTable",
    "type": { "type": "record",
      "fields": { "key": { "type": "text" },
        "infeasible": { "type": "list",
          "fields": { "when": { "type": "list", "fields": { "column": { "type": "text" }, "value": { "type": "text" } } },
            "why": { "type": "text", "optional": true } }, "optional": true } } } } }
{ "kind": "operation",
  "data": { "key": "writeDecisionTable", "params": ["writtenTable"],
    "outcomes": [{ "key": "reasonMissing", "kind": "failure", "changes": [] }, { "key": "written", "kind": "success", "changes": [] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "writeDecisionTable", "kind": "condition", "outcome": "reasonMissing",
        "predicate": "everyInfeasibleHasReason" }],
    "expression": { "predicates": { "everyInfeasibleHasReason": { "predicate": { "op": "forall",
            "list": { "noun": "writtenTable", "follow": ["infeasible"] }, "as": "c",
            "holds": { "op": "matches",
              "args": [{ "op": "coalesce", "args": [{ "field": "why", "of": "c" }, { "literal": { "type": "text", "value": "" } }] }],
              "pattern": ".*\\S.*" } } } } } } }
```

例子列：

```json
{ "values": { "writtenTable": { "key": "fee", "infeasible": [{ "when": [{ "column": "member", "value": "false" }], "why": "非會員沒有點數" }] } },
  "expect": { "outcome": "written" } }
{ "values": { "writtenTable": { "key": "fee", "infeasible": [{ "when": [{ "column": "member", "value": "false" }] }] } },
  "expect": { "outcome": "reasonMissing" } }
{ "values": { "writtenTable": { "key": "fee" } }, "expect": { "outcome": "written" } }
```

</details>

同一個形狀寫了兩個名詞，用途不同：

- `decisionTableFile` 是存下來的形狀，欄位該必填就必填。範例資料少了 `why`，或 `why` 只有空白，都是資料不一致。
- `writtenTable` 是呼叫端送來的內容，放寬成可以沒有 `why`。規則要說「少了就拒絕」，這種輸入就要造得出來；型別擋掉的值寫不進例子列。

這個分法寫進 skill：**存下的用嚴格的型別，收進來的用寬鬆的型別，條件把中間的差別寫成失敗的結果**。電商 25「宣告 `identity` 之後，違反的例子造不出來」也是同一個問題。

### 2.2 語意

**型別**

| 寫法 | 意思 |
| --- | --- |
| `{ "type": "record", "fields": { … } }` | 一筆有欄位的資料，可以當名詞的型別，也可以當欄位的型別 |
| 欄位的型別可以是 `list` | 巢狀清單 |
| 欄位的型別可以是 `{ "noun": "address" }` | 沿用另一個名詞的形狀；繞回自己是循環，B 級 |
| `"optional": true` | 可以不給，寫在名詞或欄位的型別裡 |

- 沒有列的欄位不能出現，所以「沒有 `parent` 欄位」「不另外寫單位」就是型別沒列它。
- 識別欄位不能是 `optional`；`ref` 欄位可以，最上層的資料夾就寫成沒有 `parent`。
- **巢狀清單只屬於裝著它的那一筆**：別的清單不能用 `ref` 指進去，識別值只在那一筆裡面不重複。要被別處引用、或自己有生命週期的東西，照舊寫成平的清單加 `ref`（D467 的寫法）。樹一律用平的清單加指向自己的 `ref`。

**讀取**：`{ "noun": "writtenTable", "follow": ["infeasible"] }` 往下讀欄位，和現在沿 `ref` 讀是同一種寫法；中途沒有值，結果就是沒有值。

**沒給的值**

- `isPresent` 問有沒有，`coalesce` 給替代的值，`{ "absent": true }` 是「沒有」。
- 直接拿沒給的值去比較、計算，是求不出值（`VALUE_ABSENT`），和除以零同一類。`all`、`any`、`if` 照舊短路，先問有沒有再用就不會發生（§14 第 1 題）。
- 沒給和空的不同：文字沒給、`""`、清單沒給、`[]` 是四種值。
- 比較兩筆完整的 `record` 或清單時，兩邊都沒給算相同。
- 只有一層。API 的「沒寫」「寫 null」「寫值」三種意思，用一個 enum（保留、清掉、設成）加一個 `optional` 的值表示。

**決策表**：輸入欄的來源是 `optional` 時，儲存格多一種 `{ "absent": true }`，完整性檢查會要求作者回答「沒給時怎麼辦」。

### 2.3 檢查

| 層級 | 做得到什麼 |
| --- | --- |
| 例子 | 範例資料、例子列、`effect` 算出的值合不合形狀：必填、多出的欄位、樣式、識別值重複 |
| 抽樣 | 照形狀產生資料，`optional` 有時不給，巢狀清單取 0、1 和上限筆 |
| 限定大小、證明 | 「會不會讀到沒給的值」併進既有的「求值不失敗」主張，附反例。有沒有給是一個 0/1 的變數 |

- 巢狀清單展開成「外層幾筆 × 每筆裡面幾筆」，和兩份清單的巢狀量詞同一個規模，但省掉 `ref` 的配對。沒有單獨量。
- 只說「有哪些欄位」的 Rule（盤點 `shape` 的大部分）改寫後就是名詞，不再是 Rule。它的依據是「型別加範例資料合得上」，不進測試依據覆蓋（D321）。
- 欄位之間的限制（只有 decimal 和 money 有 scale）寫成隨時成立的 invariant（§8.1），範例資料和每個操作都會檢查。

### 2.4 Workbench 怎麼呈現

名詞的型別畫成縮排的表，欄位的說明用欄位的 `title`：

```text
決策表檔案
  鍵              文字，小寫字母開頭的英數字            必填
  不可能的組合    清單                                 可以不寫
    編號          文字，同一張表裡不重複                必填
    條件          清單                                 必填，可以是空的
      欄          文字，同一筆條件裡不重複              必填
      值          文字                                 必填
    理由          文字，至少一個不是空白的字            必填
```

值不合型別時，標在那一格：「第 1 筆不可能的組合少了『理由』」。

### 2.5 錯誤和要修訂的決定

- A 級：欄位的 `key` 重複、識別欄位寫 `optional`、`ref` 指進巢狀清單的寫法。B 級：形狀循環、值不合形狀、少了必填的欄位。D 級：會讀到沒給的值（沒有反例的範圍照實標）。
- 修訂 D467 (2)「list 維持平的」（§14 第 2 題）、D487 (1)（沒給的 `ref` 不檢查）；補充 D333、D358（JSON Schema：`optional` 不列進 `required`，巢狀照 `object`、`array`）、D485（`optional` 也要相同）、D326（儲存格多「沒有」）。

## 3. 清單的一筆有名字

### 3.1 例子：巢狀量詞

協作 59：改到有 code owner 的檔案時，每個這樣的檔案都要有任一位 owner 核准。現在 `exists` 不能放在 `forall` 裡（D487 (2)），只能在檔案上加一個「已有 owner 核准」的 boolean，由例子列手填，最容易錯的配對沒有檢查到。

```text
要成立，否則回「缺 owner 核准」：
  「改到的檔案」的每一筆 file
  只看：
    有一筆「code owner」 o：
      o 的 檔案 是 file 的 路徑
  都要：
    有一筆「code owner」 o：
      o 的 檔案 是 file 的 路徑
      有一筆「核准」 a：
        a 的 人 是 o 的 人
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "changedFiles", "type": { "type": "list", "identity": "path", "maxItems": 300, "fields": { "path": { "type": "text" } } } } }
{ "kind": "noun",
  "data": { "key": "codeOwners",
    "type": { "type": "list", "maxItems": 300, "fields": { "file": { "type": "ref", "list": "changedFiles" }, "user": { "type": "text" } } } } }
{ "kind": "noun",
  "data": { "key": "approvals", "type": { "type": "list", "identity": "user", "maxItems": 50, "fields": { "user": { "type": "text" } } } } }
{ "kind": "operation",
  "data": { "key": "mergePullRequest",
    "outcomes": [{ "key": "ownerApprovalMissing", "kind": "failure", "changes": [] }, { "key": "merged", "kind": "success", "changes": [] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "mergePullRequest", "kind": "condition", "outcome": "ownerApprovalMissing",
        "predicate": "everyOwnedFileApproved" }],
    "expression": { "predicates": { "everyOwnedFileApproved": { "predicate": { "op": "forall", "list": "changedFiles", "as": "file",
            "where": { "op": "exists", "list": "codeOwners", "as": "o",
              "holds": { "op": "eq", "args": [{ "field": "file", "of": "o" }, { "field": "path", "of": "file" }] } },
            "holds": { "op": "exists", "list": "codeOwners", "as": "o",
              "holds": { "op": "all",
                "args": [{ "op": "eq", "args": [{ "field": "file", "of": "o" }, { "field": "path", "of": "file" }] },
                  { "op": "exists", "list": "approvals", "as": "a",
                    "holds": { "op": "eq", "args": [{ "field": "user", "of": "a" }, { "field": "user", "of": "o" }] } }] } } } } } } } }
```

例子列：

```json
{ "values": { "changedFiles": [{ "path": "web/a.ts" }, { "path": "pay/b.ts" }, { "path": "README" }],
    "codeOwners": [{ "file": "web/a.ts", "user": "ann" }, { "file": "pay/b.ts", "user": "bo" }], "approvals": [{ "user": "ann" }] },
  "expect": { "outcome": "ownerApprovalMissing" } }
{ "values": { "changedFiles": [{ "path": "web/a.ts" }, { "path": "pay/b.ts" }],
    "codeOwners": [{ "file": "web/a.ts", "user": "ann" }, { "file": "pay/b.ts", "user": "cy" }, { "file": "pay/b.ts", "user": "ann" }],
    "approvals": [{ "user": "ann" }] }, "expect": { "outcome": "merged" } }
```

</details>

第一列抓得到「只要有任何一位 code owner 核准」的寫法：前端的 owner 核准了，付款的檔案沒有人核准，結果要是缺核准。

- `as` 替這一筆取代號，`of` 說讀的是哪一筆。沒有巢狀時照舊可以不寫，`{ "field": "quantity" }` 讀最裡面那一筆。
- 每一種逐筆的運算都能放在別的裡面，`where`、`holds`、`of`、`orderBy` 都可以。`forall`、`exists` 也可以寫 `where`。
- 代號在同一條巢狀裡不能重複。

不重複的寫法是「和它一樣的只有一筆」：對每一筆 a，數和 a 的 `key` 相同的筆數，要等於 1（自家規格 94，§17）。

### 3.2 例子：取一筆

排程 55：有空的主持人裡優先度最高的先，相同時選最久沒被預約的。現在只能把選到的人的優先度當輸入，檢查沒有人比他更該被選；操作算不出該選誰。

```text
要成立，否則回「沒有人有空」：
  有一筆「主持人」 h：
    h 的 有空 是「是」
結果是「已分派」時：
  分派的主持人 變成
    從「主持人」取一筆 h
    只看：h 的 有空 是「是」
    順序：① h 的 優先度，大的先　② h 的 上次被預約（沒有時用 1970-01-01T00:00:00Z），小的先
    用它的：h 的 名稱
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "hosts",
    "type": { "type": "list", "identity": "name", "maxItems": 50,
      "fields": { "name": { "type": "text" }, "available": { "type": "boolean" }, "priority": { "type": "integer" },
        "lastBookedAt": { "type": "instant", "optional": true } } } } }
{ "kind": "noun", "data": { "key": "assignedHost", "type": { "type": "text", "optional": true } } }
{ "kind": "operation",
  "data": { "key": "bookSlot",
    "outcomes": [{ "key": "noHost", "kind": "failure", "changes": [] }, { "key": "booked", "kind": "success", "changes": ["assignedHost"] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "bookSlot", "kind": "condition", "outcome": "noHost", "predicate": "someoneAvailable" },
      { "operationId": "bookSlot", "kind": "effect", "outcome": "booked" }],
    "expression": { "predicates": { "someoneAvailable": { "predicate": { "op": "exists", "list": "hosts", "as": "h",
            "holds": { "field": "available", "of": "h" } } } },
      "effects": [{ "outcome": "booked",
          "set": { "assignedHost": { "op": "pick", "list": "hosts", "as": "h", "where": { "field": "available", "of": "h" },
              "orderBy": [{ "by": { "field": "priority", "of": "h" }, "direction": "desc" },
                { "by": { "op": "coalesce",
                    "args": [{ "field": "lastBookedAt", "of": "h" }, { "literal": { "type": "instant", "value": "1970-01-01T00:00:00Z" } }] } }],
              "of": { "field": "name", "of": "h" } } } }] } } }
```

例子列：

```json
{ "values": { "hosts": [{ "name": "Ann", "available": true, "priority": "2", "lastBookedAt": "2026-03-02T00:00:00Z" },
      { "name": "Bo", "available": true, "priority": "2", "lastBookedAt": "2026-03-01T00:00:00Z" },
      { "name": "Cy", "available": false, "priority": "3" }] }, "expect": { "outcome": "booked", "after.assignedHost": "Bo" } }
{ "values": { "hosts": [{ "name": "Cy", "available": false, "priority": "3" }] }, "expect": { "outcome": "noHost" } }
```

</details>

- `pick` 先照 `where` 篩，再照 `orderBy` 排，取第一筆，算 `of`。`orderBy` 必填，可以有好幾個，`direction` 預設由小到大。
- **一筆都沒有**時結果是「沒有」，所以公式的型別要 `optional`，或用 `coalesce`。
- **並列第一**時求不出值（`PICK_TIE`），除非並列的每一筆算出的 `of` 都相同。上面的例子就有這個漏洞：兩個人優先度、上次預約時間都相同時沒有說選誰。工具自動檢查會不會並列，找到就列出那兩筆，作者要加排序，或改成「哪一個都對」（§4.4）。排程 58「最久沒被預約的不只一人時隨機選一人」正好是文件對這個漏洞的回答（§14 第 3 題）。
- 排序的值沒給時求不出值，要先 `coalesce`。

### 3.3 順序和排名

- 清單預設沒有順序，現在的運算都和順序無關。順序有意義的清單宣告 `"ordered": true`，每一筆才有 `{ "position": "line" }`，從 1 起算。沒有順序的清單讀位置是 B 級。
- 「第一筆符合的」是 `pick` 照位置排。「下一筆」是位置多 1 的那一筆。「依位置配對」是兩份清單的位置相等。
- 「前 N 名」「只留最新的 N 筆」是排在它前面的筆數小於 N（協作 84，§4.3）。
- **有大小順序的 enum**：enum 可以宣告 `"ordered": true`，照 `values` 的順序由小到大，才能比大小、取最大、拿來排序。角色、通知等級、嚴重度都是這種。D375 的規則不變：不同 enum 仍然不能比。

### 3.4 裝任意值的集合

`set` 的 `of` 除了 enum 名詞，還可以是 `text`、`integer` 或 `{ "type": "ref", "list": "tags" }`。運算照舊（`contains`、`subset`、`union` 等）。編譯成只有一個識別欄位的清單，`subset` 就是巢狀量詞，所以不用新的證明方法，代價也和巢狀量詞相同；enum 的集合照舊用每個值一個 0/1。

### 3.5 檢查

| 層級 | 做得到什麼 |
| --- | --- |
| 例子 | 都做得到。每一筆的比較結果都留著，畫面標出哪一筆不成立 |
| 抽樣 | 都做得到；偏向空清單、並列、剛好在第 N 名 |
| 限定大小 | 巢狀量詞大約 4 筆、`pick` 大約 3 筆、排名加增減 8 筆以上（§1.3） |
| 證明 | 只有宣告的 `maxItems` 在上面的筆數內時 |

自動推出的主張多兩個：`pick` 會不會並列、會不會一筆都沒有而型別又不是 `optional`。例子太弱的檢查（mutant）多四種：`forall` 換成 `exists`、拿掉一個排序、排序反向、拿掉 `where`。

編碼：識別值只比相等時，證明時換成「第幾筆」（拿識別值排序時不能換，照文字的先後處理，§5.3）；`pick` 每一筆一個 0/1 表示是不是它，被選到的那筆要不晚於每一筆。

### 3.6 Workbench 怎麼呈現

見 §10 的完整示範。

### 3.7 錯誤和要修訂的決定

- A 級：代號重複、`of` 用了不存在的代號、`pick` 沒有 `orderBy`、同一條巢狀裡沒有取代號而分不出是哪一筆。B 級：沒有順序的清單讀位置、沒有宣告順序的 enum 比大小。D 級：會並列、會取不到。
- 修訂 D487 (2)（量詞可以巢狀）、D466（`of` 不只 enum 名詞）；補充 D467 (3)、D375、D313。

## 4. 操作的輸出和清單增減

### 4.1 回傳的資料：`returns`

結果多一個欄位 `returns`，列出這個結果交給呼叫端的名詞，和 `params` 對稱：`params` 是每次呼叫帶進來的，`returns` 是每次呼叫帶出去的。值照樣寫在 `effect` 的 `set`。

自家規格 427：檢查用完上限時，訊息寫出設定的名稱和現在的值；`eventPath` 重放另外寫明它用的是設定的 1/4。

```text
可用的工作量 ＝ 如果 檢查種類 是 REPLAY：工作量上限 ÷ 4（取整數）；否則：工作量上限
要成立，否則回「沒有查完」：
  需要的工作量 小於或等於 可用的工作量
結果是「沒有查完」時：
  檢查回報 變成：{ 設定名稱：「SPECDESK_LIFECYCLE_WORK_LIMIT」；現在的值：工作量上限；用設定的幾分之幾：如果 檢查種類 是 REPLAY：「1/4」；否則：沒有 }
結果是「查完」時：
  檢查回報 變成：{  }
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun", "data": { "key": "workLimit", "type": { "type": "integer", "min": "10000" } } }
{ "kind": "noun", "data": { "key": "workNeeded", "type": { "type": "integer", "min": "0" } } }
{ "kind": "noun", "data": { "key": "checkKind", "type": { "type": "enum", "values": ["ASSERTION", "REPLAY"] } } }
{ "kind": "noun",
  "data": { "key": "checkReport",
    "type": { "type": "record",
      "fields": { "setting": { "type": "text", "optional": true }, "currentValue": { "type": "integer", "optional": true },
        "share": { "type": "text", "optional": true } } } } }
{ "kind": "operation",
  "data": { "key": "runLifecycleCheck", "params": ["checkKind"],
    "outcomes": [{ "key": "notFinished", "kind": "failure", "changes": [], "returns": ["checkReport"] },
      { "key": "finished", "kind": "success", "changes": [], "returns": ["checkReport"] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "runLifecycleCheck", "kind": "condition", "outcome": "notFinished", "predicate": "workWithinLimit" },
      { "operationId": "runLifecycleCheck", "kind": "effect", "outcome": "notFinished" },
      { "operationId": "runLifecycleCheck", "kind": "effect", "outcome": "finished" }],
    "expression": { "formulas": { "usableWork": { "type": { "type": "integer" },
          "expression": { "op": "if",
            "condition": { "op": "eq", "args": [{ "noun": "checkKind" }, { "literal": { "type": "enum", "value": "REPLAY" } }] },
            "then": { "op": "div", "args": [{ "noun": "workLimit" }, { "literal": { "type": "integer", "value": "4" } }], "scale": 0,
              "rounding": "floor" }, "else": { "noun": "workLimit" } } } },
      "predicates": { "workWithinLimit": { "predicate": { "op": "lte", "args": [{ "noun": "workNeeded" }, { "formula": "usableWork" }] } } },
      "effects": [{ "outcome": "notFinished",
          "set": { "checkReport": { "record": { "setting": { "literal": { "type": "text", "value": "SPECDESK_LIFECYCLE_WORK_LIMIT" } },
                "currentValue": { "noun": "workLimit" },
                "share": { "op": "if",
                  "condition": { "op": "eq", "args": [{ "noun": "checkKind" }, { "literal": { "type": "enum", "value": "REPLAY" } }] },
                  "then": { "literal": { "type": "text", "value": "1/4" } }, "else": { "absent": true } } } } } },
        { "outcome": "finished", "set": { "checkReport": { "record": {} } } }] } } }
```

例子列：

```json
{ "values": { "workLimit": "4000000", "workNeeded": "1000001", "checkKind": "REPLAY" },
  "expect": { "outcome": "notFinished",
    "after.checkReport": { "setting": "SPECDESK_LIFECYCLE_WORK_LIMIT", "currentValue": "4000000", "share": "1/4" } } }
{ "values": { "workLimit": "4000000", "workNeeded": "4000001", "checkKind": "ASSERTION" },
  "expect": { "outcome": "notFinished", "after.checkReport": { "setting": "SPECDESK_LIFECYCLE_WORK_LIMIT", "currentValue": "4000000" } } }
```

</details>

訊息要包含的東西寫成欄位，不寫成一整句話。句子怎麼說交給字典（D470），i18n 的變數就是這些欄位；「有沒有寫出現在的值」就檢查得到。

和放進 `changes` 的差別：`returns` 的名詞做完就沒有了，不算平台的狀態，所以不參與「沒列的維持原值」、不進多步的狀態，API operation 把它對到 response 的內容（D463 (5)）。同一個名詞不能同時在 `changes` 和 `returns`。

### 4.2 算出一份清單：`collect`、`concat`

公式的型別可以是清單或 `record`。`collect` 從一份清單挑幾筆，可以排序、取前幾筆、改寫每一筆的欄位；`concat` 把幾份接起來。

- 「剛好列出這些」就是輸出的清單等於 `collect` 的結果：多列、少列都不符。盤點的 `emit` 有 27 條是這一種，例如「讀取和交接預設排除算已刪除的 Rule」。
- 寫了 `orderBy` 或來源有順序時，結果有順序；並列的幾筆順序不定，列成資訊。寫了「取前幾筆」而並列落在邊界上時，拿到哪幾筆就不一定，和 `pick` 並列一樣求不出值。
- 算出的筆數超過公式宣告的 `maxItems`，是既有的「結果超出宣告的範圍」（C 級）。
- 比較兩份清單：有順序的照順序比，沒有順序的只看內容。現在例子列的 `after` 清單一律照順序比，要一起改。
- 運算式裡逐筆的運算可以直接用公式當來源：`{ "formula": "definitionsAfter" }`。

### 4.3 改清單：`edit`

協作 84：文件庫設 500 版時，存新版就刪掉最舊的。現在 `effect` 只能用 `map` 改既有的筆，只能寫成版本數 `min(版本數 + 1, 500)`，刪錯版本時數字照樣正確。

```text
結果是「已存檔」時，系統自己挑「新版本的編號」，挑哪一個都對，只要：
  沒有任何一筆「版本」 v 符合：
    v 的 編號 是 新版本的編號
結果是「已存檔」時：
  「版本」移除符合下面條件的每一筆 old
    甲 大於或等於 版本上限 － 1
      甲：
        「版本」有幾筆 newer
        只看：newer 的 存檔時間 大於 old 的 存檔時間
  「版本」新增一筆：編號 新版本的編號、存檔時間 現在
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "versions",
    "type": { "type": "list", "identity": "id", "maxItems": 500, "fields": { "id": { "type": "text" }, "savedAt": { "type": "instant" } } } } }
{ "kind": "noun", "data": { "key": "versionLimit", "type": { "type": "integer", "min": "1", "max": "500" } } }
{ "kind": "noun", "data": { "key": "newVersionId", "type": { "type": "text" } } }
{ "kind": "noun", "data": { "key": "now", "type": { "type": "instant" } } }
{ "kind": "operation",
  "data": { "key": "saveVersion", "params": ["now"],
    "outcomes": [{ "key": "saved", "kind": "success", "changes": ["versions"],
        "choices": [{ "noun": "newVersionId",
            "where": { "op": "not",
              "args": [{ "op": "exists", "list": "versions", "as": "v",
                  "holds": { "op": "eq", "args": [{ "field": "id", "of": "v" }, { "noun": "newVersionId" }] } }] } }] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "saveVersion", "kind": "effect", "outcome": "saved" }],
    "expression": { "effects": [{ "outcome": "saved",
          "set": { "versions": { "edit": { "remove": { "as": "old",
                  "where": { "op": "gte",
                    "args": [{ "op": "count", "list": "versions", "as": "newer",
                        "where": { "op": "gt", "args": [{ "field": "savedAt", "of": "newer" }, { "field": "savedAt", "of": "old" }] } },
                      { "op": "sub", "args": [{ "noun": "versionLimit" }, { "literal": { "type": "integer", "value": "1" } }] }] } },
                "add": [{ "record": { "id": { "noun": "newVersionId" }, "savedAt": { "noun": "now" } } }] } } } }] } } }
```

例子列：

```json
{ "values": { "versions": [{ "id": "a", "savedAt": "2026-01-01T00:00:00Z" }, { "id": "b", "savedAt": "2026-01-02T00:00:00Z" },
      { "id": "c", "savedAt": "2026-01-03T00:00:00Z" }], "versionLimit": "3", "newVersionId": "d", "now": "2026-01-04T00:00:00Z" },
  "expect": { "outcome": "saved",
    "after.versions": [{ "id": "b", "savedAt": "2026-01-02T00:00:00Z" }, { "id": "c", "savedAt": "2026-01-03T00:00:00Z" },
      { "id": "d", "savedAt": "2026-01-04T00:00:00Z" }] } }
```

</details>

`edit` 有三個部分，都選填，至少寫一個：

| 部分 | 寫法 | 意思 |
| --- | --- | --- |
| `remove` | `{ as, where }` | 移除符合的每一筆；沒有 `where` 是清空 |
| `change` | `{ as, where, set }` | 改符合的每一筆；沒列的欄位照抄。現在的 `map` 是沒有 `where` 的 `change`，照舊可以寫 |
| `add` | 幾個 `{ "record": … }` 或 `collect` | 接在最後面 |

- 三個部分都讀操作之前的值，先移除、再改、再新增。
- 沒有列到的筆不變，這是格式本身的意思，不用另外寫。
- 結果要合型別：超過 `maxItems`、識別值重複、別的清單的 `ref` 指到被移除的那一筆，都是既有的「`effect` 算出的值超出範圍」（C 級，`example.effect_out_of_range`）。刪資料夾忘了處理底下的檔案，會在這裡找到。
- 單一筆的 `record` 名詞用 `{ "edit": { "change": { "set": … } } }` 改幾個欄位；也可以整筆重寫。
- 同一個結果有好幾個 `effect` 改同一份清單（D495 (2)）：移除取聯集，新增接在一起，改的部分照舊以欄位為單位比。一個移除、另一個改同一筆，是結論衝突（C 級）。

### 4.4 系統自己挑的值：`choices`

有些結果模型算不出來，也不該算：新的編號、隨機選的人、排序鍵。規格能說的只有「要符合什麼」。結果的 `choices` 列出這種名詞和限制。

排程 58：最久沒被預約的不只一人時，隨機選一人。現在同一組輸入只能有一個正確結果。

```text
結果是「已分派」時，系統自己挑「選到的主持人」，挑哪一個都對，只要：
  有一筆「主持人」 h：
    h 的 名稱 是 選到的主持人
    h 的 有空 是「是」
    「主持人」的每一筆 other
    只看：
      other 的 有空 是「是」
    都要：
      h 的 被預約次數 小於或等於 other 的 被預約次數
結果是「已分派」時：
  分派的主持人 變成：選到的主持人
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "hosts",
    "type": { "type": "list", "identity": "name", "maxItems": 50,
      "fields": { "name": { "type": "text" }, "available": { "type": "boolean" }, "bookedCount": { "type": "integer", "min": "0" } } } } }
{ "kind": "noun", "data": { "key": "chosenHost", "type": { "type": "text" } } }
{ "kind": "noun", "data": { "key": "assignedHost", "type": { "type": "text", "optional": true } } }
{ "kind": "operation",
  "data": { "key": "bookRoundRobin",
    "outcomes": [{ "key": "booked", "kind": "success", "changes": ["assignedHost"],
        "choices": [{ "noun": "chosenHost",
            "where": { "op": "exists", "list": "hosts", "as": "h",
              "holds": { "op": "all",
                "args": [{ "op": "eq", "args": [{ "field": "name", "of": "h" }, { "noun": "chosenHost" }] }, { "field": "available", "of": "h" },
                  { "op": "forall", "list": "hosts", "as": "other", "where": { "field": "available", "of": "other" },
                    "holds": { "op": "lte", "args": [{ "field": "bookedCount", "of": "h" }, { "field": "bookedCount", "of": "other" }] } }] } } }] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "bookRoundRobin", "kind": "effect", "outcome": "booked" }],
    "expression": { "effects": [{ "outcome": "booked", "set": { "assignedHost": { "noun": "chosenHost" } } }] } } }
```

例子列：

```json
{ "values": { "hosts": [{ "name": "Ann", "available": true, "bookedCount": "1" }, { "name": "Bo", "available": true, "bookedCount": "1" },
      { "name": "Cy", "available": true, "bookedCount": "4" }], "chosenHost": "Ann" },
  "expect": { "outcome": "booked", "after.assignedHost": "Ann" } }
{ "values": { "hosts": [{ "name": "Ann", "available": true, "bookedCount": "1" }, { "name": "Bo", "available": true, "bookedCount": "1" },
      { "name": "Cy", "available": true, "bookedCount": "4" }], "chosenHost": "Bo" }, "expect": { "outcome": "booked", "after.assignedHost": "Bo" } }
{ "values": { "hosts": [{ "name": "Ann", "available": true, "bookedCount": "1" }, { "name": "Cy", "available": true, "bookedCount": "4" }],
    "chosenHost": "Cy" } }   ← 不符合限制，是例子列不符
```

</details>

- 例子列把實際挑到的值寫在輸入欄。符合限制就照它往下算，不符合是例子列不符（C 級）。同一組輸入寫 Ann 和寫 Bo 兩列都通過，寫 Cy 不通過。
- 證明和抽樣把它當成任意一個符合限制的值，所以證出來的主張對每一種挑法都成立。
- 限制一個值都挑不到時，操作做不下去。工具在抽樣和有限步數裡檢查，找到就列出那組輸入（D 級）。要證明「一定挑得到」需要另一種推理，不做。
- 新增一筆需要的新編號也這樣寫：限制是「現有的每一筆都不是它」。

### 4.5 不用新概念就寫得出來的

- **寄信、呼叫別的系統**：名詞 `sentEmails` 是一份清單，寄出就是新增一筆。條件不成立時不列進 `changes`，就是沒有寄。「不執行上傳的程式碼」就是任何結果的 `changes` 都沒有「執行過的程式碼」。
- **操作紀錄和歷史**：同樣是新增一筆。「上次收費的價格」用 `pick` 取最近一筆。
- **逾時、每天清理、重試**：寫成操作，加選填的 `initiator`（`user`、`service`、`environment`，沿用 Lifecycle 事件的詞）。`user` 以外的操作，畫面寫「系統自動執行」，UI 覆蓋不要求有畫面。環境事件照舊不能改資料；到期要改資料時，改寫成系統發動的操作去觸發事件。
- **重試的間隔**：把「下一次重試時間」和次數存成名詞，每次重試的 `effect` 算下一個。

### 4.6 檢查

| 層級 | 做得到什麼 |
| --- | --- |
| 例子 | 結果、`after`、`returns` 逐筆比對，畫面列出多了哪一筆、少了哪一筆 |
| 抽樣 | 都做得到，包含「移除之後 `ref` 還在不在」 |
| 限定大小 | 清單增減加 invariant 在 5–8 筆之間（§1.3） |
| 證明 | 同上，宣告的上限夠小時 |

自動推出的主張多三個：做完之後值還在型別的範圍內、`ref` 都還指得到、`choices` 挑得到（只到抽樣）。編碼：移除是把「這一筆在不在」改成 0，新增是多一筆，沒有新的方法。

### 4.7 Workbench 怎麼呈現

規則的文字見 §4.3（協作 84）。例子列畫成前後對照：

```text
例子：上限 3 版，已經有 3 版時再存一版                     ✔ 通過

  版本（之前）              版本（之後）
  a  1 月 1 日       →      移除   甲 = 2，2 ≥ 3 − 1
  b  1 月 2 日       →      b  1 月 2 日
  c  1 月 3 日       →      c  1 月 3 日
                     →      d  1 月 4 日    新增
```

### 4.8 錯誤和要修訂的決定

- A 級：`edit` 三個部分都沒寫、同一個名詞同時在 `changes` 和 `returns`、`choices` 的名詞在 `changes` 裡。B 級：`edit` 改的不是清單、新增的一筆少了必填的欄位。C 級：移除和修改衝突、`ref` 指到被移除的一筆、挑的值不符合限制。D 級：`choices` 挑不到、`returns` 的名詞沒有 `effect`（和 `changes` 一樣是「已表達、模型不可驗」）。
- 修訂 D463 (1)（結果多 `returns`、`choices`，操作多 `initiator`）、(2)（`effect` 的形狀）、D361 和 D486 (1)（`followUp` 也收 `edit`）、D495 (2)；補充 D464 (1)、D489、D490 (2)（`after` 也讀 `returns`）、D312（公式的型別可以是清單和 `record`）。

## 5. 文字

### 5.1 例子

協作 72：衝突檔名由原檔名、日期、時間、修改者和副檔名組成。現在的 `text` 只能比相同（D467 (1)），拼接、擷取和日期的寫法都沒有。

```text
衝突檔名 ＝ ［原檔名 的主檔名］「.sync-conflict-」［衝突時間 在 裝置時區 的日期，寫成 yyyyMMdd］「-」［衝突時間 在 裝置時區 的時刻，寫成 HHmmss］「-」［修改者］［原檔名 的副檔名（沒有就空著）］
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun", "data": { "key": "fileName", "type": { "type": "text" } } }
{ "kind": "noun", "data": { "key": "conflictAt", "type": { "type": "instant" } } }
{ "kind": "noun", "data": { "key": "deviceZone", "type": { "type": "timeZone" } } }
{ "kind": "noun", "data": { "key": "modifiedBy", "type": { "type": "text" } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "conflictFileName": { "type": { "type": "text" },
          "expression": { "op": "text",
            "parts": [{ "op": "capture", "arg": { "noun": "fileName" }, "pattern": "(?<stem>.+?)(?:\\.[^./]+)?", "group": "stem" },
              ".sync-conflict-",
              { "op": "format", "arg": { "op": "toLocal", "arg": { "noun": "conflictAt" }, "zone": { "noun": "deviceZone" }, "part": "date" },
                "pattern": "yyyyMMdd" }, "-",
              { "op": "format", "arg": { "op": "toLocal", "arg": { "noun": "conflictAt" }, "zone": { "noun": "deviceZone" }, "part": "time" },
                "pattern": "HHmmss" }, "-", { "noun": "modifiedBy" },
              { "op": "coalesce",
                "args": [{ "op": "capture", "arg": { "noun": "fileName" }, "pattern": ".+?(?<ext>\\.[^./]+)", "group": "ext" },
                  { "literal": { "type": "text", "value": "" } }] }] } } } } } }
```

例子列：

```json
{ "values": { "fileName": "notes.txt", "conflictAt": "2026-03-05T06:30:09Z", "deviceZone": "Asia/Taipei", "modifiedBy": "K3XQZ2A" },
  "expect": { "conflictFileName": "notes.sync-conflict-20260305-143009-K3XQZ2A.txt" } }
{ "values": { "fileName": "Makefile", "conflictAt": "2026-03-05T06:30:09Z", "deviceZone": "Asia/Taipei", "modifiedBy": "K3XQZ2A" },
  "expect": { "conflictFileName": "Makefile.sync-conflict-20260305-143009-K3XQZ2A" } }
```

</details>

### 5.2 運算

| 運算 | 意思 | 細節 |
| --- | --- | --- |
| `matches` | 整段文字符合樣式 | 型別也可以寫 `pattern`，意思相同 |
| `capture` | 取出樣式裡命名的一段 | 不符合時是「沒有」，要接 `coalesce` 或 `isPresent` |
| `text` | 把固定文字和值接起來 | 值寫成正規形式：數值照 D369，日期 `2026-03-05`；不加千分位，不看語系 |
| `format` | 日期、時刻、整數寫成固定位數 | 只收 `yyyy`、`MM`、`dd`、`HH`、`mm`、`ss` 和整數的最少位數 |
| `join` | 把清單的每一筆接成一段文字，中間放分隔文字 | 清單要有順序，或寫 `orderBy` |
| `lower` | 轉小寫再比 | `letters` 必填：`ascii`（D341 的規則）或 `unicode` |
| `normalize` | NFC 或 NFKC | |
| `length` | 幾個字元 | 算 Unicode 碼位（D484 (3)） |
| `glob` | 萬用字元比對，樣式是資料 | `*`、`**`、`?`；可以指定分隔字元，`*` 不跨過它。分支規則、email 萬用字元、CODEOWNERS 用這個 |
| `lt`、`gt` 等 | 照碼位的先後 | 「相同時依 ID 排」用得到 |

- 樣式是正規表示式的一個子集：字元類別、重複、選擇、命名的一段。不收往前看、往後看和反向引用，所以比對的時間和文字長度成正比，不會卡住服務。
- `matches`、`capture` 的樣式是寫死在規格裡的；樣式本身是使用者的資料時用 `glob`。
- 給人看的訊息不要用 `text` 拼，寫成欄位交給字典（§4.1）。`text` 用在文字本身就是規格的地方：檔名、tag、對外的識別字串。

### 5.3 檢查

| 層級 | 做得到什麼 |
| --- | --- |
| 例子 | 都做得到。畫面顯示哪一段取到什麼 |
| 抽樣 | 從樣式反過來產生符合和差一個字的文字；大小寫不同的同一個字 |
| 限定大小、證明 | 只推得出「同一段文字、同一個樣式，結果相同」「轉小寫再轉一次不變」。樣式之間的關係（符合甲就符合乙）不推 |

證明時每個「文字變數 × 樣式」是一個自由的 0/1，所以證出來的一定對，找到的反例要用求值器確認；湊不出實際的文字時照舊是「沒有確認」。

### 5.4 呈現、錯誤和要修訂的決定

樣式旁邊一定附說明文字和例子，由工具產生：「小寫字母開頭的英數字。符合：`orderId`；不符合：`OrderId`、`order-id`」。常見的樣式（一行文字、camelCase、小寫 UUIDv7、https 連結）做成 skill 裡的範本，不做成格式。拼接畫成一格一格：

```text
notes │ .sync-conflict- │ 20260305 │ - │ 143009 │ - │ K3XQZ2A │ .txt
主檔名   固定文字          日期         固定  時刻     固定  修改者     副檔名
```

- A 級：樣式寫法不對、用了不收的語法、`capture` 指到樣式裡沒有的名字。B 級：`join` 的清單沒有順序。D 級：取不到又沒有處理。
- 修訂 D467 (1)（`text` 不再只能比相同）、D484（`in` 以外的比較）；補充 D341、D369、D470。

## 6. 沿 ref 走、範圍、累算

清單的來源多兩種，逐筆的運算多一種。前兩種寫在 `list` 的位置，`forall`、`exists`、`count`、`sum`、`pick`、`collect` 全部可以用。

### 6.1 沿 `ref` 一直走：`walk`

協作 1：子項目的有效權限包含它所有上層資料夾給的權限。現在 `follow` 要把走幾步寫死，最上層又沒有上層可以填。

```text
有效角色
  從「授權」取一筆 g
  只看：
    g 的 人 是 看的人
    從 打開的資料夾 開始沿「上層」一直走，有一筆 above：
      above 的 編號 是 g 的 資料夾
  順序：g 的 角色，大的先
  用它的：g 的 角色
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "folders",
    "type": { "type": "list", "identity": "id", "maxItems": 200,
      "fields": { "id": { "type": "text" }, "parent": { "type": "ref", "list": "folders", "optional": true } } } } }
{ "kind": "noun",
  "data": { "key": "grants",
    "type": { "type": "list", "maxItems": 200,
      "fields": { "folder": { "type": "ref", "list": "folders" }, "user": { "type": "text" },
        "role": { "type": "enum", "values": ["READER", "WRITER", "OWNER"], "ordered": true } } } } }
{ "kind": "noun", "data": { "key": "openedFolder", "type": { "type": "text" } } }
{ "kind": "noun", "data": { "key": "viewer", "type": { "type": "text" } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "effectiveRole": { "type": { "type": "enum", "values": ["READER", "WRITER", "OWNER"], "ordered": true,
            "optional": true },
          "expression": { "op": "pick", "list": "grants", "as": "g",
            "where": { "op": "all",
              "args": [{ "op": "eq", "args": [{ "field": "user", "of": "g" }, { "noun": "viewer" }] },
                { "op": "exists", "list": { "walk": { "list": "folders", "to": "parent" }, "start": { "noun": "openedFolder" } }, "as": "above",
                  "holds": { "op": "eq", "args": [{ "field": "id", "of": "above" }, { "field": "folder", "of": "g" }] } }] },
            "orderBy": [{ "by": { "field": "role", "of": "g" }, "direction": "desc" }], "of": { "field": "role", "of": "g" } } } } } } }
```

例子列：

```json
{ "values": { "folders": [{ "id": "root" }, { "id": "team", "parent": "root" }, { "id": "plan", "parent": "team" }],
    "grants": [{ "folder": "root", "user": "ann", "role": "WRITER" }, { "folder": "plan", "user": "ann", "role": "READER" }], "openedFolder": "plan",
    "viewer": "ann" }, "expect": { "effectiveRole": "WRITER" } }
{ "values": { "folders": [{ "id": "root" }, { "id": "team", "parent": "root" }], "grants": [], "openedFolder": "team", "viewer": "ann" },
  "expect": { "effectiveRole": null } }
```

</details>

- `walk` 從 `start` 那一筆開始，沿 `to` 欄位走到沒有為止。`start` 那一筆也算在內；`start` 沒有值時是空的。「所有上層、不含自己」就從 `parent` 開始走。
- **每一筆只走一次**，所以有循環也會停。「會不會繞回自己」是「從它的上層走，走得到它自己」（自家規格 404）。
- 結果有順序，`position` 是走到它要幾步，起點是 1。「往上找第一個不是 Global 的設定」是 `pick` 照位置取第一筆符合的。
- 「所有子孫」反過來寫：往上走得到它的每一筆。
- **一個節點連到好幾個**（公式的依賴、狀態圖）時，連線是另一份清單：`{ "walk": { "list": "uses", "from": "user", "to": "used" }, "start": … }`。`list` 可以是公式算出的清單，所以「只走使用者能發動的轉換」先用 `collect` 篩出連線再走。同樣遠的幾筆位置相同。

### 6.2 從幾到幾：`range`

`{ "range": [起, 迄] }` 的每一筆是一個整數或一天，欄位叫 `value`，兩端都包含；起比迄大時是空的。一次最多 10,000 筆，超過是求值上限。

重複事件用它寫成「從候選的日子裡挑」：每月 15 日和 30 日、共 5 次，就是把每一天列出來，留下 15 日和 30 日，取前 5 天（排程 06，§17）。2 月 30 日從來不在候選裡，「略過」和「不算進次數」自然成立。候選的範圍要寫得夠大：只列「次數」個月時，每月 31 日共 4 次只會列出 3 天，因為有些月份沒有 31 日，要列兩倍。這種錯靠一條性質「筆數等於次數」抓。「每月最後一個工作日」「第 n 個工作天」也是篩選加排名，不用另外的語法。

### 6.3 照順序一筆一筆算：`fold`

電商 23：先打八折再減 5 元，和先減 5 元再打八折，結果不同。現在只能為第一張、第二張折價券各寫一組名詞。

```text
折扣後金額
  從 小計 開始，照「折扣」的順序，每一筆 d：
    d 的 種類 是 PERCENT → 目前的結果 × （1 － d 的 百分比）
    其他 → 0 USD 和 目前的結果 － d 的 金額 中較大的
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun", "data": { "key": "subtotal", "type": { "type": "money", "currency": "USD", "scale": 2, "min": "0" } } }
{ "kind": "noun",
  "data": { "key": "discounts",
    "type": { "type": "list", "ordered": true, "maxItems": 20,
      "fields": { "kind": { "type": "enum", "values": ["PERCENT", "FIXED"] },
        "percent": { "type": "decimal", "scale": 2, "min": "0", "max": "1", "optional": true },
        "amount": { "type": "money", "currency": "USD", "scale": 2, "min": "0", "optional": true } } } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "discounted": { "type": { "type": "money", "currency": "USD", "scale": 2, "min": "0" },
          "expression": { "op": "fold", "list": "discounts", "as": "d", "carry": "running", "start": { "noun": "subtotal" },
            "step": { "op": "if",
              "condition": { "op": "eq", "args": [{ "field": "kind", "of": "d" }, { "literal": { "type": "enum", "value": "PERCENT" } }] },
              "then": { "op": "mul",
                "args": [{ "carry": "running" },
                  { "op": "sub", "args": [{ "literal": { "type": "integer", "value": "1" } }, { "field": "percent", "of": "d" }] }], "scale": 2,
                "rounding": "half-up" },
              "else": { "op": "max",
                "args": [{ "literal": { "type": "money", "currency": "USD", "value": "0" } },
                  { "op": "sub", "args": [{ "carry": "running" }, { "field": "amount", "of": "d" }] }] } } } } } } } }
```

例子列：

```json
{ "values": { "subtotal": "100.00", "discounts": [{ "kind": "PERCENT", "percent": "0.20" }, { "kind": "FIXED", "amount": "5.00" }] },
  "expect": { "discounted": "75.00" } }
{ "values": { "subtotal": "100.00", "discounts": [{ "kind": "FIXED", "amount": "5.00" }, { "kind": "PERCENT", "percent": "0.20" }] },
  "expect": { "discounted": "76.00" } }
```

</details>

- `carry` 是累積的值的名稱，`start` 是一開始的值，`step` 算下一個值，讀得到這一筆和目前的累積值。
- 清單要有順序，或寫 `orderBy`；並列時順序不定，是求不出值。空清單的結果是 `start`。
- 沒有提早結束的寫法，後面的筆不影響時寫 `if`。
- 能用 `sum`、排名寫的就不要用 `fold`：畫面比較好懂，也比較證得出來。「從最舊的刪到總量符合上限」寫成「比它新的加上它自己的總量超過上限就刪」，不需要累算。

### 6.4 檢查

| 層級 | `walk` | `range` | `fold` |
| --- | --- | --- | --- |
| 例子 | 做得到，畫面標出走過的路 | 做得到 | 做得到，列出每一步 |
| 抽樣 | 產生沒有循環、有循環和分好幾層的 | 照端點和邊界 | 照清單 |
| 限定大小 | 3 筆（2 秒），找反例到 8 筆 | 起迄是常數時展開；是變數時只做限定範圍（§1.3） | 逐筆展開，步驟是線性時才行 |
| 證明 | 只有清單上限很小時 | 同上 | 百分比是變數相乘，不在片段裡（和現在的 `sum` 相同） |

`walk` 的編碼是「走第幾步時在哪一筆」，每一步一個變數。用這種寫法，4 層才出現的反例 0.2 秒找到。階層的 Rule 大多會停在限定大小，要靠例子列補上深的情況；工具在建議例子時固定給一列三層以上的。

### 6.5 呈現、錯誤和要修訂的決定

`walk` 在例子裡畫成路徑：

```text
打開的資料夾：plan
plan ──上層──▶ team ──上層──▶ root
│ 授權 READER                 │ 授權 WRITER   ← 取這一筆（大的先）
有效角色：WRITER
```

`fold` 列出每一步：

```text
小計                          100.00
1  打八折   100.00 × 0.80   →  80.00
2  減 5 元   80.00 − 5.00   →  75.00
```

- A 級：`carry` 用在 `fold` 外面。B 級：`walk` 的欄位不是 `ref`、`from` 和 `to` 接不起來、`fold` 的清單沒有順序。資訊：資料有循環（不一定是錯，規則說不行才是）。
- 補充 D467 (3)、D487；D421 的上限多一項 `range` 的筆數。

## 7. 日曆

### 7.1 例子

排程 40：組織假日依每個成員自己的時區擋住一整天。現在要把每個成員的假日起訖當輸入，換算錯了檢查照樣通過。

```text
擋住的時段
  「成員」的每一筆 m
  各寫成一筆：
    成員：m 的 名稱
    開始：假日 0 點（m 的 時區 當地時間）
    結束：假日 加 1 天 0 點（m 的 時區 當地時間）
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "members",
    "type": { "type": "list", "identity": "name", "maxItems": 200, "fields": { "name": { "type": "text" }, "zone": { "type": "timeZone" } } } } }
{ "kind": "noun", "data": { "key": "holiday", "type": { "type": "date" } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "blockedTimes": { "type": { "type": "list", "maxItems": 200,
            "fields": { "member": { "type": "text" }, "from": { "type": "instant" }, "to": { "type": "instant" } } },
          "expression": { "op": "collect", "list": "members", "as": "m",
            "of": { "record": { "member": { "field": "name", "of": "m" },
                "from": { "op": "toInstant", "date": { "noun": "holiday" }, "time": { "literal": { "type": "duration", "value": "PT0S" } },
                  "zone": { "field": "zone", "of": "m" }, "gap": "offsetBefore", "overlap": "first" },
                "to": { "op": "toInstant",
                  "date": { "op": "addDate", "arg": { "noun": "holiday" }, "days": { "literal": { "type": "integer", "value": "1" } } },
                  "time": { "literal": { "type": "duration", "value": "PT0S" } }, "zone": { "field": "zone", "of": "m" }, "gap": "offsetBefore",
                  "overlap": "first" } } } } } } } } }
```

例子列：

```json
{ "values": { "members": [{ "name": "Mei", "zone": "Asia/Taipei" }, { "name": "Ann", "zone": "America/New_York" }], "holiday": "2026-03-08" },
  "expect": { "blockedTimes": [{ "member": "Mei", "from": "2026-03-07T16:00:00Z", "to": "2026-03-08T16:00:00Z" },
      { "member": "Ann", "from": "2026-03-08T05:00:00Z", "to": "2026-03-09T04:00:00Z" }] } }
```

</details>

紐約 2026-03-08 這一天只有 23 小時，結束的時間是隔天 04:00Z，寫成「開始加 `P1D`」會算成 05:00Z。

### 7.2 型別和運算

- `date`：日曆上的一天，寫 `2026-03-08`，範圍 0001 到 9999 年，不帶時區。可以比大小、相減（結果是天數）。
- `timeZone`：IANA 的時區名稱，例如 `Asia/Taipei`。只能比相同。不認得的名稱是值不合型別。
- 一天裡的時刻用 `duration` 寫（`PT23H59M` 是 23:59），不另外加型別。

| 運算 | 意思 | 必填的選擇 |
| --- | --- | --- |
| `addDate` | 日期加幾天、幾個月或幾年 | 加月、年時 `overflow`：`clip` 取那個月最後一天、`next` 取下一天、`absent` 是沒有值 |
| `dateOf` | 由年、月、日組成 | `overflow`，同上 |
| `datePart` | 取年、月、日、星期幾（1 是星期一）、當月天數 | |
| `startOf` | 那一年、那個月、那一週的第一天 | 週要寫 `weekStart` |
| `toInstant` | 某個時區的日期加時刻，換成時間點 | `gap`、`overlap`，見下 |
| `toLocal` | 時間點在某個時區的日期或時刻 | |

- **沒有預設值的都必填**。月底、不存在的時刻、重複的時刻正是最容易寫錯的地方，讓作者選，比工具悄悄選好。
- `gap`（時鐘往前撥，那個時刻不存在）：`offsetBefore` 用跳過之前的偏移（RFC 5545 的規則）、`offsetAfter`、`absent`。開羅 2026-04-24 沒有 0 點，「當地的一整天」就會遇到。
- `overlap`（時鐘往回撥，那個時刻出現兩次）：`first` 或 `second`。
- `P1D` 照舊是 86,400 秒（D465），`addDate` 的一天是日曆上的一天。只用 UTC 的規則照舊用 `instant` 和 `P1D`，不必改。
- 「每一期都從原本的計費日算」寫成計費日加 k 個月，k 從 0 開始（排程 72，§17），不會從 2 月 28 日一路錯下去。
- 國定假日是資料，寫成一份日期的清單。
- 算出 0001 到 9999 年以外的日期或時間點，是求不出值。

### 7.3 檢查

| 層級 | 做得到什麼 |
| --- | --- |
| 例子 | 都做得到 |
| 抽樣 | 偏向月底、2 月 29 日、年底，和輸入用到的時區在那段時間的切換前後 |
| 限定範圍 | 日期、月數這種數得完的輸入全部算一遍。8 年的每一天 × 0–12 個月是 37,986 組，0.7 秒；100 年是 474,825 組，5.9 秒 |
| 證明 | 日期的加減天數、比較是整數，照現有的做法。加月數展開之後只證得出一年的範圍（2.2 秒），四年就用完預算，所以交給限定範圍 |

- 限定範圍的組合數設上限，預設建議 200,000 組，數值實作時再量。名詞宣告了 `min`、`max` 而且數得完時，結果就是證明；沒有宣告時，取最近幾年當範圍，標成限定大小。
- 時區是固定的一個、時間範圍也有限時，偏移只有幾段，可以逐段證明；時區是變數時只到抽樣。

### 7.4 時區資料的版本

時區規則是各國政府定的，每年都在改。同一個公式在不同版本的 Node 上實際算出來：

| Node | 時區資料 | `America/Asuncion` 2025-07-01 0 點 | `America/Coyhaique` |
| --- | --- | --- | --- |
| 22.14.0 | 2024b | `2025-07-01T04:00:00Z` | 不認得這個名稱 |
| 22.22.3 | 2026a | `2025-07-01T03:00:00Z` | `2025-07-01T03:00:00Z` |
| 24.18.0 | 2026b | `2025-07-01T03:00:00Z` | `2025-07-01T03:00:00Z` |

所以不用執行環境的時區資料，把一份固定版本的資料放進 `bedrock/expression`，結果和交接都寫出用的是哪一版。版本由誰決定、怎麼升級是 §14 第 7 題。

### 7.5 呈現、錯誤和要修訂的決定

換算畫成時間線，切換的那一天標出長度：

```text
假日 2026-03-08
             3/7 16:00Z        3/8 05:00Z   3/8 16:00Z    3/9 04:00Z
Mei 台北      ├──────────── 24 小時 ────────────┤
Ann 紐約                        ├────────── 23 小時 ──────────┤   夏令時間從這天開始
```

- A 級：日期不存在（`2026-02-30`）、必填的選擇沒寫。B 級：時區名稱不認得。D 級：換算出來沒有值又沒有處理。
- 修訂 D465（「不做月曆運算、時區」）；補充 D484（字面值、JSON Schema 用 `format: date`）、D415 和 D421（組合數的上限）。決策表的欄照舊不收時間（D484 (4)）。

## 8. 多步

Lifecycle 照舊不放資料，模型管順序、Rule 管條件（D232、D405 (5)）。下面五項都建在操作上。

### 8.1 隨時成立：`always` 和起始值

現在錨在操作上的 invariant 要逐一寫是哪個操作、哪個結果。漏寫一個，或之後多一個操作，沒有人會發現。

錨點加 `{ "kind": "invariant", "always": true, "predicate": "acceptedWithinLimit" }`，不寫操作。工具找出會改到這個 Predicate 讀的名詞的**每一個**操作結果，逐一檢查「做之前成立，做完還成立」，再檢查一開始就成立。

- 名詞加選填的 `initial`：這個值一開始是什麼。Predicate 讀的名詞沒寫 `initial` 時，只檢查操作，報告寫明「沒有檢查一開始」（D 級）。由 `creates` 建立的主體，一開始的值照那個結果的 `effect`。
- Predicate 只能讀存下來的名詞，讀到 `params`、`returns` 是 B 級。
- 某個結果的 `changes` 列了它讀的名詞、卻沒有 `effect` 時，那一格是「模型不可驗」。
- 範例資料和例子列的操作前、操作後的值也拿來檢查。所以欄位之間的限制（§2.3）也用它寫。

**例子**：把排程 51–53 的座位規則和 65「可以把候補的人升為正取，即使超過名額」放進同一份規格。原文是兩種不同的功能，這裡只是拿來示範兩條規則互相矛盾。

```json
{ "kind": "noun", "data": { "key": "attendees", "initial": [], "type": { "type": "list", "identity": "person", "maxItems": 20,
      "fields": { "person": { "type": "text" }, "status": { "type": "enum", "values": ["PENDING", "ACCEPTED", "WAITING"] } } } } }
{ "kind": "noun", "data": { "key": "seatLimit", "initial": "2", "type": { "type": "integer", "min": "1", "max": "100" } } }
{ "kind": "rule", "data": { "anchors": [{ "kind": "invariant", "always": true, "predicate": "acceptedWithinLimit" }],
    "expression": { "predicates": { "acceptedWithinLimit": { "predicate": { "op": "lte", "args": [
      { "op": "count", "list": "attendees", "as": "a", "where": { "op": "eq", "args": [{ "field": "status", "of": "a" }, { "literal": { "type": "enum", "value": "ACCEPTED" } }] } },
      { "noun": "seatLimit" }] } } } } } }
```

操作有五個：申請、接受（滿了就拒絕）、拒絕、改名額（不能低於已接受的人數）、升為正取（不看名額）。prototype 的結果：前四個都保持；「升為正取」在 2 筆時找到反例。

**歸納的反例要再確認走不走得到**。上面的檢查從「任何一個成立的狀態」開始，那個狀態可能根本不會出現。所以找到反例之後，再從起始狀態一步一步走，看走不走得到壞掉的狀態：

- 走得到：C 級的已知矛盾，附上整串操作。
- 在走過的範圍內走不到：D 級的未完成，說明「這條 invariant 還要靠另一條才成立」，列出那個狀態，請作者補一條 `always`（例如「待確認的人不會同時已接受」），或改操作（§14 第 5 題）。

### 8.2 從起始狀態走幾步

給上面那一步用，也直接當「限定步數」的證據。從 `initial` 開始，每一步試每個操作和每組參數，看過的狀態不再走，每個狀態檢查 `always`，操作觸發的 Lifecycle 事件一起往前走。

- 參數試哪些值：enum 和 boolean 全部；數值取條件的門檻和兩側；識別值取清單裡有的，加一個新的。報告寫明試了什麼。
- 座位的例子：3 個人、名額 1–3 時，8 步走完全部 73 個狀態，0.14 秒；4 個人是 9 步、200 個狀態，0.28 秒。加上「升為正取」之後，5 步找到壞掉的狀態。狀態數會隨清單的筆數成倍增加，所以人數和步數都設上限，走完了才寫「全部走完」。
- 這是逐一求值，不是符號推理，所以什麼運算都能用。

### 8.3 好幾步的例子，和兩種做法比結果

**例子**：帶例子表的 Scenario，`when` 可以依序指到好幾個操作（現在最多一個，D490 (1)）。參數和結果的欄加 `step`：`{ "noun": "requestKey", "step": 2 }`、`{ "outcome": true, "step": 2 }`。`after` 是最後一步之後的值；沒寫 `step` 的參數每一步都用同一個值。

**比兩種做法**：性質加 `runs`，替幾串操作各取一個名字，`holds` 用 `run` 讀各自做完的值。這是 D361 `followUp` 的延伸：`followUp` 改的是輸入，`runs` 換的是做法。

電商 91：同一個冪等鍵重試時，回傳第一次存下的狀態碼和內容，不再退款一次。

```text
結果是「退款成功」時，系統自己挑「新的退款編號」，挑哪一個都對，只要：
  沒有任何一筆「退款紀錄」 r 符合：
    r 的 編號 是 新的退款編號
這個冪等鍵用過：
  有一筆「存下的回應」 s：
    s 的 鍵 是 冪等鍵
這個冪等鍵用過 成立 → 「重複的請求」
這個冪等鍵用過 不成立 → 「退款成功」
結果是「退款成功」時：
  「退款紀錄」新增一筆：編號 新的退款編號、金額 退款金額
  「存下的回應」新增一筆：鍵 冪等鍵、狀態 200、退款編號 新的退款編號
  回應 變成：{ 狀態：200；退款編號：新的退款編號 }
結果是「重複的請求」時：
  回應 變成
    從「存下的回應」取一筆 s
    只看：s 的 鍵 是 冪等鍵
    順序：s 的 鍵，小的先
    用它的：{ 狀態：s 的 狀態；退款編號：s 的 退款編號 }
性質「送兩次等於送一次」：
  送一次：退款
  送兩次：退款 → 退款
  都要成立：
    退款紀錄（送一次） 是 退款紀錄（送兩次）
    回應（送一次） 是 回應（送兩次）
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "refunds",
    "type": { "type": "list", "identity": "id", "maxItems": 50,
      "fields": { "id": { "type": "text" }, "amount": { "type": "money", "currency": "USD", "scale": 2, "min": "0" } } } } }
{ "kind": "noun",
  "data": { "key": "savedResponses",
    "type": { "type": "list", "identity": "key", "maxItems": 50,
      "fields": { "key": { "type": "text" }, "status": { "type": "integer" }, "refundId": { "type": "text" } } } } }
{ "kind": "noun", "data": { "key": "requestKey", "type": { "type": "text" } } }
{ "kind": "noun", "data": { "key": "refundAmount", "type": { "type": "money", "currency": "USD", "scale": 2, "min": "0" } } }
{ "kind": "noun", "data": { "key": "newRefundId", "type": { "type": "text" } } }
{ "kind": "noun",
  "data": { "key": "response", "type": { "type": "record", "fields": { "status": { "type": "integer" }, "refundId": { "type": "text" } } } } }
{ "kind": "operation",
  "data": { "key": "createRefund", "params": ["requestKey", "refundAmount"],
    "outcomes": [{ "key": "replayed", "kind": "success", "changes": [], "returns": ["response"] },
      { "key": "created", "kind": "success", "changes": ["refunds", "savedResponses"], "returns": ["response"],
        "choices": [{ "noun": "newRefundId",
            "where": { "op": "not",
              "args": [{ "op": "exists", "list": "refunds", "as": "r",
                  "holds": { "op": "eq", "args": [{ "field": "id", "of": "r" }, { "noun": "newRefundId" }] } }] } }] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "createRefund", "kind": "condition" }],
    "expression": { "predicates": { "keyUsed": { "predicate": { "op": "exists", "list": "savedResponses", "as": "s",
            "holds": { "op": "eq", "args": [{ "field": "key", "of": "s" }, { "noun": "requestKey" }] } } } } },
    "decisionTable": { "key": "replayOrCreate", "inputs": ["keyUsed"], "outputs": [{ "key": "result", "type": { "outcome": true } }],
      "hitPolicy": "unique",
      "rules": [{ "key": "used", "when": { "keyUsed": true }, "then": { "result": "replayed" } },
        { "key": "fresh", "when": { "keyUsed": false }, "then": { "result": "created" } }] } } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "createRefund", "kind": "effect", "outcome": "created" },
      { "operationId": "createRefund", "kind": "effect", "outcome": "replayed" }],
    "expression": { "effects": [{ "outcome": "created",
          "set": { "refunds": { "edit": { "add": [{ "record": { "id": { "noun": "newRefundId" }, "amount": { "noun": "refundAmount" } } }] } },
            "savedResponses": { "edit": { "add": [{ "record": { "key": { "noun": "requestKey" },
                      "status": { "literal": { "type": "integer", "value": "200" } }, "refundId": { "noun": "newRefundId" } } }] } },
            "response": { "record": { "status": { "literal": { "type": "integer", "value": "200" } }, "refundId": { "noun": "newRefundId" } } } } },
        { "outcome": "replayed",
          "set": { "response": { "op": "pick", "list": "savedResponses", "as": "s",
              "where": { "op": "eq", "args": [{ "field": "key", "of": "s" }, { "noun": "requestKey" }] },
              "orderBy": [{ "by": { "field": "key", "of": "s" } }],
              "of": { "record": { "status": { "field": "status", "of": "s" }, "refundId": { "field": "refundId", "of": "s" } } } } } }],
      "properties": { "sendTwiceSameAsOnce": { "runs": { "once": ["createRefund"], "twice": ["createRefund", "createRefund"] },
          "holds": { "op": "all",
            "args": [{ "op": "eq", "args": [{ "noun": "refunds", "run": "once" }, { "noun": "refunds", "run": "twice" }] },
              { "op": "eq", "args": [{ "noun": "response", "run": "once" }, { "noun": "response", "run": "twice" }] }] } } } } } }
```

例子列：

```json
{ "values": { "refunds": [{ "id": "re_1", "amount": "5.00" }], "savedResponses": [{ "key": "k1", "status": "200", "refundId": "re_1" }],
    "requestKey": "k1", "refundAmount": "5.00" },
  "expect": { "outcome": "replayed", "after.refunds": [{ "id": "re_1", "amount": "5.00" }],
    "after.response": { "status": "200", "refundId": "re_1" } } }
{ "values": { "refunds": [], "savedResponses": [], "requestKey": "k1", "refundAmount": "5.00", "newRefundId": "re_9" },
  "expect": { "outcome": "created", "after.refunds": [{ "id": "re_9", "amount": "5.00" }], "after.response": { "status": "200", "refundId": "re_9" } } }
```

</details>

`sendTwiceSameAsOnce` 說「送一次」和「送兩次」的退款紀錄、回應都相同。拿掉「存下第一次的回應」那一行，工具在空的清單就找到反例：第二次又退了一筆。5 筆的清單 0.1 秒證完。

同一個寫法用在：讀出再寫回不變、送達的順序不影響結果（`runs` 寫兩種順序）、草稿累積再提交等於直接改。

- 每一串裡同一個位置的步驟用同樣的參數；要不同時寫 `{ "operation": "…", "with": { 參數: 運算式 } }`。`choices` 每一步各挑一次。
- 步驟做不成（失敗的結果）時，照那個結果往下走，不會中斷。

### 8.4 兩個操作同時做：`interleaving`

協作 26：同一個項目的權限同時修改時，兩個改動都要留下，或其中一個明確失敗。

規格預設**每個操作一次做完**，中間不會插進別的操作。這個假設寫進交接，由實作保證（§14 第 6 題）。作者知道某個操作實際上是先讀、之後才寫時，寫 `interleaving`：

```text
「加入一個人」分兩段做：先讀 存取清單、存取清單的版本，之後才寫。寫之前再確認一次，不成立就回「被別人改過」：存取清單沒有被別人改過
「移除一個人」分兩段做：先讀 存取清單、存取清單的版本，之後才寫。寫之前再確認一次，不成立就回「被別人改過」：存取清單沒有被別人改過
要成立，否則回「已經有權限」：
  沒有任何一筆「存取清單」 e 符合：
    e 的 人 是 要加的人
存取清單沒有被別人改過：
  存取清單的版本 是 存取清單的版本（先讀到的）
結果是「已加入」時：
  「存取清單」新增一筆：人 要加的人、角色 READER
  存取清單的版本 變成：存取清單的版本 ＋ 1
結果是「已移除」時：
  「存取清單」移除符合下面條件的每一筆 e
    e 的 人 是 要移除的人
  存取清單的版本 變成：存取清單的版本 ＋ 1
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "acl",
    "type": { "type": "list", "identity": "user", "maxItems": 100,
      "fields": { "user": { "type": "text" }, "role": { "type": "enum", "values": ["READER", "WRITER"] } } } } }
{ "kind": "noun", "data": { "key": "aclVersion", "type": { "type": "integer", "min": "0" } } }
{ "kind": "noun", "data": { "key": "grantee", "type": { "type": "text" } } }
{ "kind": "noun", "data": { "key": "revokee", "type": { "type": "text" } } }
{ "kind": "operation",
  "data": { "key": "grantAccess", "params": ["grantee"],
    "interleaving": { "reads": ["acl", "aclVersion"], "recheck": [{ "predicate": "aclUnchanged", "outcome": "editConflict" }] },
    "outcomes": [{ "key": "alreadyGranted", "kind": "failure", "changes": [] }, { "key": "editConflict", "kind": "failure", "changes": [] },
      { "key": "granted", "kind": "success", "changes": ["acl", "aclVersion"] }] } }
{ "kind": "operation",
  "data": { "key": "revokeAccess", "params": ["revokee"],
    "interleaving": { "reads": ["acl", "aclVersion"], "recheck": [{ "predicate": "aclUnchanged", "outcome": "editConflict" }] },
    "outcomes": [{ "key": "editConflict", "kind": "failure", "changes": [] },
      { "key": "revoked", "kind": "success", "changes": ["acl", "aclVersion"] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "grantAccess", "kind": "condition", "outcome": "alreadyGranted", "predicate": "granteeIsNew" }],
    "expression": { "predicates": { "granteeIsNew": { "predicate": { "op": "not",
            "args": [{ "op": "exists", "list": "acl", "as": "e",
                "holds": { "op": "eq", "args": [{ "field": "user", "of": "e" }, { "noun": "grantee" }] } }] } },
        "aclUnchanged": { "predicate": { "op": "eq", "args": [{ "noun": "aclVersion" }, { "noun": "aclVersion", "run": "read" }] } } } } } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "grantAccess", "kind": "effect", "outcome": "granted" },
      { "operationId": "revokeAccess", "kind": "effect", "outcome": "revoked" }],
    "expression": { "effects": [{ "outcome": "granted",
          "set": { "acl": { "edit": { "add": [{ "record": { "user": { "noun": "grantee" },
                      "role": { "literal": { "type": "enum", "value": "READER" } } } }] } },
            "aclVersion": { "op": "add", "args": [{ "noun": "aclVersion" }, { "literal": { "type": "integer", "value": "1" } }] } } },
        { "outcome": "revoked",
          "set": { "acl": { "edit": { "remove": { "as": "e",
                  "where": { "op": "eq", "args": [{ "field": "user", "of": "e" }, { "noun": "revokee" }] } } } },
            "aclVersion": { "op": "add", "args": [{ "noun": "aclVersion" }, { "literal": { "type": "integer", "value": "1" } }] } } }] } } }
```

例子列：

```json
{ "values": { "acl": [{ "user": "ann", "role": "WRITER" }], "aclVersion": "4", "revokee": "ann" },
  "expect": { "outcome": "revoked", "after.acl": [], "after.aclVersion": "5" } }
```

</details>

- `reads`：先讀的名詞。條件和 `effect` 都用先讀到的值算，寫的時候整個蓋上去。沒列的名詞在寫的那一刻才讀。
- `recheck`：寫之前再確認一次的條件和不成立時的結果。`{ "noun": "aclVersion", "run": "read" }` 是先讀到的值，不寫 `run` 是現在的值。

工具自動檢查每一對會互相影響的操作（包括自己和自己），作者不用寫主張：兩個都先讀、再先後寫，結果要等於「先做甲再做乙」「先做乙再做甲」其中一種，或其中一個因為 `recheck` 失敗、只留下另一個的改動。

拿掉 `recheck` 時找到的反例，畫成兩條線：

```text
一開始：ann（WRITER）
加入 bo     讀到 {ann} ─────────────────▶ 寫入 {ann, bo}
移除 ann          讀到 {ann} ─▶ 寫入 { }
結果：{ann, bo}，兩邊都回報成功，但移除 ann 的改動不見了
先後做應該是：{bo}
```

有 `recheck` 時，5 筆的清單 0.3 秒證完。

範圍：只看兩個操作、各分成讀和寫兩段。三個以上同時做、一個操作寫好幾次、寫到一半當機，都不在裡面。「寫到一半當機不會留下一半」就是「一次做完」的假設，規格只能說要保證，檢查不了（自家規格 202、協作 75）。

### 8.5 外面算的值：`external`

名詞的 `definedBy` 多一種：`{ "external": { "reads": ["compiledConfig"] } }`。值由外面算（分析引擎、別的系統、hash），規格只說它看哪些輸入。

自家規格 397：只改 Lifecycle 元素的 key 不改變任何分析結果。

```text
「分析結果」由外面算，只看：編譯後的內容
編譯
  「元素」的每一筆 e
  順序：e 的 編號，小的先
  各寫成一筆：
    編號：e 的 編號
    種類：e 的 種類
性質「改 key 不改變分析結果」：
  改成：
    「元素」改每一筆 e
      鍵 變成：［e 的 鍵］「Renamed」
  都要成立：
    分析結果（改過之後） 是 分析結果
```

<details><summary>完整的 JSON</summary>

```json
{ "kind": "noun",
  "data": { "key": "elements",
    "type": { "type": "list", "identity": "id", "maxItems": 100,
      "fields": { "id": { "type": "text" }, "key": { "type": "text" }, "kind": { "type": "enum", "values": ["STATE", "EVENT"] } } } } }
{ "kind": "noun",
  "data": { "key": "compiledConfig",
    "type": { "type": "list", "fields": { "id": { "type": "text" }, "kind": { "type": "enum", "values": ["STATE", "EVENT"] } } },
    "definedBy": { "formula": "compiled" } } }
{ "kind": "noun", "data": { "key": "analysisResult", "type": { "type": "text" }, "definedBy": { "external": { "reads": ["compiledConfig"] } } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "compiled": { "type": { "type": "list",
            "fields": { "id": { "type": "text" }, "kind": { "type": "enum", "values": ["STATE", "EVENT"] } } },
          "expression": { "op": "collect", "list": "elements", "as": "e", "orderBy": [{ "by": { "field": "id", "of": "e" } }],
            "of": { "record": { "id": { "field": "id", "of": "e" }, "kind": { "field": "kind", "of": "e" } } } } } },
      "properties": { "renameKeepsAnalysis": { "followUp": { "elements": { "edit": { "change": { "as": "e",
                  "set": { "key": { "op": "text", "parts": [{ "field": "key", "of": "e" }, "Renamed"] } } } } } },
          "holds": { "op": "eq", "args": [{ "noun": "analysisResult", "run": "followUp" }, { "noun": "analysisResult" }] } } } } } }
```

</details>

- 輸入相同，值就相同；沒有列在 `reads` 的東西一定不影響它。這是證明和抽樣直接用的規則。
- `compiledConfig` 由公式算出，不帶 `key`，所以改 `key` 之後它不變，分析結果也不變。公式不小心把 `key` 帶進去時，這個性質就找到反例。
- 例子列把外面算的值寫在輸入欄。兩列的 `reads` 相同、值不同，是 C 級。
- 現在同樣的事要用一般的名詞代替，性質的 `followUp` 會把它照抄，等於假設它永遠不變。這會讓錯的性質通過，所以這一項也是修正。

### 8.6 檢查

| | 例子 | 抽樣 | 限定大小 | 證明 |
| --- | --- | --- | --- | --- |
| `always` | 例子列前後的值 | 做得到 | 每份清單 5–8 筆；從起始狀態走幾步 | 宣告的上限夠小時 |
| 好幾步的例子 | 做得到 | — | — | — |
| `runs` | — | 做得到 | 5 筆以上 | 同上 |
| `interleaving` | — | 做得到 | 5 筆以上 | 同上，每一對操作各證一次 |
| `external` | 兩列比對 | 做得到 | 做得到 | 做得到 |

編碼：把一個操作寫成「各結果的條件 → 各名詞的新值」，接起來就是代換，沒有新的證明方法。每多一步，式子大約多一份，所以 `runs` 最多幾步要設上限，建議 4 步。

### 8.7 錯誤和要修訂的決定

- A 級：`always` 又寫了操作、`run` 用了沒宣告的名字。B 級：`always` 讀到參數、`runs` 的操作不存在、`interleaving` 的 `recheck` 不是失敗的結果、有 `external` 的名詞被 `effect` 寫。C 級：起始值不成立、走得到的反例、`runs` 的反例、交錯的反例。D 級：沒寫起始值、歸納的反例走不到、走不完。
- 修訂 D464 (1) 和 D490 (1)（`when` 可以有好幾個操作）、D361（`runs`）、D468 (1)（`definedBy` 多 `external`）、D419 和 D405 (5) 的讀法（Lifecycle 照舊不放資料，會看資料的部分做在操作上）；補充 D463、D491、D495、D263（交接的假設）。

## 9. 和既有模型怎麼接

| 既有的東西 | 怎麼接 |
| --- | --- |
| 名詞 | 型別加 `record`、`date`、`timeZone`；修飾加 `optional`、`ordered`、`pattern`；`definedBy` 多 `external`；多 `initial` |
| 公式 | 型別可以是 `record` 和清單；值域、求值不失敗、分支走不走得到照舊檢查 |
| Predicate | 量詞可以巢狀；不能帶參數，要重用一段篩選就寫成清單公式 |
| 決策表 | 輸入欄照舊是純量；來源是 `optional` 時多「沒有」。集合、清單、文字的條件先用 Predicate 變成 boolean |
| 操作 | 結果多 `returns`、`choices`；操作多 `initiator`、`interleaving`。合成的規則（D463 (3)）不變 |
| 例子表 | 欄可以是 `record`；`when` 可以有好幾個操作；清單的比對看有沒有順序；`choices` 和外面算的值寫在輸入欄 |
| Lifecycle | 格式不變。操作觸發事件照舊（D493、D494）；從起始狀態走時一起往前走。guard 抽象照舊，走得到的實例可以讓人判斷「值會被操作改」有沒有影響 |
| 性質 | `followUp` 收 `edit`；多 `runs` |
| 結論衝突（D495） | 比對的單位多「移除」和「新增」 |
| 依賴圖、Impact | 多這些邊：欄位的 `{ noun }`、`walk` 和 `collect` 的來源、`returns`、`choices`、`initial`、`external.reads`、`runs` 到操作。值的語意改變照 D330 遞移；`initial` 只影響 `always` 的檢查 |
| 覆蓋 | `returns` 的名詞和 `choices` 是主張目標（D455）；`always` 的目標是「每個會改到它的操作結果各一格」 |
| 例子太弱、邊界 | 多的 mutant：量詞互換、少一個排序、排序反向、少了移除或新增、`overflow` 換一種。邊界多月底和時區切換 |
| 交接 | 附上：每一項證到幾筆、時區資料版本、「每個操作一次做完」和有 `interleaving` 的例外、由外面算的名詞清單 |
| JSON Schema | `record` 是 `object`、`optional` 不列進 `required`、`date` 是 `format: date`、`pattern` 照寫 |
| bedrock 和 specdesk（D344） | 型別、逐筆運算、文字、日曆、`edit`、「有條件的更新接起來」放 `bedrock/expression`，格式版本加一；操作的合成、`always`、`choices`、`interleaving` 是 specdesk 的概念，由編譯器展開 |

## 10. Workbench 怎麼呈現

### 10.1 規則

儲存格式照 D54 不管人看不看得懂，所以呈現不能只是把 JSON 印出來。試過把巢狀的運算式寫成一句中文，三層以上就讀不下去，因此改用固定的版面：

1. **分行**：一個逐筆的運算固定拆成「哪一份清單」「只看」「順序」「要什麼」。巢狀就往內縮，一行只講一個條件。
2. **代號**：每一筆的代號用小標籤標出來，滑過去亮起所有用到它的地方。
3. **數值裡的清單運算**用甲、乙代替，寫在下一行。
4. **先看例子**：閱讀模式先顯示一列例子算出來的結果，標出哪一筆被選到、哪一筆不成立；規則的版面放第二層。
5. **反例寫成故事**：先寫一開始的資料，再寫做了什麼、得到什麼、應該是什麼。
6. **證據寫成句子**，一定帶範圍（§1.3）。

§2–§8 和附錄裡，每一段「完整的 JSON」上面的規則文字都是 prototype 由那份 JSON 產生的，名稱取自 `title`。前後對照、路徑、時間線和下面的畫面是手畫的示意。

### 10.2 從 JSON 到畫面

排程 55 的 JSON 在 §3.2。閱讀模式先看到例子：

```text
分派主持人
有空的主持人裡優先度最高的先；相同時選最久沒被預約的。

  主持人      有空   優先度   上次被預約
  Ann         是     2        3 月 2 日
▶ Bo          是     2        3 月 1 日      ← 選到
  Cy          否     3        從來沒有        不考慮：沒空

  結果：已分派，分派的主持人是 Bo                         ✔ 和需求寫的相同
```

展開「規則怎麼寫」，左邊是人寫的 statement，右邊是由結構產生的：

```text
要成立，否則回「沒有人有空」：
  有一筆「主持人」 h：
    h 的 有空 是「是」
結果是「已分派」時：
  分派的主持人 變成
    從「主持人」取一筆 h
    只看：h 的 有空 是「是」
    順序：① h 的 優先度，大的先　② h 的 上次被預約（沒有時用 1970-01-01T00:00:00Z），小的先
    用它的：h 的 名稱
```

作者模式多一塊檢查結果：

```text
✔ 例子    2 列都相符
✔ 限定大小 選到的人一定有空、沒有人比他更優先：3 位主持人以內全部成立
⚠ 未完成   可能並列：Ann 和 Bo 都有空、優先度都是 2、上次預約時間相同時，沒有說選誰
            → 再加一個排序，或改成「哪一個都對」
```

巢狀量詞的例子（協作 59），不成立的地方直接標在資料上：

```text
合併的條件不成立：缺 owner 核准

  改到的檔案     code owner       核准
  web/a.ts       ann              ann 已核准      ✔
  pay/b.ts       bo               —              ✘ 沒有任何一位 owner 核准
  README         沒有 owner                       不用看
```

## 11. 問題的分級

照 D472，級別由性質決定。各節列過的彙整如下，沒有新增級別：

| 級 | 新的檢查 |
| --- | --- |
| A 無法存放 | 代號重複或不存在；`pick` 沒有 `orderBy`；`edit` 空的；同一個名詞同時在 `changes` 和 `returns`；樣式語法不收、`capture` 的名字不存在；必填的 `overflow`、`gap`、`overlap`、`letters` 沒寫；字面值的日期不存在；`always` 又寫了操作 |
| B 資料不一致 | 值不合形狀、少了必填的欄位；形狀循環；沒有順序的清單讀位置或累算；沒有宣告順序的 enum 比大小；`walk` 的欄位不是 `ref`；時區名稱不認得；`always` 讀到參數；`runs`、`recheck` 指錯；`effect` 寫了外面算的名詞 |
| C 已知矛盾 | 移除後 `ref` 指不到（既有的超出範圍）；同一筆一個移除一個修改；挑的值不符合 `choices`；起始值不符合 `always`；走得到的反例；`runs` 和交錯的反例；外面算的值前後不一致 |
| D 未完成、檢查沒有完成 | 會讀到沒給的值；`pick` 會並列或取不到；`choices` 挑不到；日期換算沒有值又沒處理；沒寫起始值；歸納的反例走不到；限定大小沒有到宣告的上限時**只標層級，不產生診斷**（D360 (1)） |
| E 覆蓋缺口 | `returns`、`choices`、`always` 的目標沒有例子 |
| 資訊 | 資料有循環；`collect` 並列的幾筆順序不定 |

「會讀到沒給的值」放 D 級，和除以零相同。已經有一列例子真的求不出值時，照舊是那一列的 `example.not_evaluable`。

## 12. 實作順序

每一步是一個可以獨立 merge 的工作項目，自己帶格式、檢查、MCP、Workbench 呈現、skill 和測試。條數是照順序累加時，這一步讓多少條變成整條寫得出來；括號是累計。

| 步 | 內容 | 要先有 | 自家規格（683） | 領域（308） | 主要風險 |
| --- | --- | --- | --- | --- | --- |
| 0 | 證明的搜尋改良、限定筆數的層級、限定範圍的窮舉 | — | 0（377） | 0（184） | 反例內容和證明時間會變，既有測試和 D421、D488 的數字要重量；層級多一種，讀層級的地方都要改 |
| 1 | 資料形狀：`record`、`optional`、巢狀清單、決策表的「沒有」 | — | +94（471） | +4（188） | 動到最多檔案：編譯、例子、範例資料、JSON Schema、抽樣、編輯畫面都假設清單是平的 |
| 2 | 清單的一筆：代號、巢狀、`pick`、位置、有序的 enum、任意值的集合 | 0 | +31（502） | +15（203） | 證明規模；`pick` 的並列檢查要夠準，不然提醒太多 |
| 3 | `returns`、`collect`、`concat`、`edit`、`choices`、`initiator` | 1、2 | +64（566） | +35（238） | 結論衝突的比對（D495）要重做清單的部分；例子的清單改成看有沒有順序 |
| 4 | 文字 | —（`join` 要 2） | +51（617） | +10（248） | 樣式的子集要自己檢查；找反例時湊不出實際的文字 |
| 5 | `walk`、`range`、`fold` | 2、3 | +21（638） | +16（264） | 深的階層只到限定大小 |
| 6 | 日曆 | —（重複事件要 5） | 0（638） | +27（291） | 時區資料的取得、體積和更新 |
| 7 | 多步：`always`、`initial`、好幾步的例子、`runs`、`interleaving`、`external` | 3 | +27（665） | +13（304） | 走步數的狀態數成長快；歸納的反例要說得讓人懂 |

- 第 0 步先做：後面每一步的證據都靠它，而且它單獨就有用，現在的 `forall`、`count` 也會多出結果。
- 第 4 步和第 6 步跟其他步沒有前後關係，可以調整或平行。第 6 步對自家規格沒有幫助，要不要排在第 8 步改寫規格之前是 §14 第 8 題。
- 第 7 步可以再拆：`always` 加起始值、`runs` 加好幾步的例子、`interleaving`、`external` 各自獨立。`external` 一項就佔了自家規格 27 條裡的 16 條，可以最先做。
- 每一步做完，拿 §17 對應的規則當驗收：JSON 寫得進去、例子列通過、寫錯的版本被抓到。

## 13. 不做的

| 不做 | 理由 | 代價 |
| --- | --- | --- |
| 文字的文法解析（把字串拆成結構、取出一段文字裡的每個數字） | 要嘛做成小語言，要嘛寫死少數幾種；真的需要的多半是平台自己的格式 | 自家 8 條只能寫例子，不能算（§17.5） |
| 雜湊、編碼的演算法 | 規格只要說「內容相同就相同」，`external` 寫得出來 | 自家 2 條的位元組細節檢查不了，靠實作的測試 |
| 沿著樹由下往上計算（每個節點的值由子節點合起來） | 要遞迴的定義，證明和呈現都是另一個等級的工作 | 自家 1 條；資料夾大小這類加總可以用「所有子孫」的 `sum` 代替 |
| 挑最好的一組（所有折扣組合裡最省的） | 要列舉所有子集合，10 個就是 1,024 種 | 領域 1 條；改寫成「組合是輸入，檢查沒有列出來的別組更好」 |
| 「最後一定會發生」「一段時間內一定會」 | 需要另一種邏輯和公平性的假設；例子和有限步數都證不了「一定」 | 領域 2 條；期限改寫成系統發動的操作和它的條件，「會不會真的執行」交給實作 |
| 最短路徑、所有路徑的列舉 | 規格的對象是引擎的演算法 | 自家 1 條 |
| Lifecycle 的狀態放資料 | D405 (5)、D419 的理由沒有變；要看資料的檢查做在操作上 | 沒有另外的條數 |
| 三個以上同時做、寫到一半當機 | 組合數太多，而且要描述實作的每一次寫入 | 2 條只寫得成「要保證」的假設 |
| 外部的證明器（例如 SMT solver） | 改良現有的搜尋就有上面的結果；多一個大型相依套件，結果是否每次相同要另外確認 | 沒有量過差多少；第 2、5 步做完後如果 3–4 筆不夠用，再評估 |

## 14. 要 owner 決定的

其餘的都是推得或實作細節。每一題的建議放第一個。

**1. 沒給的值直接拿來算，結果是什麼？**
例：折價券的到期日可以不填。Predicate 寫「現在早於到期日」，遇到沒填的折價券。

- (a) **求不出值，工具提醒「先處理沒填的情況」**（建議）。作者要寫「沒有到期日，或現在早於到期日」。代價是條件比較長。
- (b) 當成不成立。寫起來短，但沒填的折價券會悄悄變成過期，反過來寫「不是過期」又變成有效，兩種寫法結果不一致。

**2. 清單裡可以再放清單嗎？**
例：訂單有好幾筆明細，每筆明細有好幾個刻字選項。D467 定清單維持平的，要拆成兩份清單用 `ref` 連。

- (a) **可以，但裡面的清單只屬於那一筆，別處不能指進來**（建議）。資料形狀和 API 的輸出多半就長這樣，自家規格有 102 條在講形狀。代價是同一件事有兩種寫法，skill 要教什麼時候用哪一種。
- (b) 維持平的。格式只有一種，但輸出內容要拆成好幾份清單，和實際的 JSON 對不起來。

**3. 取一筆時並列第一，怎麼辦？**
例：選最久沒被預約的主持人，兩個人都從來沒被預約過。

- (a) **算沒寫完，要作者補排序，或明講「哪一個都對」**（建議）。這正是需求常常漏掉的地方。代價是每個取一筆的規則都要多想一步。
- (b) 取清單裡的第一筆。不用多寫，但規格會看起來有答案，實作的人不知道這只是碰巧。

**4. 流程和資料一起檢查，做到哪裡？**
例：「已接受的人數永遠不超過名額」。

- (a) **逐一檢查每個操作做完還成不成立，加上從起始狀態走幾步**（建議）。抓得到漏掉的操作和實際走得到的壞狀態；走幾步之外的只靠逐一檢查。「最後一定會」這類主張不做。
- (b) 把資料放進 Lifecycle，做完整的模型檢查。能回答更多問題，但要改 `bedrock/lifecycle` 的引擎，狀態數很快就超過上限，也和「模型管順序、Rule 管條件」衝突（D419 不做的理由）。

**5. 「隨時成立」找到反例，但走不到那個狀態時，擋不擋 merge？**
例：規則說「庫存不會是負的」。工具發現「如果保留量比庫存多，出貨之後就變負的」，但從起始狀態走 6 步都沒有出現保留量比庫存多。

- (a) **不擋，算未完成，請作者補一條「保留量不超過庫存」**（建議）。走得到的才算已知矛盾、擋 merge。代價是真的問題可能藏在更後面的步數，只被標成未完成。
- (b) 一律算已知矛盾。不會漏，但作者常常要先豁免或補好幾條輔助的規則才能 merge。

**6. 規格要不要預設每個操作都是一次做完？**
例：兩個管理員同時改同一份權限。

- (a) **預設一次做完，把這個假設寫進交接要實作保證；作者寫了「先讀後寫」的操作才檢查交錯**（建議）。代價是忘了寫就不會檢查。
- (b) 預設每個操作都是先讀後寫，每一對都檢查。不會漏，但只要沒有描述防止的方法，幾乎每一對都會報問題，而多數實作本來就用資料庫的交易處理掉了。

**7. 時區資料的版本由誰決定？**
例：巴拉圭 2024 年底改成全年夏令時間，舊資料算出的時間差一小時。

- (a) **跟著 specdesk 的版本**（建議）：每一版內建一份，結果寫出版本；升級 specdesk 之後結果不同的例子列會變成已知矛盾，讓人看到。代價是升級平台可能讓沒改過的規格冒出問題。
- (b) 由 Workspace 指定，用變更集升級。結果只在有人核准時改變，但平台要同時帶好幾個版本的資料，舊版本還要決定留多久。

**8. 日曆要排在第 8 步（改寫 skill 和規格）之前還是之後？**
例：`specdesk-spec` 的 683 條邏輯 Rule 沒有一條需要日曆；排程領域 97 條有 20 條需要。

- (a) **放在第 8 步之後**（建議）。規格不會因此改寫兩次，自家規格先整理好。代價是在那之前，別的專案的到期、計費規則還是只能把算好的時間當輸入。
- (b) 照 D496 (6) 的字面，全部補完再改寫。格式一次到位，但第 8 步要多等一個工作項目。

## 15. 要修訂的決定和章節

**修訂**（原本的內容改變）：

- D306（證據四層變五層，多「限定大小」）、D313（單一 aggregate 的界線）、D361（`followUp` 收 `edit`、多 `runs`）、D463 (1)(2)（結果和操作的欄位、`effect` 的形狀）、D464 (1) 和 D490 (1)（`when` 可以有好幾個操作）、D465（日曆和時區）、D466（集合可以裝任意值）、D467 (1)(2)（文字的運算、清單可以巢狀）、D468 (1)（`definedBy` 多 `external`）、D487 (2)（量詞可以巢狀）、D495 (2)（清單的比對單位）。

**補充**（原本的內容不變）：

- D263 和 D405（交接的假設、會看資料的檢查做在操作上）、D312 和 D360（新層級、限定大小不產生診斷）、D326（儲存格的「沒有」）、D330 和 D362（依賴圖多的邊）、D333 和 D358（JSON Schema）、D341 和 D369（文字的比較和正規形式）、D344（bedrock 的界線）、D375（有序的 enum）、D415 和 D421（新的上限）、D455 和 D491（新的主張目標）、D470（訊息的欄位）、D472（§11 的彙整）、D484、D485、D486、D489、D493。

**章節**：RFC 11 §2（型別、運算、操作、例子表）、§6（證據層級、覆蓋、呈現）、§7.3（`always` 錨點）、§7.4（檢查）、§8（儲存格）；18 §2.1（假設說明）；19 §4（範例資料）；21 §4、§5（分級、依賴圖）；26（bedrock 的格式版本）；`skills/specdesk-semantic-spec/authoring.md` 的 §3、§5、§6、§10a 和 §12。`backlog.md` 裡由這次涵蓋的項目改成指向各章。

## 16. 量測條件和限制

- **環境**：2026-12-22，Node 24.18.0，4 核的開發機。量的時候機器上還有別的工作（load average 10–15），所以用 CPU 時間（`process.cpuUsage()`），每個數字只跑一次。數字看級數就好。
- **證明的量測**：公式建構和求解用 `packages/bedrock/src/core/linear-integer.ts`（`e8fb89ec`），上限照 specdesk 的預設（4,096 種情況、8,000,000 工作量、40,000 個節點），另外設 8 秒的上限。展開的程式是 prototype，涵蓋 §1.3 表列的主張，沒有接上 `defineExpression`。「改良後」的搜尋在葉節點和每一步都還是呼叫現有的求解器。
- **筆數**：三份清單的主張是每份都 n 筆；沿 `ref` 走的那一項是 n 個資料夾、2 筆授權。取一筆和排名的兩項另外規定清單照排序的欄位排好：沒有順序的清單怎麼排都一樣，所以不會漏掉情況。
- **日曆**：加月數的公式用現有的整數公式寫，交給現有的 `proveExpression`；窮舉用 prototype 的求值器。
- **從起始狀態走**：逐一求值，沒有編譯；參數的值是手寫的，沒有做 §8.2 的自動取值。
- **沒有量的**：巢狀清單的證明、`fold` 的證明、文字的抽樣、真實大小的規格上每次寫入要多久。最後一項最需要量：每個主張從 1 筆做起，寫入回應的時間會變長（D488 已經量到 2–8 秒的例子）。
- **條數**：盤點由 Agent 判讀，沒有獨立複核；我只看了每條 statement 的前 200 字左右和盤點的理由，另外標出 22 條補了也寫不出來的。
- **中文說明**：由 prototype 產生，沒有給不懂格式的人試讀過。

## 17. 附錄：自我檢驗的 20 條

每個來源挑 5 條原本寫不出來的，用新格式完整寫一次，用 prototype 求值。每一條都做兩件事：例子列的結果和需求相符；把定義改錯一處，例子列或性質抓得到。20 條都通過。已經放在正文的只列位置。

### 17.1 總表

| 規則 | 內容 | 位置 | 用到 | 寫錯哪裡會被抓到 |
| --- | --- | --- | --- | --- |
| 電商 6 | 更新數量時，商品不在車上就新增一筆；對到好幾筆時只改第一筆 | §17.2 | §3、§4 | 同一個商品的每一筆都改 |
| 電商 12 | 結帳到期後，把保留的每一種商品加回庫存 | §17.2 | §3、§4 | 整張單的數量加到每一種商品 |
| 電商 23 | 折扣有先後：先打八折再減 5 元，和先減 5 元再打八折，結果不同 | §6.3 | §6 | 一律先減定額再打折 |
| 電商 33 | 「重複 4 個月」的折價券，套用在從第一次使用起 4 個月內的帳單 | §17.2 | §7 | 4 個月當成 120 天 |
| 電商 91 | 同一個冪等鍵重試時，回傳第一次存下的狀態碼和內容，不再退款一次 | §8.3 | §4、§8 | 忘了存下第一次的回應 |
| 排程 06 | 每月 15 日和 30 日、共 5 次：不存在的日期略過，也不算進次數 | §17.3 | §4、§6、§7 | 2 月 30 日改成月底 |
| 排程 40 | 組織假日依每個成員自己的時區擋住一整天 | §7.1 | §4、§7 | 一天固定加 24 小時 |
| 排程 55 | 有空的主持人裡優先度最高的先；相同時選最久沒被預約的 | §3.2 | §2、§3 | 先比上次預約時間、後比優先度 |
| 排程 58 | 最久沒被預約的不只一人時，隨機選一人 | §4.4 | §3、§4 | 可以選任何有空的人 |
| 排程 72 | 計費日是 31 日時，沒有 31 日的月份在最後一天計費，之後回到 31 日 | §17.3 | §6、§7 | 固定加 30 天 |
| 協作 1 | 子項目的有效權限包含它所有上層資料夾給的權限（取最高的角色） | §6.1 | §2、§3、§6 | 只看自己和直接上層 |
| 協作 26 | 同一個項目的權限同時修改時，兩個改動都要留下，或其中一個明確失敗 | §8.4 | §4、§8 | 寫入前不再比一次版本 |
| 協作 59 | 改到有 code owner 的檔案時，每個這樣的檔案都要有任一位 owner 核准 | §3.1 | §3 | 只要有任何一位 code owner 核准 |
| 協作 72 | 衝突檔名由原檔名、日期、時間、修改者和副檔名組成 | §5.1 | §5、§7 | 時間用 UTC |
| 協作 84 | 最多留 500 版：存新版時刪掉最舊的 | §4.3 | §3、§4 | 先檢查上限再新增，實際留 501 版 |
| 自家規格 563 | 每筆不可能的組合有 ID、when 和必填的理由 why | §2.1 | §2 | 沒寫 why 也收 |
| 自家規格 427 | 檢查用完上限時，訊息寫出設定的名稱和現在的值；eventPath 重放另外寫明它用的是設定的 1/4 | §4.1 | §2、§4 | 寫成除以 4 之後的值 |
| 自家規格 94 | 名稱重複看整批寫入之後的狀態，不分大小寫 | §17.4 | §3、§4、§5 | 和寫入之前的名稱比 |
| 自家規格 404 | fold 形成循環時不產生折疊檢視，只回報診斷 | §17.4 | §4、§6 | 只擋直接併進自己 |
| 自家規格 397 | 只改 Lifecycle 元素的 key 不改變任何分析結果 | §8.5 | §4、§8 | 編譯時帶進 key |

### 17.2 電商

**電商 6**：更新數量時，商品不在車上就新增一筆；對到好幾筆時只改第一筆。

```text
車上有這個商品：
  有一筆「購物車」 line：
    line 的 商品 是 要更新的商品
車上有這個商品 成立 → 「改了數量」
車上有這個商品 不成立 → 「新增」
第一筆符合的位置
  從「購物車」取一筆 line
  只看：line 的 商品 是 要更新的商品
  順序：line 的位置，小的先
  用它的：line 的位置
結果是「改了數量」時：
  「購物車」改符合下面條件的每一筆 line
    line 的位置 是 第一筆符合的位置
    數量 變成：新數量
結果是「新增」時：
  「購物車」新增一筆：商品 要更新的商品、數量 新數量
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "cart",
    "type": { "type": "list", "ordered": true, "maxItems": 250,
      "fields": { "sku": { "type": "text" }, "quantity": { "type": "integer", "min": "1" } } } } }
{ "kind": "noun", "data": { "key": "updateSku", "type": { "type": "text" } } }
{ "kind": "noun", "data": { "key": "updateQuantity", "type": { "type": "integer", "min": "1" } } }
{ "kind": "operation",
  "data": { "key": "updateCart", "params": ["updateSku", "updateQuantity"],
    "outcomes": [{ "key": "changed", "kind": "success", "changes": ["cart"] }, { "key": "added", "kind": "success", "changes": ["cart"] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "updateCart", "kind": "condition" }],
    "expression": { "predicates": { "skuInCart": { "predicate": { "op": "exists", "list": "cart", "as": "line",
            "holds": { "op": "eq", "args": [{ "field": "sku", "of": "line" }, { "noun": "updateSku" }] } } } } },
    "decisionTable": { "key": "updateOrAdd", "inputs": ["skuInCart"], "outputs": [{ "key": "result", "type": { "outcome": true } }],
      "hitPolicy": "unique",
      "rules": [{ "key": "inCart", "when": { "skuInCart": true }, "then": { "result": "changed" } },
        { "key": "notInCart", "when": { "skuInCart": false }, "then": { "result": "added" } }] } } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "updateCart", "kind": "effect", "outcome": "changed" },
      { "operationId": "updateCart", "kind": "effect", "outcome": "added" }],
    "expression": { "formulas": { "firstMatch": { "type": { "type": "integer", "min": "1", "optional": true },
          "expression": { "op": "pick", "list": "cart", "as": "line",
            "where": { "op": "eq", "args": [{ "field": "sku", "of": "line" }, { "noun": "updateSku" }] },
            "orderBy": [{ "by": { "position": "line" } }], "of": { "position": "line" } } } },
      "effects": [{ "outcome": "changed",
          "set": { "cart": { "edit": { "change": { "as": "line",
                  "where": { "op": "eq", "args": [{ "position": "line" }, { "formula": "firstMatch" }] },
                  "set": { "quantity": { "noun": "updateQuantity" } } } } } } },
        { "outcome": "added",
          "set": { "cart": { "edit": { "add": [{ "record": { "sku": { "noun": "updateSku" }, "quantity": { "noun": "updateQuantity" } } }] } } } }] } } }
```

例子列：

```json
{ "values": { "cart": [{ "sku": "mug", "quantity": "1" }, { "sku": "pen", "quantity": "2" }, { "sku": "mug", "quantity": "3" }], "updateSku": "mug",
    "updateQuantity": "5" },
  "expect": { "outcome": "changed",
    "after.cart": [{ "sku": "mug", "quantity": "5" }, { "sku": "pen", "quantity": "2" }, { "sku": "mug", "quantity": "3" }] } }
{ "values": { "cart": [{ "sku": "pen", "quantity": "2" }], "updateSku": "mug", "updateQuantity": "1" },
  "expect": { "outcome": "added", "after.cart": [{ "sku": "pen", "quantity": "2" }, { "sku": "mug", "quantity": "1" }] } }
```

</details>

**電商 12**：結帳到期後，把保留的每一種商品加回庫存。

```text
結果是「到期」時：
  「庫存」改每一筆 item
    可賣數量 變成：item 的 可賣數量 ＋ 甲
      甲：
        「保留的明細」的每一筆 held
        只看：held 的 商品 是 item 的 商品
        加總：held 的 數量
  清空「保留的明細」
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "stock",
    "type": { "type": "list", "identity": "sku", "maxItems": 100,
      "fields": { "sku": { "type": "text" }, "onHand": { "type": "integer", "min": "0" } } } } }
{ "kind": "noun",
  "data": { "key": "reserved",
    "type": { "type": "list", "maxItems": 250,
      "fields": { "sku": { "type": "ref", "list": "stock" }, "quantity": { "type": "integer", "min": "1" } } } } }
{ "kind": "operation",
  "data": { "key": "expireCheckout", "initiator": "environment",
    "outcomes": [{ "key": "expired", "kind": "success", "changes": ["stock", "reserved"] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "expireCheckout", "kind": "effect", "outcome": "expired" }],
    "expression": { "effects": [{ "outcome": "expired",
          "set": { "stock": { "edit": { "change": { "as": "item",
                  "set": { "onHand": { "op": "add",
                      "args": [{ "field": "onHand", "of": "item" },
                        { "op": "sum", "list": "reserved", "as": "held",
                          "where": { "op": "eq", "args": [{ "field": "sku", "of": "held" }, { "field": "sku", "of": "item" }] },
                          "of": { "field": "quantity", "of": "held" } }] } } } } }, "reserved": { "edit": { "remove": {} } } } }] } } }
```

例子列：

```json
{ "values": { "stock": [{ "sku": "mug", "onHand": "0" }, { "sku": "pen", "onHand": "7" }],
    "reserved": [{ "sku": "mug", "quantity": "2" }, { "sku": "mug", "quantity": "1" }] },
  "expect": { "outcome": "expired", "after.stock": [{ "sku": "mug", "onHand": "3" }, { "sku": "pen", "onHand": "7" }], "after.reserved": [] } }
```

</details>

**電商 33**：「重複 4 個月」的折價券，套用在從第一次使用起 4 個月內的帳單。

```text
優惠結束日 ＝ 第一次使用日 加 重複幾個月 個月（不存在時取那個月最後一天）
這張帳單有折扣：
  帳單日期 大於或等於 第一次使用日
  帳單日期 小於 優惠結束日
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun", "data": { "key": "firstUsedOn", "type": { "type": "date" } } }
{ "kind": "noun", "data": { "key": "couponMonths", "type": { "type": "integer", "min": "1", "max": "36" } } }
{ "kind": "noun", "data": { "key": "invoiceDate", "type": { "type": "date" } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "couponEndsOn": { "type": { "type": "date" },
          "expression": { "op": "addDate", "arg": { "noun": "firstUsedOn" }, "months": { "noun": "couponMonths" }, "overflow": "clip" } } },
      "predicates": { "couponApplies": { "predicate": { "op": "all",
            "args": [{ "op": "gte", "args": [{ "noun": "invoiceDate" }, { "noun": "firstUsedOn" }] },
              { "op": "lt", "args": [{ "noun": "invoiceDate" }, { "formula": "couponEndsOn" }] }] } } } } } }
```

例子列：

```json
{ "values": { "firstUsedOn": "2026-07-01", "couponMonths": "4", "invoiceDate": "2026-10-30" }, "expect": { "couponApplies": true } }
{ "values": { "firstUsedOn": "2026-07-01", "couponMonths": "4", "invoiceDate": "2026-11-01" }, "expect": { "couponApplies": false } }
{ "values": { "firstUsedOn": "2026-10-31", "couponMonths": "4", "invoiceDate": "2027-02-28" }, "expect": { "couponApplies": false } }
```

</details>

### 17.3 排程

**排程 06**：每月 15 日和 30 日、共 5 次：不存在的日期略過，也不算進次數。

```text
每一次的日期
  從 開始日 到 開始日 加 次數 × 2 個月（不存在時取那個月最後一天） 的每一個值 day
  只看：day 的 值 的日 在 每月的哪幾日 裡
  順序：day 的 值，小的先
  取前 次數 筆
  各寫成一筆：
    值：day 的 值
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun", "data": { "key": "startsOn", "type": { "type": "date" } } }
{ "kind": "noun", "data": { "key": "monthDays", "type": { "type": "set", "of": { "type": "integer", "min": "1", "max": "31" } } } }
{ "kind": "noun", "data": { "key": "occurrenceCount", "type": { "type": "integer", "min": "1", "max": "100" } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "occurrences": { "type": { "type": "list", "ordered": true, "maxItems": 100,
            "fields": { "value": { "type": "date" } } },
          "expression": { "op": "collect",
            "list": { "range": [{ "noun": "startsOn" },
                { "op": "addDate", "arg": { "noun": "startsOn" },
                  "months": { "op": "mul", "args": [{ "noun": "occurrenceCount" }, { "literal": { "type": "integer", "value": "2" } }] },
                  "overflow": "clip" }] }, "as": "day",
            "where": { "op": "contains",
              "args": [{ "noun": "monthDays" }, { "op": "datePart", "arg": { "field": "value", "of": "day" }, "part": "day" }] },
            "orderBy": [{ "by": { "field": "value", "of": "day" } }], "limit": { "noun": "occurrenceCount" },
            "of": { "record": { "value": { "field": "value", "of": "day" } } } } } } } } }
```

例子列：

```json
{ "values": { "startsOn": "2007-01-15", "monthDays": ["15", "30"], "occurrenceCount": "5" },
  "expect": { "occurrences": [{ "value": "2007-01-15" }, { "value": "2007-01-30" }, { "value": "2007-02-15" }, { "value": "2007-03-15" },
      { "value": "2007-03-30" }] } }
{ "values": { "startsOn": "2026-01-31", "monthDays": ["31"], "occurrenceCount": "4" },
  "expect": { "occurrences": [{ "value": "2026-01-31" }, { "value": "2026-03-31" }, { "value": "2026-05-31" }, { "value": "2026-07-31" }] } }
```

</details>

**排程 72**：計費日是 31 日時，沒有 31 日的月份在最後一天計費，之後回到 31 日。

```text
計費日清單
  從 0 到 期數 － 1 的每一個值 k
  順序：k 的 值，小的先
  各寫成一筆：
    值：計費日 加 k 的 值 個月（不存在時取那個月最後一天）
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun", "data": { "key": "billingAnchor", "type": { "type": "date" } } }
{ "kind": "noun", "data": { "key": "periodCount", "type": { "type": "integer", "min": "1", "max": "120" } } }
{ "kind": "rule",
  "data": { "expression": { "formulas": { "billingDates": { "type": { "type": "list", "ordered": true, "maxItems": 120,
            "fields": { "value": { "type": "date" } } },
          "expression": { "op": "collect",
            "list": { "range": [{ "literal": { "type": "integer", "value": "0" } },
                { "op": "sub", "args": [{ "noun": "periodCount" }, { "literal": { "type": "integer", "value": "1" } }] }] }, "as": "k",
            "orderBy": [{ "by": { "field": "value", "of": "k" } }],
            "of": { "record": { "value": { "op": "addDate", "arg": { "noun": "billingAnchor" }, "months": { "field": "value", "of": "k" },
                  "overflow": "clip" } } } } } } } } }
```

例子列：

```json
{ "values": { "billingAnchor": "2026-01-31", "periodCount": "4" },
  "expect": { "billingDates": [{ "value": "2026-01-31" }, { "value": "2026-02-28" }, { "value": "2026-03-31" }, { "value": "2026-04-30" }] } }
```

</details>

### 17.4 自家規格

**自家規格 94**：名稱重複看整批寫入之後的狀態，不分大小寫。

```text
寫入之後的定義
  先放：
    「定義」的每一筆 d
    只看：
      沒有任何一筆「這一批寫入」 w 符合：
        w 的 編號 是 d 的 編號
  接上：
    「這一批寫入」的每一筆 w
    只看：有 w 的 鍵
要成立，否則回「名稱重複」：
  「寫入之後的定義」的每一筆 a
  都要：
    甲 是 1
      甲：
        「寫入之後的定義」有幾筆 b
        只看：b 的 鍵（不分大小寫） 是 a 的 鍵（不分大小寫）
結果是「已寫入」時：
  定義 變成：寫入之後的定義
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "definitions", "type": { "type": "list", "identity": "id", "fields": { "id": { "type": "text" }, "key": { "type": "text" } } } } }
{ "kind": "noun",
  "data": { "key": "batchWrites",
    "type": { "type": "list", "identity": "id", "fields": { "id": { "type": "text" }, "key": { "type": "text", "optional": true } } } } }
{ "kind": "operation",
  "data": { "key": "writeBatch", "params": ["batchWrites"],
    "outcomes": [{ "key": "nameTaken", "kind": "failure", "changes": [] }, { "key": "written", "kind": "success", "changes": ["definitions"] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "writeBatch", "kind": "condition", "outcome": "nameTaken", "predicate": "namesUnique" },
      { "operationId": "writeBatch", "kind": "effect", "outcome": "written" }],
    "expression": { "formulas": { "definitionsAfter": { "type": { "type": "list", "identity": "id",
            "fields": { "id": { "type": "text" }, "key": { "type": "text" } } },
          "expression": { "op": "concat",
            "args": [{ "op": "collect", "list": "definitions", "as": "d",
                "where": { "op": "not",
                  "args": [{ "op": "exists", "list": "batchWrites", "as": "w",
                      "holds": { "op": "eq", "args": [{ "field": "id", "of": "w" }, { "field": "id", "of": "d" }] } }] } },
              { "op": "collect", "list": "batchWrites", "as": "w", "where": { "op": "isPresent", "args": [{ "field": "key", "of": "w" }] } }] } } },
      "predicates": { "namesUnique": { "predicate": { "op": "forall", "list": { "formula": "definitionsAfter" }, "as": "a",
            "holds": { "op": "eq",
              "args": [{ "op": "count", "list": { "formula": "definitionsAfter" }, "as": "b",
                  "where": { "op": "eq",
                    "args": [{ "op": "lower", "arg": { "field": "key", "of": "b" }, "letters": "ascii" },
                      { "op": "lower", "arg": { "field": "key", "of": "a" }, "letters": "ascii" }] } },
                { "literal": { "type": "integer", "value": "1" } }] } } } },
      "effects": [{ "outcome": "written", "set": { "definitions": { "formula": "definitionsAfter" } } }] } } }
```

例子列：

```json
{ "values": { "definitions": [{ "id": "d1", "key": "orderId" }], "batchWrites": [{ "id": "d1" }, { "id": "d2", "key": "orderID" }] },
  "expect": { "outcome": "written", "after.definitions": [{ "id": "d2", "key": "orderID" }] } }
{ "values": { "definitions": [], "batchWrites": [{ "id": "d1", "key": "orderId" }, { "id": "d2", "key": "orderID" }] },
  "expect": { "outcome": "nameTaken" } }
```

</details>

**自家規格 404**：fold 形成循環時不產生折疊檢視，只回報診斷。

```text
要成立，否則回「fold 有循環」：
  沒有任何一筆「狀態」 s 符合：
    從 s 的 併進 開始沿「併進」一直走，有一筆 t：
      t 的 編號 是 s 的 編號
結果是「已產生」時：
  折疊檢視 變成
    「狀態」的每一筆 s
    各寫成一筆：
      狀態：s 的 編號
      顯示成：
        從 s 的 編號 開始沿「併進」一直走，取一筆 t
        順序：t 的位置，大的先
        用它的：t 的 編號
```

<details><summary>完整的 JSON 和例子列</summary>

```json
{ "kind": "noun",
  "data": { "key": "states",
    "type": { "type": "list", "identity": "id", "maxItems": 200,
      "fields": { "id": { "type": "text" }, "foldsInto": { "type": "ref", "list": "states", "optional": true } } } } }
{ "kind": "noun",
  "data": { "key": "foldedView",
    "type": { "type": "list", "identity": "state", "fields": { "state": { "type": "text" }, "shownAs": { "type": "text" } } } } }
{ "kind": "operation",
  "data": { "key": "buildFoldedView",
    "outcomes": [{ "key": "foldCycle", "kind": "failure", "changes": [] },
      { "key": "built", "kind": "success", "changes": [], "returns": ["foldedView"] }] } }
{ "kind": "rule",
  "data": { "anchors": [{ "operationId": "buildFoldedView", "kind": "condition", "outcome": "foldCycle", "predicate": "noFoldCycle" },
      { "operationId": "buildFoldedView", "kind": "effect", "outcome": "built" }],
    "expression": { "predicates": { "noFoldCycle": { "predicate": { "op": "not",
            "args": [{ "op": "exists", "list": "states", "as": "s",
                "holds": { "op": "exists", "list": { "walk": { "list": "states", "to": "foldsInto" }, "start": { "field": "foldsInto", "of": "s" } },
                  "as": "t", "holds": { "op": "eq", "args": [{ "field": "id", "of": "t" }, { "field": "id", "of": "s" }] } } }] } } },
      "effects": [{ "outcome": "built",
          "set": { "foldedView": { "op": "collect", "list": "states", "as": "s",
              "of": { "record": { "state": { "field": "id", "of": "s" },
                  "shownAs": { "op": "pick", "list": { "walk": { "list": "states", "to": "foldsInto" }, "start": { "field": "id", "of": "s" } },
                    "as": "t", "orderBy": [{ "by": { "position": "t" }, "direction": "desc" }], "of": { "field": "id", "of": "t" } } } } } } }] } } }
```

例子列：

```json
{ "values": { "states": [{ "id": "a", "foldsInto": "b" }, { "id": "b", "foldsInto": "c" }, { "id": "c" }] },
  "expect": { "outcome": "built",
    "after.foldedView": [{ "state": "a", "shownAs": "c" }, { "state": "b", "shownAs": "c" }, { "state": "c", "shownAs": "c" }] } }
{ "values": { "states": [{ "id": "a", "foldsInto": "b" }, { "id": "b", "foldsInto": "c" }, { "id": "c", "foldsInto": "a" }] },
  "expect": { "outcome": "foldCycle" } }
```

</details>

### 17.5 補了之後仍然寫不出來的

**自家規格 18 條**

| 編號 | 規則 | 為什麼 |
| --- | --- | --- |
| 84、147 | 單位字串、步驟字串怎麼解析成結構 | 文法解析 |
| 344–347、349、351 | 從一段文字取出每個數字，再和字面值比 | 要取出「每一段」；比對的部分寫得出來 |
| 161 | 匯出的檔案能被標準的 Gherkin parser 解析 | 由外部工具判斷，屬於測試 |
| 90 | 由型別的格點和範圍產生 JSON Schema 的 `pattern` | 產生樣式的演算法 |
| 533、534 | 路徑摘要的位元組編碼 | 雜湊和 base32；「路徑相同摘要就相同」寫得出來 |
| 106 | 整棵運算式的單位推算 | 沿著樹由下往上計算 |
| 528 | 每個事件效果各一個最短的案例 | 最短路徑 |
| 324、325 | 抽樣的樣本怎麼分布、反例怎麼縮小 | 引擎的演算法；「每次結果相同」寫得出來 |
| 592 | 檢查結果用區域表示，不逐一列舉 | 說的是表示法，沒有值可以比 |
| 202 | 寫到一半當機不會留下一半 | 只寫得成「一次做完」的假設 |

**三個領域 4 條**

| 編號 | 規則 | 為什麼 |
| --- | --- | --- |
| 電商 20 | 不能合併的折扣選最省的一組 | 單選寫得出來，選一組要列舉組合 |
| 排程 94 | 雇主不能讓員工一直休不到假 | 「最後一定會」 |
| 協作 75 | 先寫暫存檔再換上去 | 要檢查的是中途當機 |
| 協作 109 | 通知在一天內消失 | 條件寫得出來，「一天內一定會」寫不出來 |
