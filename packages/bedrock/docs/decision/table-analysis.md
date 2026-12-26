# 決策表的分析、比較和 mutant

決策表的格式和 match 見[決策表的格式](table-format.md)。這份文件說明 `define` 之後可以做的三件事：

- `analyzeDecisionTable`：缺口、重疊、矛盾、到不了和不會生效的規則、每條規則和每個輸出值的區域。
- `compareDecisionTables`：兩張表的行為差異。
- `generateDecisionTableMutants`、`assessDecisionTableMutants`：產生只改一處數值的 mutant，對一組測試向量判斷有沒有被抓到。

三者都用方塊代數精確計算：一個方塊是每一欄一個集合的直積，boolean、enum 欄是值的集合，數值欄是格點上的區間的聯集。結果是完整列出的區域，不列舉組合，所以沒有界的數值欄也能分析。

## 可能的值域和區域

**可能的值域**是每一欄的值域（包括 `min`、`max`）的直積，減掉宣告的不可能的組合，再減掉呼叫端傳入的 `exclude`。分析、比較和 mutant 的判斷都只看可能的值域；落在不可能的組合裡的輸入和 match 一樣是值域之外，不是缺口。

`exclude` 是額外排除的區域，寫法和規則的 `when` 相同，例如有些狀態的組合不可能同時出現時，把它們傳進來，缺口就不會列出這些組合。`exclude` 的檢查和 `when` 相同，錯誤的 diagnostic 的 path 是 `["exclude", <索引>, ...]`。

**區域**是互不相交的方塊的陣列，每個方塊寫成和 `when` 相同的條件：

- `optional` 的欄（D498 (1)）：沒有值寫 `{ "absent": true }`，排在最後；有值的部分是全部的值時寫 `{ "absent": false }`。整欄包括沒有值時才不寫。見證裡沒有值也寫 `{ "absent": true }`。mutant 不改這種條件。
- 沒寫的欄是整欄（包括欄的範圍）。`{}` 是整個值域，`[]` 是空的區域。
- 數值寫成格點上的閉區間 `{ "gte", "lte" }`，和欄的 `min`、`max` 相同的那一邊不寫；只有一個值時寫成那個值；多段時寫成陣列。數值是正規形式（D369）。
- enum 照 `values` 的順序，boolean 照 `true`、`false` 的順序；只有一個值時不寫成陣列。

方塊互不相交，所以一組輸入最多落在一個方塊裡。區域可以直接當成 `exclude` 傳回去，也可以拿每個方塊的值去 match。同一個區域有很多種切法，方塊的切法和順序不是格式的一部分，只有涵蓋的輸入是。

## analyzeDecisionTable

```text
analyzeDecisionTable(table: ValidatedDecisionTable, options?: { exclude?: DecisionTableWhen[] }): DecisionTableAnalysis
```

每一項都依 hit policy 的意思判斷（[決策表的格式](table-format.md)的「hit policy 和 match 的結果」），而且只看可能的值域：

| 欄位 | 意思 |
| --- | --- |
| `possible` | 可能的值域 |
| `gaps` | 沒有規則命中的輸入 |
| `overlaps` | 只在 `unique` 下：命中兩條以上、輸出全部相同的輸入，依那組規則分組 |
| `contradictions` | 決定結果的那組規則輸出不同的輸入，依那組規則分組；`first` 下一定是空的 |
| `rules[].matches` | 這條規則的條件成立的輸入 |
| `rules[].decides` | 這條規則在決定結果的那組規則裡的輸入 |
| `unreachable` | `matches` 是空的規則 |
| `ineffective` | `matches` 不空、`decides` 是空的規則：`first` 下被前面的規則蓋住，`deny-overrides` 下每次都被 deny 規則蓋過 |
| `outputs` | 輸出名稱 → 每一組值（`values`）和它的區域 |
| `gap`、`contradiction` | 有沒有缺口、有沒有矛盾，有的時候附一組見證（寫法和 match 的輸入相同） |
| `boxes` | 方塊代數的工作集最多同時有幾個方塊 |

分組照規則的順序排；`rules` 照規則的順序；`outputs` 裡每一組的值照規則裡第一次出現的順序，各組再照這個順序排（第一個不同的值在前的先列，前面都相同時少的先列），只列區域不空的組。

**輸出的區域依值的集合分組，只看那一個輸出**：每個可能的輸入（缺口除外）依決定結果的那組規則在這個輸出上給出的值的集合分組。決定的輸入是一個值；矛盾的輸入在這個輸出上一致時也是一個值，例如兩條規則的 `action` 不同、`event` 都是 `none` 時，那些輸入在 `event` 的 `{none}` 組；不一致時是多個值，例如兩條規則在同一個輸入上給 `A` 和 `B`，那個輸入在 `{A, B}` 組。所以缺口和 `outputs` 裡同一個輸出的各組剛好分割可能的值域。呼叫端可以拿任意一組值 V 判斷：集合 ⊆ V 的區域一定給 V 裡的值，集合和 V 沒有交集的區域一定不給，其他區域不一定。

### 狀態

| `status` | 意思 | 列出的欄位 |
| --- | --- | --- |
| `complete` | 方塊代數算完 | 上表全部 |
| `fallback` | 方塊代數超過預算，缺口和矛盾改用 solver 判斷 | `gap`、`contradiction`、`boxes`，加上已經算完的 `possible`、`rules[].matches`、`unreachable` |
| `incomplete` | solver 也超過預算，`gap` 或 `contradiction` 是 `{ "exists": "unknown" }` | 同 `fallback` |

`fallback` 的 `gap`、`contradiction` 和方塊代數一樣精確：solver 只在格點上找值，找到時附見證，證明不存在時是 `{ "exists": false }`。`first` 沒有矛盾，不需要 solver。

### 預算

| 項目 | 數值 | 超過時 |
| --- | --- | --- |
| 工作集的方塊數 | 100,000 | 改用 solver |
| 方塊代數的計算量 | 20,000,000 | 改用 solver |
| solver 的計算量（缺口、矛盾各一份） | 2,000,000 | `incomplete` |

工作集是正在計算的那一份方塊清單：可能的值域、一條規則的 `matches`，或依命中的規則切開的可能的值域，取最大的一份。

計算量照實際的工作計：數值欄的一次交集或差集是兩邊的區間數（區間的聯集照下界的順序同時走兩邊，線性時間），boolean、enum 欄的一次運算是 1 加上每 1,024 個值一單位（遮罩的大小），組出一個方塊是欄數，合併方塊時每一格同樣照區間數或遮罩的大小計。所以很多段的聯集、很大的 enum 都會照比例用掉預算，不會在預算內花上幾十秒。

比較（`compareDecisionTables`）和 mutant 的判斷（`assessDecisionTableMutants`）用同樣的上限：比較的兩張表共用一份；mutant 的判斷是全部的 mutant 和全部的向量共用一份（向量在原本的表上 match 一次算規則數，每個 mutant 對每個向量的檢查算 1 單位，必要時加上命中規則的數量），用完之後還沒被向量抓到的 mutant 都是 `unknown`。

數值是實作細節，依下面的量測決定：在預算內完成的表都在 1 秒以內，用完預算的情形也在幾秒內回答（改用 solver、`incomplete` 或 `unknown`）。

### 量測

2026-12-10，本機（Linux，12 核，Node 24.20.0），`pnpm --filter bedrock run benchmark:decision-table`，每項取三次的中位數：

| 表 | 規則 | 狀態 | 方塊數 | 時間 |
| --- | --- | --- | --- | --- |
| 狀態 × 操作（`fixtures/decision/tables/project-state-operations.json`），unique | 64 | complete | 141 | 1.9 ms |
| 同上，deny-overrides | 64 | complete | 141 | 1.4 ms |
| git 失敗的處理（`fixtures/decision/tables/git-failure.json`） | 12 | complete | 17 | 0.3 ms |
| 同上，拿掉後來加的兩條規則 | 10 | complete | 16 | 0.1 ms |
| 級距表：一個 decimal 欄分成 1,000 段 | 1,000 | complete | 1,143 | 33 ms |
| 權限矩陣：三個 enum 欄（50 × 20 × 10），每條規則一格 | 1,000 | complete | 1,701 | 35 ms |
| 隨機：3 個沒有界的 integer 欄、2 個 enum 欄，first | 1,000 | complete | 1,345 | 40 ms |
| 同上，unique | 1,000 | fallback | 106,278 | 464 ms |
| 同上，deny-overrides | 1,000 | fallback | 100,689 | 370 ms |
| 隨機：2 個 integer 欄、1 個 enum 欄，unique | 100 | complete | 8,367 | 262 ms |

依實際規格寫的表（狀態 × 操作、級距、矩陣）都在預算內完成；超過預算的是隨機產生、條件互相重疊的大表，unique 和 deny-overrides 下每一組命中的規則都要切成自己的方塊，first 只切到第一條命中的規則，所以小得多。

比較（和自己比，最壞的情形：每一組都要比）和 mutant 的判斷（沒有向量，預設 200 個）：

| 表 | 比較 | mutant 的判斷 |
| --- | --- | --- |
| 級距表 1,000 段 | complete，60 ms | 200 個（都是 survived），24 ms |
| 權限矩陣 1,000 條規則 | complete，61 ms | 沒有數值欄，0 個 |
| 隨機：2 個 integer 欄、1 個 enum 欄，unique，100 條規則 | complete，122 ms | 200 個（都是 equivalent），103 ms |

review 找到的三種情形（修正前預算只算欄數、聯集的交集是兩層迴圈、比較兩兩配對、每個 mutant 重新 define 和完整比較）：

| 情形 | 修正前 | 修正後 |
| --- | --- | --- |
| 1 個沒有界的 integer 欄，300 條規則，每條是 300 個點的聯集 | 分析 62 秒（complete）、比較 125 秒、200 個 mutant 21 秒 | 分析 0.6 秒（incomplete：缺口 unknown，沒有矛盾）、比較 0.35 秒（incomplete）、mutant 0.09 秒（complete：survived 1、equivalent 199） |
| 300,000 個值的 enum 欄加一個 integer 欄，20 + 20 條規則 | 13.4 秒（其中 12.9 秒把遮罩轉成字串） | 0.44 秒（complete，441 個方塊） |
| 同上，30 + 30 條規則 | 28.9 秒 | 0.93 秒（complete，961 個方塊） |
| 3 個 enum 欄各 44 個值，132 條規則，輸出都相同，和自己比較 | 108 秒 | 1.2 秒（complete，沒有差異） |

第二輪 review 找到的兩種情形（去重對每個候選重新整理整格、向量的檢查不計預算）：

| 情形 | 修正前（`9b693b14`） | 修正後 |
| --- | --- | --- |
| 一格是 K 個相鄰的點，產生和判斷 mutant | K = 1,000／2,000／4,000／8,000：0.49／1.9／7.6／31.2 秒，只有 2 個 mutant | 產生 3～9 ms、判斷 20～96 ms（到上限 200 個，被其他點蓋住的是 equivalent） |
| 一格是 K 個互相重疊的區間，產生 mutant | K = 2,000／4,000：20.7／83.5 秒 | 5／10 ms |
| 1,000 段的級距表，向量在每段中間，200 個 mutant | 500／2,000 個向量：2.8／11.3 秒 | 0.11／0.24 秒 |

修正前的數字是 review 和本機在修正前的版本上量到的；修正後是 2026-12-10 本機的 benchmark。

### 例子

```json
{
	"inputs": {
		"weight": { "type": "decimal", "scale": 1, "min": "0" },
		"zone": { "type": "enum", "values": ["near", "far"] }
	},
	"outputs": { "fee": { "type": "integer" } },
	"hitPolicy": "unique",
	"rules": [
		{ "id": "light", "when": { "weight": { "lte": "5" } }, "then": { "fee": "60" } },
		{ "id": "heavy", "when": { "weight": { "gt": "5.5" } }, "then": { "fee": "120" } },
		{ "id": "farHeavy", "when": { "zone": "far", "weight": { "gte": "10" } }, "then": { "fee": "200" } }
	]
}
```

分析的結果：

```json
{
	"success": true,
	"status": "complete",
	"boxes": 5,
	"gap": { "exists": true, "witness": { "weight": { "type": "decimal", "value": "5.1" }, "zone": { "type": "enum", "value": "near" } } },
	"contradiction": { "exists": true, "witness": { "weight": { "type": "decimal", "value": "10" }, "zone": { "type": "enum", "value": "far" } } },
	"possible": [{}],
	"rules": [
		{ "id": "light", "matches": [{ "weight": { "lte": "5" } }], "decides": [{ "weight": { "lte": "5" } }] },
		{ "id": "heavy", "matches": [{ "weight": { "gte": "5.6" } }], "decides": [{ "weight": { "gte": "5.6" } }] },
		{ "id": "farHeavy", "matches": [{ "weight": { "gte": "10" }, "zone": "far" }], "decides": [{ "weight": { "gte": "10" }, "zone": "far" }] }
	],
	"unreachable": [],
	"gaps": [{ "weight": { "gte": "5.1", "lte": "5.5" } }],
	"overlaps": [],
	"contradictions": [{ "rules": ["heavy", "farHeavy"], "region": [{ "weight": { "gte": "10" }, "zone": "far" }] }],
	"ineffective": [],
	"outputs": {
		"fee": [
			{ "values": [{ "type": "integer", "value": "60" }], "region": [{ "weight": { "lte": "5" } }] },
			{ "values": [{ "type": "integer", "value": "120" }], "region": [{ "weight": { "gte": "5.6", "lte": "9.9" } }, { "weight": { "gte": "10" }, "zone": "near" }] },
			{ "values": [{ "type": "integer", "value": "120" }, { "type": "integer", "value": "200" }], "region": [{ "weight": { "gte": "10" }, "zone": "far" }] }
		]
	}
}
```

推理只在格點上：scale 1 的 `lte 5` 和 `gt 5.5` 之間缺 `5.1` 到 `5.5`；scale 0 的 `lt 1000` 和 `gte 1000` 之間沒有缺口，scale 2 的 `lte 999` 和 `gte 1000` 之間缺 `999.01` 到 `999.99`。

### 失敗的結果

`{ "success": false, "diagnostics": [...] }`：

| code | 什麼時候 |
| --- | --- |
| `DEFINITION_NOT_VALIDATED` | 傳入的不是 `defineDecisionTable` 產生的 handle |
| `QUERY_INVALID` | 選項不是物件、有不認得的選項、不是純 JSON；mutant 的 `limit` 或測試向量寫錯 |
| `INSPECTION_LIMIT` | 選項大到檢查的工作量用完 |
| `SCHEMA_INVALID`、`INPUT_NOT_FOUND`、`CELL_INVALID` | `exclude` 寫錯，和 define 檢查 `when` 的結果相同 |
| `COMPARISON_INPUT_DOMAIN`、`COMPARISON_OUTPUT_DOMAIN` | 比較的兩張表輸入欄或輸出不同（見下面） |

## compareDecisionTables

```text
compareDecisionTables(before: ValidatedDecisionTable, after: ValidatedDecisionTable, options?: { exclude?: DecisionTableWhen[] }): DecisionTableComparison
```

兩張表的輸入欄要同名、值域相同（數值的種類、scale、幣別和範圍依數學上的值相同，enum 的值的集合相同，順序可以不同），否則是 `COMPARISON_INPUT_DOMAIN`；輸出要同名，否則是 `COMPARISON_OUTPUT_DOMAIN`。輸出的型別可以不同，值依數學上的值比較，money 另外比幣別。`exclude` 從兩邊一起排除。

每一組輸入在一張表上的結果是 `outside`（不可能的組合或排除的區域）、`gap`、`contradiction`，或 `decided` 加上輸出。結果不同的輸入依兩邊的結果分組：

| `kind` | 之前 → 之後 |
| --- | --- |
| `output-changed` | 決定 → 決定，輸出不同 |
| `coverage-gained` | 缺口或值域之外 → 決定或矛盾 |
| `coverage-lost` | 決定或矛盾 → 缺口或值域之外 |
| `contradiction-added` | 決定 → 矛盾 |
| `contradiction-removed` | 矛盾 → 決定 |
| `domain-changed` | 缺口 ↔ 值域之外 |

```text
{ "success": true, "status": "complete", "boxes": 5, "differences": [{ "kind": "...", "before": <結果>, "after": <結果>, "region": <區域> }] }
```

上面的例子把 `heavy` 改成 `gt 5`、拿掉 `farHeavy` 之後比較：

```json
[
	{ "kind": "contradiction-removed", "before": { "status": "contradiction" }, "after": { "status": "decided", "outputs": { "fee": { "type": "integer", "value": "120" } } }, "region": [{ "weight": { "gte": "10" }, "zone": "far" }] },
	{ "kind": "coverage-gained", "before": { "status": "gap" }, "after": { "status": "decided", "outputs": { "fee": { "type": "integer", "value": "120" } } }, "region": [{ "weight": { "gte": "5.1", "lte": "5.5" } }] }
]
```

`status` 是 `complete` 而且 `differences` 是空的，才表示兩張表在每一組可能的輸入上結果都相同。`incomplete` 是方塊代數超過預算（預算和分析相同），`differences` 只列出已經找到的部分。

## mutant

```text
generateDecisionTableMutants(table: ValidatedDecisionTable, options?: { limit?: number }): DecisionTableMutants
assessDecisionTableMutants(table: ValidatedDecisionTable, vectors: DecisionTableVector[], options?: { exclude?: DecisionTableWhen[], limit?: number }): DecisionTableMutantAssessment
```

**產生**：每個 mutant 只改規則條件裡的一處數值，照規則、欄、聯集裡的條件的順序：

| 改的地方 | 改法 |
| --- | --- |
| 單一的值 `"v"` | 當成閉區間 v～v：下端往下一個格點（`decrease`，改成 `{ "gte": v−格點, "lte": v }`）、上端往上一個格點（`increase`，改成 `{ "gte": v, "lte": v+格點 }`）；往內移會變空，不產生 |
| 區間的一邊 `gt`、`gte`、`lt`、`lte` | 往下、往上一個格點，開閉互換（`toggle`：`gt` ↔ `gte`、`lt` ↔ `lte`） |

改了之後下界大於上界的不產生，所以每個 mutant 都 define 得過。不可能的組合、boolean 和 enum 的儲存格不改：mutant 量的是例子對規則的強度，改不可能的組合會讓例子落進值域之外。例如「件數 = 3」產生「件數 2～3」「件數 3～4」，不產生「件數 = 2」「件數 = 4」。在格點上 `gt v` 和 `gte v+格點` 相同，開閉互換常和某個 ±格點的改法一樣。去重只看被改的那一個條件：把它換成格點上、欄的範圍裡的閉區間，同一條規則、同一欄、同一個條件相同的 mutant 只留第一個，例如 integer 欄的 `lt 50` 往上一格的 `lt 51` 和開閉互換的 `lte 50` 只留 `lt 51`；和原本那個條件相同的不產生，例如單一的值是欄的 `min` 時往下的那一個（v−格點～v 裁到欄的範圍之後就是 v），或區間的端點在欄的範圍外時。聯集裡被其他條件蓋住、改了也不影響結果的 mutant 照樣產生，判斷時是 `equivalent`。每個候選只花常數時間，產生 mutant 的工作量和表格裡數值條件的個數成正比（define 已經限制表格的大小），而且只產生到上限為止。每個 mutant 帶 `rule`、`path`（例如 `["rules", 1, "when", "count", 0]`，區間多一層 `gt` 這類 key）、`change`、`before`、`after`（`{ bound, value }`：單一的值的 `before.bound` 是 `value`，`after` 是移動的那一端，往下是 `gte`、往上是 `lte`）和改過的 `table`。最多 `limit` 個（預設 200），還有更多時 `truncated` 是 `true`。

**判斷**：測試向量是 `{ inputs, outputs }`，`inputs` 的寫法和 match 相同，`outputs` 可以只寫一部分的輸出。向量在一張表上**一致**，是 match 決定結果、而且寫出的每個輸出依數學上的值相同。

| `verdict` | 意思 |
| --- | --- |
| `killed` | 有一個在原本的表上一致的向量，在 mutant 上不一致；`vector` 是第一個這樣的向量的索引 |
| `equivalent` | 沒有被抓到，但比較證明每一組可能的輸入（扣掉 `exclude`）結果都相同，不算存活 |
| `survived` | 沒有被抓到，`witness` 是一組分辨得出來的輸入和兩邊的結果 |
| `unknown` | 沒有被抓到，比較又超過預算，不知道是否等價；這時 `status` 是 `incomplete` |

向量的寫法錯誤是 `QUERY_INVALID`，path 是 `["vectors", <索引>, ...]`：不是 `{ inputs, outputs }`、`inputs` 少了某一欄或有表格沒有的欄、`outputs` 有表格沒有的輸出、輸出不是字面值。值不在欄的值域裡（種類不對、超出範圍、不在 enum 的值裡）不是錯誤，只是那個向量在任何表上都不一致。

判斷分兩步，共用同一份預算：先對全部的 mutant 做向量的檢查，再對沒被抓到的做比較。向量在原本的表上各 match 一次、記下完整的命中規則；檢查一個 mutant 時只重新算被改的那一個條件是否命中（第一次用到那一格時花那一格的大小），命中與否變了才用只差一條規則的命中規則重新判斷。比較只看新舊條件的對稱差：mutant 只改一條規則，其他輸入的結果不會變；原本的表的可能的值域只算一次，所有的 mutant 共用；整理 mutant 的那一格照格子的大小計入預算。向量的檢查途中用完預算時，全部沒被抓到的 mutant 都是 `unknown`。
