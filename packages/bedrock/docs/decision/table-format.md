# 決策表的格式

> **格式版本 2**（`DECISION_FORMAT_VERSION`）。這個版本號涵蓋 `bedrock/decision` 接受的兩種格式：決策表（這份文件）和 First Match 的決策圖（[wire-format.md](wire-format.md)）。物件本身不帶版本號；任何一種格式改變時版本號加一，並更新對應的文件。版本 2 加了可以沒有值的輸入欄（`optional`、儲存格的 `absent`，D498 (1)）；決策圖的格式沒有改變，版本 1 的資料在版本 2 意思不變。

決策表把條件寫成表格：每一列是一條規則，條件成立時給出每個輸出的值。`defineDecisionTable` 檢查格式並回傳 handle，`matchDecisionTable` 對一組輸入回傳命中的規則、狀態和輸出。分析整張表、比較兩張表和 mutant 見[決策表的分析、比較和 mutant](table-analysis.md)。決策表和決策圖是兩種獨立的格式，共用同一套純量型別、十進位和格點；決策圖的格式和行為不受影響。

## 表格

```text
{
  "inputs": { "<欄名>": <型別>, ... },
  "outputs": { "<輸出名稱>": <型別>, ... },
  "hitPolicy": "unique" | "first" | "deny-overrides",
  "deny": { "output": "<輸出名稱>", "values": [<值>, ...] },
  "rules": [{ "id": "<規則 ID>", "when": { "<欄名>": <儲存格>, ... }, "then": { "<輸出名稱>": <值>, ... } }],
  "infeasible": [{ "id": "<ID>", "when": { "<欄名>": <儲存格>, ... } }]
}
```

- `inputs`、`outputs` 各至少一個，名稱是不空的字串。名稱只是識別字，表格不帶說明文字。
- `deny` 只有 `deny-overrides` 要寫，而且一定要寫；其他 hit policy 寫了是錯誤。
- `rules` 的順序有意義（`first` 依這個順序）。可以是空的陣列。
- `infeasible` 選填，宣告不可能的組合；只有 ID 和條件，不帶理由。落在不可能的組合裡的輸入在值域之外，見下面「hit policy 和 match 的結果」。
- 規則和不可能的組合共用一個 ID 的集合，同一張表裡不能重複。
- 不認得的欄位一律拒絕，包括規則和不可能的組合上的說明或理由欄位。資料要是純 JSON：沒有循環、沒有 accessor、陣列沒有空洞。

## 型別

欄和輸出的型別是 bedrock 共用的那一套純量型別，和 `bedrock/expression` 相同；decision 的決策圖另外有的 `number` 不能用在決策表。

| 型別 | 欄位 | 值 |
| --- | --- | --- |
| `{ "type": "boolean" }` | | `true`、`false` |
| `{ "type": "integer" }` | `min`、`max` 選填 | 整數 |
| `{ "type": "decimal", "scale": s }` | `min`、`max` 選填 | `10^-s` 的格點上的值 |
| `{ "type": "money", "currency": "TWD", "scale": s }` | `min`、`max` 選填 | 金額，格點和 decimal 相同 |
| `{ "type": "enum", "values": [...] }` | | `values` 裡的一個字串 |

- `scale` 是 0 到 18 的整數；`currency` 是三個大寫英文字母。
- `min`、`max` 是十進位字串，依數學上的值判斷，要在型別的格點上（integer 的 `"2.0"` 也可以），`min` 不能大於 `max`。沒寫的一邊延伸到無限大。
- enum 的值是不重複的一行字串，去掉前後的空白之後不能是空的。
- 沒有單位：表格的每一欄只和自己比較，單位由產生表格的一方處理。
- **可以沒有值的欄**（D498 (1)）：輸入欄的型別加上 `"optional": true`，例如 `{ "type": "integer", "min": "0", "optional": true }`。沒有值是另外一種值，和 `false`、`"0"` 都不同，所以完整性檢查會問「沒有值時怎麼辦」。輸出一定有值，不能寫 `optional`；`optional` 只能是 `true`，不是的話就不寫。

## 儲存格

`when` 的 key 是欄名，值是那一欄的條件。沒寫的欄是任何值；沒寫 `when` 的規則對每一組輸入都成立。

| 欄的型別 | 單一的值 | 區間 |
| --- | --- | --- |
| boolean | `true`、`false` | 不能用 |
| enum | `values` 裡的字串 | 不能用 |
| integer、decimal、money | 十進位字串，例如 `"20000"`、`"0.5"` | `{ "gt" \| "gte": <下界>, "lt" \| "lte": <上界> }` |

- `optional` 的欄另外可以寫 `{ "absent": true }`（沒有值）和 `{ "absent": false }`（有值，不管是多少）；其他的欄寫了是 `CELL_INVALID`。單一的值和區間只在有值時成立；沒寫的欄是任何值，包括沒有值。
- 條件可以寫成陣列，表示聯集，例如 `["member", "admin"]`、`[{ "absent": true }, { "gte": "100" }]`、`["0", { "gte": "10" }]`。陣列不能是空的，也不能巢狀。
- 區間至少寫一邊，下界只能寫 `gt` 或 `gte` 其中一個，上界只能寫 `lt` 或 `lte` 其中一個；沒寫的一邊延伸到無限大。下界不能大於上界。
- 數值和區間的端點依數學上的值判斷（`"1.50"` 和 `"1.5"` 相同），要在欄的格點上：scale 2 的欄可以寫 `"1.250"`，不能寫 `"1.255"`。money 的值不另外寫幣別。
- 推理只在格點上：scale 0 的 `{ "lt": "1000" }` 和 `{ "gte": "1000" }` 之間沒有值；scale 2 的 `{ "lte": "999" }` 和 `{ "gte": "1000" }` 之間有 `999.01` 到 `999.99`。
- 欄的範圍外的值和空的區間（例如 `{ "gte": "3", "lt": "3" }`）可以寫，只是永遠不會成立。

## 輸出

- `then` 要寫每一個輸出，值要在輸出的型別裡，包括範圍和格點。值的寫法和儲存格的單一值相同。
- `deny.values` 的值同樣要在 `deny.output` 的型別裡；可以是空的陣列。
- match 回傳的輸出是 `{ type, value }` 的字面值，`type` 照輸出的型別，數值寫成正規形式：去掉小數部分結尾的零，全部是零時連小數點一起去掉，`-0` 寫成 `0`。money 另外帶 `currency`。

## hit policy 和 match 的結果

一組輸入的**命中的規則**是 `when` 成立的規則，照規則的順序。hit policy 從命中的規則裡選出**決定結果的那組規則**：

| hit policy | 決定結果的那組規則 |
| --- | --- |
| `unique` | 全部命中的規則 |
| `first` | 第一條命中的規則 |
| `deny-overrides` | 命中的規則裡有 deny 規則時，是命中的 deny 規則；沒有時，是全部命中的規則 |

deny 規則是 `then[deny.output]` 的值在 `deny.values` 裡的規則（依數學上的值比較）。

狀態只看決定結果的那組規則：

| 狀態 | 條件 | `outputs` |
| --- | --- | --- |
| `gap` | 沒有規則命中 | 沒有 |
| `decided` | 那組規則的輸出全部相同（數值依數學上的值比較） | 那個輸出 |
| `contradiction` | 那組規則的輸出不完全相同 | 沒有 |

所以 `unique` 下命中多條輸出相同的規則仍然是 `decided`；`first` 後面的規則不影響結果；`deny-overrides` 下 deny 規則之間的輸出不同時是 `contradiction`。

成功時的結果：

```text
{
  "success": true,
  "status": "decided" | "gap" | "contradiction",
  "matched": ["<規則 ID>", ...],
  "deciding": ["<規則 ID>", ...],
  "outputs": { "<輸出名稱>": <字面值>, ... }
}
```

輸入的寫法和 `evaluateDecision` 相同：每一欄一個 `{ type, value }` 的字面值。integer 和 decimal 欄依數學上的值接受 integer、number、decimal 的字面值；money 欄只接受同幣別的 money 字面值。`optional` 的欄沒有值時寫 `{ "absent": true }`；漏寫仍然是缺欄。

輸入不在值域裡時不依規則回答，回傳 `{ "success": false, "diagnostics": [...] }`，code 是 `INPUT_DOMAIN`。依序檢查：

| 情形 | `path` | 另外的欄位 |
| --- | --- | --- |
| 缺欄、多欄、值的種類或幣別不對、不在 enum 的值裡、不在格點上 | `["inputs", "<欄名>"]`（不是物件時是 `["inputs"]`） | |
| 數值超出欄的 `min`、`max` | `["inputs", "<欄名>"]` | |
| 落在一個或多個宣告的不可能的組合裡 | `["inputs"]` | `related` 是那些組合在表格裡的位置（`["infeasible", <索引>]`），`details.infeasible` 是它們的 ID，都照宣告的順序 |

不可能的組合是值域的一部分：宣告了就表示這種輸入不會出現，所以落在裡面的輸入和超出範圍的值一樣在值域之外，不是缺口。例如會員等級表宣告「訪客 × 金卡」不可能時，用訪客、金卡去求這張表會得到 `INPUT_DOMAIN`，不會得到 `gap`。

## define 的結果

| 結果 | 什麼時候 |
| --- | --- |
| `valid` | 表格本身一致。缺口、重疊和矛盾不影響 define，有這些情形的表照樣得到 handle |
| `invalid` | 格式不對，diagnostics 列出每一個問題 |
| `unverified` | 資料大到檢查的工作量用完（`INSPECTION_LIMIT`）。快照最多 1,000,000 個節點；檢查時每個節點和字串的每個字元算一單位，最多 10,000,000 單位 |

define 的 diagnostic code：

| code | 意思 |
| --- | --- |
| `JSON_INVALID` | 不是純 JSON |
| `SCHEMA_INVALID` | 欄位缺少或不認得、JSON 的型別不對、hit policy 不是三種之一、`deny` 寫錯地方、區間的兩邊寫錯、空的聯集 |
| `DOMAIN_INVALID` | 型別的值不對：`scale`、`currency`、enum 的值、`min`、`max` |
| `INPUT_NOT_FOUND` | `when` 的 key 不是輸入欄 |
| `CELL_INVALID` | 儲存格不合欄的型別：種類不對、不在 enum 的值裡、不在格點上、非數值欄寫了區間、下界大於上界、不是 `optional` 的欄寫了 `absent` |
| `OUTPUT_NOT_FOUND` | `then` 的 key 或 `deny.output` 不是輸出 |
| `OUTPUT_MISSING` | 規則少寫了某個輸出 |
| `OUTPUT_DOMAIN` | `then` 或 `deny.values` 的值不在輸出的型別裡 |
| `ID_DUPLICATE` | 規則和不可能的組合的 ID 重複；`related` 指向第一次出現的位置 |

## 例子

```json
{
	"inputs": {
		"matches": { "type": "boolean" },
		"method": { "type": "enum", "values": ["card", "cashOnDelivery"] },
		"total": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" }
	},
	"outputs": {
		"allowed": { "type": "boolean" },
		"reason": { "type": "enum", "values": ["none", "amountMismatch", "cashOnDeliveryLimit"] }
	},
	"hitPolicy": "first",
	"rules": [
		{ "id": "mismatch", "when": { "matches": false }, "then": { "allowed": false, "reason": "amountMismatch" } },
		{ "id": "codLimit", "when": { "method": "cashOnDelivery", "total": { "gt": "20000" } }, "then": { "allowed": false, "reason": "cashOnDeliveryLimit" } },
		{ "id": "accept", "then": { "allowed": true, "reason": "none" } }
	]
}
```

輸入 `matches` 是 `false`、`method` 是 `cashOnDelivery`、`total` 是 `20001` 時，命中 `mismatch`、`codLimit`、`accept`，`first` 由 `mismatch` 決定：`allowed` 是 `false`，`reason` 是 `amountMismatch`。
