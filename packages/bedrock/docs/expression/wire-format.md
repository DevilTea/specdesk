# Expression 的 wire format

> **格式版本 18**（`EXPRESSION_FORMAT_VERSION`）。形狀改變，或放寬檢查而收下以前拒絕的寫法時，版本號加一，並更新這份文件；只收緊檢查時版本不變。版本 2 加了 `properties` 和引用上的 `run`；版本 3 加了 `duration`、`instant`、`text`、`set` 四種型別、它們的字面值和集合的運算（D465、D466、D467）；版本 4 加了 list 的識別欄位、`ref` 欄位、沿 ref 讀的 `follow`、`forall`、`exists`、list 的 `count`、`unionOver` 和 `intersectOver`（D466、D467、D487）；版本 5 加了 text 的 `pattern`、`matches`、`foldCase` 和 text 照碼位的先後（D497）；版本 6 加了型別的 `optional`、`{ "absent": true }`、`isPresent` 和 `coalesce`（D498 (1)）；版本 7 加了 `record` 型別、`{ "record": … }`，以及名詞、公式引用上的 `follow`（D498 (3)）；版本 8 加了 record 和 list 的一筆裡面的清單，以及逐筆的運算的 `list` 寫成 `{ "noun", "follow" }`（D498 (3)、D508）；版本 9 加了欄位的 `onlyIf`（D509）；版本 10 加了逐筆的運算和 `map` 的 `as`、欄位的 `of`、逐筆的運算放在另一個裡面，以及 `list` 寫成 `{ "field", "of" }`（D487 (2)）；版本 11 加了 list 的 `ordered`、`{ "position" }`，以及清單和裡面有清單的 record 用 `eq`、`neq` 比；版本 12 加了 `collect`，只有取第一筆的 `first: true`；版本 13 加了清單公式：公式的型別可以是 list，運算式是沒有 `first` 的 `collect`（可以有 `limit`），`list` 可以寫成 `{ "formula" }`；版本 14 加了 `concat`，清單公式可以把幾個 `collect` 接起來；版本 15 的集合可以裝文字、整數和某份清單的識別值：型別 `{ "type": "set", "of" }` 和字面值的 `of`；版本 16 加了性質的 `followUp` 對 list 名詞的 `edit`（移除、改、新增）和 `{ "formula" }`（整份換成清單公式），以及 `sourceOnly`；版本 17 的 `union` 收兩邊沒有交集的集合字面值（D537），形狀不變；版本 18 加了名詞的 `identitiesOf`（D551 (12)）。舊版本的定義在新版本意思不變。
>
> 版本 2 是定稿：`bedrock/expression` 不再標成實驗性（D325），之後的改動都照上面的版本規則。

`defineExpression` 接受的定義是純 JSON 資料。呼叫端的編譯器以這個版本為目標，物件本身不帶版本號；形狀改變或放寬檢查時版本號加一。

## 定義

```text
{
  "nouns": { "<名稱>": { "type": <型別>, "identitiesOf": "選填，<list 名詞>", "description": "選填" } },
  "formulas": { "<名稱>": { "type": <純量型別、record 或 list>, "expression": <運算式>, "description": "選填" } },
  "predicates": { "<名稱>": { "predicate": <Predicate>, "description": "選填" } },
  "properties": { "<名稱>": <性質> }
}
```

- 名詞、公式和 Predicate 共用同一個名稱空間；名稱是小寫開頭的 camelCase（`^[a-z][A-Za-z0-9]*$`）。
- `formulas`、`predicates`、`properties` 都可以省略。性質有自己的名稱空間，名稱的寫法相同；性質不能被引用。
- 不認得的欄位一律拒絕。資料要是純 JSON：沒有循環、沒有 accessor、陣列沒有空洞。

## 型別

純量型別的種類是 bedrock 共用的那一套，`bedrock/decision` 的值域也用同樣的種類：

| 型別 | 欄位 | 值 |
| --- | --- | --- |
| `{ "type": "boolean" }` | | `true`、`false` |
| `{ "type": "integer" }` | `min`、`max`、`unit` 選填 | 整數 |
| `{ "type": "decimal", "scale": s }` | `min`、`max`、`unit` 選填 | `10^-s` 的格點上的值（去掉結尾的零之後最多 `s` 位小數） |
| `{ "type": "money", "currency": "TWD", "scale": s }` | `min`、`max`、`unit` 選填 | 帶幣別的金額，格點和 decimal 相同 |
| `{ "type": "enum", "values": [...] }` | | `values` 裡的一個字串 |
| `{ "type": "duration" }` | `scale`（預設 0）、`min`、`max` 選填 | 期間，ISO 8601 的 `PnDTnHnMnS`，秒有 `10^-scale` 的格點 |
| `{ "type": "instant" }` | `min`、`max` 選填 | UTC 的時間點，ISO 8601 的 `YYYY-MM-DDThh:mm:ssZ` |
| `{ "type": "text" }` | `maxLength`、`pattern` 選填 | 一行文字 |
| `{ "type": "set", "values": [...] }` | | `values` 裡不重複的字串組成的陣列（可以是空的） |
| `{ "type": "set", "of": <text、integer 或 ref 的型別> }` | `maxItems` 選填 | 不重複的文字、整數或識別值組成的陣列（可以是空的），見「裝文字、整數和識別值的集合」 |
| `{ "type": "list", "fields": { "<key>": <純量型別、ref、record 或 list> } }` | `maxItems`、`identity`、`ordered` 選填 | 欄位齊全的物件陣列 |

- `scale` 是 0 到 18 的整數；`currency` 是三個大寫英文字母。
- `min`、`max` 是十進位字串，依數學上的值判斷：要在型別的格點上（`"0.50"` 在 scale 1 的格點上，integer 的 `"5.0"` 也可以），位數不超過 `maxDigits`（否則是 `DEFINITION_LIMIT`），`min` 不能大於 `max`。
- enum 的值是不重複的一行字串（不含 LF、VT、FF、CR、NEL、U+2028、U+2029），去掉前後的空白之後不能是空的，例如 `IN_PROGRESS`、`in progress`。
- list 的欄位以 key 識別，key 的寫法和名稱相同。

### 一筆資料（record）

`{ "type": "record", "fields": { "<key>": <型別> } }` 是由幾個欄位組成的一筆（D498 (3)），例如一次回應的狀態碼和內容：

```json
{
	"type": "record",
	"fields": {
		"status": { "type": "integer", "min": "100", "max": "599" },
		"body": { "type": "record", "fields": { "code": { "type": "text" } }, "optional": true }
	}
}
```

- 可以當名詞、公式的型別，和 list、record 的欄位；至少一個欄位，key 的寫法和名稱相同。欄位是純量、另一個 record，或裡面的清單（見下面）；ref 只能在 list 的一筆裡面（包括那一筆裡的 record），不能直接在 record 名詞或公式裡（`SHAPE_INVALID`）。
- 整筆和每個欄位都可以各自寫 `optional`。
- 讀裡面的欄位用 `follow`，見「運算式」。直接讀一個可以不給的 record 裡面的欄位，那一筆沒有值時是 `VALUE_ABSENT`，和經過沒有值的 ref 相同；先用 `isPresent` 問那一筆。

### 裡面的清單

record 和 list 的欄位可以是另一份清單（D498 (3)、D508），寫法和 list 名詞的型別相同，另外可以加 `"optional": true`，例如一張訂單和它的明細：

```json
{
	"type": "record",
	"fields": {
		"customer": { "type": "text" },
		"lines": { "type": "list", "identity": "sku", "maxItems": 100, "fields": { "sku": { "type": "text" }, "quantity": { "type": "integer" } } }
	}
}
```

- 這份清單只屬於那一筆：識別值在那一筆的清單裡不重複，別筆的可以相同；ref 只能指到 list 名詞，指不進裡面的清單。巢狀的深度和 record 合起來算同一個上限。
- record 名詞裡的清單用 `{ "noun": "order", "follow": ["lines"] }` 逐筆讀，見「運算式」。
- list 的每一筆裡面的清單用 `{ "field": "lines", "of": "order" }` 逐筆讀，寫在逐筆讀外面那一份的運算裡面，見「逐筆求值」。整份只能用 `isPresent` 問有沒有給、用 `eq`、`neq` 和同一種型別的清單比，或在 `followUp` 的 `map` 照抄自己那一份；其他地方拿出整份、或整筆拿出裡面有它的 record，是 `TYPE_MISMATCH`。全部的筆裡同一個欄位的清單加起來不能超過 `maxListItems`（`EVALUATION_LIMIT`）。
- 沒有值的清單和空的清單不同：逐筆讀一份沒有值的清單是 `VALUE_ABSENT`。
- 公式的型別也可以是 list，寫法和 list 名詞的相同，見「給出一份清單」。
- 整份清單可以當成一個值，但是只能放進 record 的清單欄位（直接寫、`if` 或 `coalesce` 選）、用 `isPresent` 問，或用 `eq`、`neq` 比（見「順序和相同」）。沒有清單的字面值。型別是 list 的公式不能整份放進 record 的欄位、`if`、`coalesce` 或 `isPresent`，只能直接寫成 `eq`、`neq` 的一邊。
- 兩份清單的型別相同，是每個欄位、欄位可不可以不給、`identity`、`maxItems`、`ordered` 都一樣；清單自己可不可以不給不算。平台的欄位以 ID 命名，所以只有取自同一個清單名詞的才相同（D508 (3)）。

### 順序和相同

清單的型別可以加 `"ordered": true`（只收 `true`，不宣告就省略）：筆的順序是內容的一部分。沒有宣告時順序不算。list 名詞、清單公式和裡面的清單各自宣告；一份有宣告、一份沒有的不是同一種型別。

- 有宣告的清單才能讀 `{ "position": "<代號>" }`：代號是 `position` 的那一筆，在它自己那份清單裡是第幾筆，從 1 起算。裡面的清單每一份各自從 1 算。
- `eq`、`neq` 可以比兩份型別相同的清單，和裡面有清單的 record：
  - 有 `ordered`：筆數相同，而且每個位置的那一筆相同。
  - 沒有 `ordered`：同樣的內容、同樣的筆數，不管順序。同一筆出現兩次和出現一次不相同。
  - 兩筆相同是每個欄位相同。可以不給的欄位兩邊都沒有值才相同，沒有值的清單和空的清單不同；集合逐值比；欄位是 record 或清單時照同一套往裡面比，每一份清單看它自己的 `ordered`。
  - 直接比的兩份有一邊沒有值時求不出值（`VALUE_ABSENT`），和 record 相同。型別不同是 `TYPE_MISMATCH`。不能比大小，不能用 `in`。
- 沿 ref 讀到的別筆裡面的清單，和裡面有清單的 record，不能整份比（`TYPE_MISMATCH`）：清單只從它所屬的那一筆讀。裡面有集合的 record 可以，比的是對方那一筆的集合。

### 可以沒有值

純量和 record 的名詞、list 和 record 的欄位（包括 ref 和裡面的清單）、公式宣告的型別可以加 `"optional": true`（D498 (1)）：可以沒有值。

- 沒有值和空的文字、`"0"`、`false`、空的集合都不同。
- 直接拿沒有的值來算、來比是求不出值（`VALUE_ABSENT`），不當成不成立，也不當成 0。先用 `isPresent` 問有沒有，或用 `coalesce` 給替代的值。
- `optional` 只能是 `true`，不是的話就不寫。識別欄位一定有值，list 名詞也不能寫 `optional`（都是 `SHAPE_INVALID`）。
- 沒有寫 `optional` 的公式算出來沒有值時也是 `VALUE_ABSENT`。
- `VALUE_ABSENT` 的 diagnostic 另外有 `absent`，寫出沒有值的是哪一個：`{ "noun" }`、`{ "list", "field" }`，或自己寫了 `{ "absent": true }` 的公式 `{ "formula" }`；是 record 裡面的欄位時另外有 `follow`，從那個名詞、欄位或公式往裡面走的 key；`collect` 一筆符合的都沒有時是 `{ "first": <清單> }`，取自清單公式時 `<清單>` 是 `{ "formula" }`；清單在一筆裡面時（record 名詞裡的，或清單每一筆裡面的），`list` 和 `first` 是 `{ "noun", "follow" }`，從最外面的名詞一路走到那份清單。值經過公式、`if`、`coalesce`（全部沒有值時取第一個）時是原本沒有給的那個名詞或欄位。

### 別的欄位是某些值時才有

list 和 record 的欄位可以加 `onlyIf`，寫出同一筆的哪一個 enum 欄位是哪些值時才有，例如折扣的種類決定有百分比還是金額（D509）：

```json
{
	"type": "record",
	"fields": {
		"kind": { "type": "enum", "values": ["PERCENT", "FIXED", "NONE"] },
		"percent": { "type": "integer", "min": "0", "max": "100", "onlyIf": { "kind": ["PERCENT"] } },
		"amount": { "type": "integer", "min": "0", "onlyIf": { "kind": ["FIXED"] } }
	}
}
```

- 條件成立時必填，不成立時不能有值。看的欄位自己沒有值時，條件不成立（D509）。
- 剛好寫一個 key，是同一筆裡的 enum 欄位；值是它的 `values` 的一部分，至少一個、不重複。看的欄位可以是 `optional`，也可以自己有 `onlyIf`，一個接一個，但不能繞回自己。
- 不能和 `optional` 一起寫；識別欄位不能有；名詞和公式自己的型別不能寫（它們裡面的欄位可以）。以上違反都是 `SHAPE_INVALID`。
- 輸入：條件成立卻沒給是 `INPUT_MISSING`，不成立卻給了是 `INPUT_UNEXPECTED`；看的欄位自己不合型別時只報那個欄位。
- 公式算出的 record：條件成立的欄位沒有值是 `VALUE_ABSENT`；不成立的欄位有值是 `RESULT_OUT_OF_RANGE`，和超出宣告的範圍一樣由 `range` 這個 claim 檢查。
- `followUp` 改了看的欄位或受它決定的欄位時照改完的值再看一次：該有卻沒有是求不出值（`VALUE_ABSENT`），不該有卻有值時那一組輸入不算數。
- 直接讀有 `onlyIf` 的欄位和讀 `optional` 的欄位相同；有前提說明看的欄位是哪個值時，證明知道它一定有值。

### 識別欄位和 ref

- `identity`（D467 (2)）是 list 的一個欄位的 key，欄位的型別要是 `text`、`integer` 或 `enum`（否則是 `SHAPE_INVALID`）。同一個 list 的值裡識別值不重複。
- 名詞的 `identitiesOf`：這個 list 名詞的識別值和寫的那個 list 名詞的算同一份，兩份的識別值集合可以一起算，也可以拿一份的識別值去問另一份的集合（D551 (12)）；例如還沒檢查過的同一種資料。好幾份都算同一份時，都寫同一個名稱。只有有 `identity` 的 list 名詞可以寫，其他是 `SHAPE_INVALID`；寫的名稱只用來分辨是不是同一份，那個名詞不必在定義裡。它不保證識別值找得到那一份裡的某一筆：宣告成某一份的識別值集合的公式，照舊只收指到那一份的 ref 集合。
- ref 欄位 `{ "type": "ref", "list": "<list 名詞>" }` 只能當 list 的欄位，值是對方那一筆的識別值，型別就是對方識別欄位的型別。對方要存在（否則是 `UNKNOWN_NOUN`）、是 list、有 `identity`（否則是 `TYPE_MISMATCH`）；可以指到自己。ref 欄位可以是 `optional`：沒有值的 ref 不指到任何一筆，不檢查參照完整性。list 是平的：一對多寫成子 list 的 ref 欄位指到父 list。
- 參照完整性：輸入裡識別值不重複，ref 的值是對方 list 裡某一筆的識別值。只有同一次輸入也給了對方的值時才檢查 ref；沒有給時 ref 照它的型別檢查（D487 (1)）。違反時整體失敗（`INPUT_INVALID`，`path` 是那一筆的那個欄位，訊息說出是重複的識別值還是找不到的那一筆）。

### 時間、文字和集合

- `duration`（D465）是期間，運算時是秒數：只收日、時、分、秒（`P30D`、`PT12H`、`P1DT0.5S`），1 天固定是 86400 秒，沒有年、月、週；至少一項，有 `T` 時後面至少一項，只有秒可以有小數，前面可以有 `-`（負的期間）。`scale` 是秒的小數位數（0 到 18），`min`、`max` 是同樣寫法的期間。不帶 `unit`。
- `instant`（D465）是 UTC 的時間點，整數秒，只收 `YYYY-MM-DDThh:mm:ssZ`：年份 0001 到 9999、日期要存在、沒有閏秒、沒有時區和小數秒。沒有寫 `min`、`max` 時，範圍就是能寫的 0001-01-01T00:00:00Z 到 9999-12-31T23:59:59Z。不做月曆運算和時區換算。
- `text`（D467）是一行文字，可以是空字串，規則和 enum 的值相同但不去掉空白、可以是空的。`maxLength` 是正整數，長度以 Unicode code point 計（和 JSON Schema 的 `maxLength` 相同）。`pattern`（D497）是整段文字要符合的樣式，寫法見下面「文字的樣式」；沒有任何文字同時符合 `pattern` 和 `maxLength` 時是 `RANGE_INVALID`。
- `set`（D466）是有限的值的集合，`values` 是可以放進去的值（不重複、至少一個，寫法和 enum 的值相同），值是 `values` 的子集合。可以放的值列不出來時用 `of` 寫，見下一節。
- 四種都是純量型別，可以當名詞、list 的欄位和公式宣告的型別。

### 裝文字、整數和識別值的集合

集合可以放的值列不出來時，用 `of` 寫每一個值的型別，例如標籤、通訊埠，或一份清單裡的幾位使用者：

```json
{ "type": "set", "of": { "type": "text", "maxLength": 20 }, "maxItems": 10 }
```

- `of` 是三種之一：`{ "type": "text" }`（可以有 `maxLength`、`pattern`）、`{ "type": "integer" }`（可以有 `min`、`max`、`unit`）、`{ "type": "ref", "list": "<list 名詞>" }`。裡面不能寫 `optional`、`onlyIf`；其他型別是 `SHAPE_INVALID`。`values` 和 `of` 剛好寫一個。
- 集合自己的 `optional`、`onlyIf`，以及可以放在哪裡（名詞、list 和 record 的欄位、公式的型別），和寫 `values` 的集合相同。`of` 是 ref 的也可以當名詞和公式的型別；對方要存在、是 list、有 `identity`，規則和 ref 欄位相同。
- `maxItems` 是非負整數，最多幾個值。沒有寫時，integer 的 `min`、`max` 都有寫就是範圍裡的個數，ref 是對方清單的 `maxItems`；其餘的沒有上限，證明的時候和沒有 `maxItems` 的 list 相同。
- 值相不相同照那個型別的 `eq`：文字逐字相同，整數依數學上的值（`"1"` 和 `"1.0"` 是同一個）。
- 輸入是陣列，不看順序。同一個值寫兩次是 `INPUT_INVALID`，`path` 是後面那一個，和寫 `values` 的集合相同；超過 `maxItems` 是 `INPUT_OUT_OF_RANGE`；識別值在對方的清單裡找不到時是 `INPUT_INVALID`，和 ref 欄位相同。
- 結果是陣列，順序固定：文字照碼位的先後，整數由小到大，識別值照對方識別欄位的型別（enum 照 `values` 的順序）。
- 全部的筆裡同一個欄位的值加起來不能超過 `maxListItems`（`EVALUATION_LIMIT`），和裡面的清單相同。
- 集合之間的運算逐一比每個值，求值的上限會先到：預設上限下，兩個集合的 `union`、`subset` 各 500 個值算得完，各 800 個是 `EVALUATION_LIMIT`；`unionOver` 10 筆各 30 個值算得完，各 50 個不行。公式裡一個集合的字面值，150 個值可以，200 個是 `DEFINITION_LIMIT`。
- `if` 的條件看集合、裡面又套同樣的 `if` 時，每多一層大約變 3 倍，5 到 8 層就是 `DEFINITION_LIMIT`；拆成幾個公式就不會。

### 文字的樣式

型別的 `pattern` 和 Predicate 的 `matches` 用同一種寫法（D497）：ECMAScript 正規表示式（`u` 旗標）的子集，一律比對整段文字，和 `^(?:<樣式>)$` 的意思相同。不收的寫法是 `PATTERN_INVALID`，訊息說明是第幾個字元、改成什麼。

- 字元本身；`^ $ \ . * + ? ( ) [ ] { } | /` 前面加 `\` 是字元本身；`\t` 是 tab。
- 字元類別：`.`（任何字元）、`\d`（0–9）、`\w`（英文字母、數字、底線）、`\s`（ECMAScript 的空白字元）和相反的 `\D`、`\W`、`\S`；`[abc]`、`[a-z]`、`[^a-z]`，裡面可以放 `\d` 這類類別，`[` 要寫 `\[`，字元 `-` 寫在最前面、最後面或 `\-`。text 是一行文字，所以每一種類別都不含換行字元。
- 重複：`*`、`+`、`?`、`{n}`、`{n,}`、`{n,m}`，寫出來的次數最多 100。後面可以加 `?`，整段比對時結果相同。
- 選擇 `|`，括號 `(...)`、`(?:...)`，命名的一段 `(?<名稱>...)`（名稱是 camelCase，不重複）。
- 不收：`^`、`$`、`\b`、`\B`、往前看、往後看、反向引用、旗標、`\p{...}`、換行字元。
- 樣式不是空的；括號最多 50 層；重複展開之後最多 2,000 步。
- 比對的時間和「文字長度 × 展開後的步數」成正比，不用 JavaScript 的 RegExp。一次求值裡每 32 步算 1 個 work；讀輸入時型別的 `pattern` 另外有一樣多的額度，用完是 `EVALUATION_LIMIT`。

### 單位

`integer`、`decimal`、`money` 可以帶 `unit`：單位名稱 → 非零整數指數的物件，例如公斤是 `{ "kg": 1 }`，每公斤是 `{ "kg": -1 }`。

- 單位名稱由作者自訂，每個名稱是獨立的基本單位，沒有隱含的換算：`kg` 和 `g` 是兩個不相干的單位。
- 名稱不空、分大小寫、要是 Unicode NFC；不能讀成文法、數字或別的名稱：
  - 不能有空白、`*`、`/`、`^` 和括號（`()`、`[]`、`{}`），NFKC 之後也不能有（例如全形的括號）；
  - 不能有看不見的字元（Unicode 類別 Cf）和運算子相似字 ∕ ⁄ × ÷ · ⋅；
  - 開頭不能是數字（任何 Nd）、`+`、`-`、`.`，所以也不能是 `1`。
- 指數 0 不寫；無量綱不寫 `unit`，所以同一個單位只有一種寫法。空物件、指數 0、非 NFC 的名稱都拒絕（`UNIT_INVALID`）。
- 幣別不是單位：每公斤的運費是 `{ "type": "money", "currency": "TWD", "scale": 0, "unit": { "kg": -1 } }`。

`normalizeExpressionUnit` 把其他寫法轉成上面的正規形式：接受物件（指數 0 的項目拿掉、名稱做 NFC、同名合併），也接受字串。字串用 `*` 相乘、`^` 寫指數，最多一個 `/`，`/` 後面都是分母，例如 `kg*m/s^2`、`1/kg`；`1` 是無量綱。`formatExpressionUnit` 寫出正規的字串：名稱依碼位排序，正指數在分子，負指數寫成正的放在 `/` 後面，指數 1 不寫，沒有分子時寫 `1`。兩者互轉後相同。

## 運算式

| 形狀 | 說明 |
| --- | --- |
| `{ "literal": <字面值> }` | 字面值，見下面 |
| `{ "noun": "<名稱>", "follow"?: ["<key>", ...], "run"? }` | 名詞的值（list 是整份，見「裡面的清單」）；`follow` 讀 record 裡面的欄位，`run` 見「性質」 |
| `{ "formula": "<名稱>", "follow"?: ["<key>", ...], "run"? }` | 公式的值；`follow`、`run` 同上 |
| `{ "record": { "<key>": <運算式>, ... } }` | 組一筆 record，見「record 的運算」 |
| `{ "field": "<key>", "of"?: "<代號>", "follow"?: ["<key>", ...] }` | 只能在逐筆求值的地方（見下面）：這一筆的欄位，`of` 是哪一筆；`follow` 見「沿 ref 讀」，也可以讀 record 裡面的欄位 |
| `{ "position": "<代號>" }` | 只能在逐筆求值的地方：那一筆在它自己那份清單裡是第幾筆，從 1 起算（integer，沒有單位），見「順序和相同」。代號一定要寫，不存在是 `UNKNOWN_ITEM`；那份清單沒有宣告 `ordered` 是 `TYPE_MISMATCH` |
| `{ "op": "add" \| "sub", "args": [a, b] }` | 加減 |
| `{ "op": "mul", "args": [a, b], "scale"?, "rounding"? }` | 乘；給了 `scale` 就要給 `rounding` |
| `{ "op": "div", "args": [a, b], "scale", "rounding" }` | 除；一定要給 `scale` 和 `rounding` |
| `{ "op": "round", "arg": a, "scale", "rounding" }` | 捨入到 `scale` 位 |
| `{ "op": "min" \| "max", "args": [a, ...] }` | 至少一個運算元 |
| `{ "op": "if", "condition": <Predicate>, "then": a, "else": b }` | 條件 |
| `{ "absent": true }` | 沒有值；放在 `if` 的一支、`followUp` 或 `optional` 的公式 |
| `{ "op": "coalesce", "args": [a, b, ...] }` | 第一個有值的，至少兩個運算元；全部沒有值時沒有值 |
| `{ "op": "sum", "list": <清單>, "as"?: "<代號>", "of": a, "where"?: <Predicate> }` | 加總 |
| `{ "op": "union" \| "intersect" \| "difference", "args": [a, b] }` | 集合的聯集、交集、差集（`a` 減掉 `b`） |
| `{ "op": "foldCase", "arg": a, "letters": "ascii" \| "unicode" }` | text `a` 不分大小寫的寫法；兩邊都換過再比，就是不分大小寫的比較 |
| `{ "op": "count", "arg": a }` | 集合裡有幾個值（integer） |
| `{ "op": "count", "list": <清單>, "as"?: "<代號>", "where"?: <Predicate> }` | list 裡 `where` 成立的筆數，沒有 `where` 是全部的筆數（integer） |
| `{ "op": "unionOver" \| "intersectOver", "list": <清單>, "as"?: "<代號>", "of": a }` | 每一筆的集合 `a` 的聯集、交集；空的 list 的聯集是空集合，交集是集合可以放的全部值（所以 `intersectOver` 只收 enum 值的集合） |
| `{ "op": "collect", "list": <清單>, "first": true, "as"?: "<代號>", "where"?: <Predicate>, "orderBy"?: [{ "by": a, "direction"?: "asc" \| "desc" }, ...], "of"?: b }` | 取第一筆，見「取第一筆」 |
| `{ "op": "collect", "list": <清單>, "as"?: "<代號>", "where"?: <Predicate>, "orderBy"?: [...], "limit"?: n, "of"?: { "record": ... } }` | 給出一份清單，只能是清單公式的整個運算式，或 `concat` 的一份，見「給出一份清單」 |
| `{ "op": "concat", "args": [<沒有 first 的 collect>, ...] }` | 把幾份清單依序接起來，至少一份；只能是清單公式的整個運算式，見「把幾份接起來」 |

- `list` 的 `<清單>` 是四種之一：list 名詞的名稱；清單公式 `{ "formula": "<名稱>" }`（不能有 `run` 和 `follow`）；record 名詞裡面的清單 `{ "noun": "<record 名詞>", "follow": ["<key>", ...] }`（`follow` 至少一個，最後一個是清單欄位）；外面讀到的那一筆裡面的清單 `{ "field": "<key>", "of"?: "<代號>", "follow"?: ["<key>", ...] }`（`follow` 往 record 欄位裡面走，最後一個是清單欄位；不能經過 ref，那是 `TYPE_MISMATCH`）。經過的 record 或清單自己沒有值時求不出值（`VALUE_ABSENT`），和空的清單不同；讀的清單公式求不出值時，讀它的運算也求不出值，一筆都不用讀時也一樣。不能讀公式給的 record 裡面的清單（`SHAPE_INVALID`）。
- 兩種 `count` 由形狀分辨：有 `arg` 是集合的，有 `list` 是 list 的。
- 逐筆求值的地方：`sum` 的 `of`、`where`，list 的 `count` 的 `where`，`unionOver`、`intersectOver` 的 `of`，`forall`、`exists` 的 `holds`，`collect` 的 `where`、`by`、`of`，以及性質的 `map`。每一筆都求（`collect` 求哪幾筆見「取第一筆」），不提早停：任何一筆求不出值時整個求不出值，所以結果不隨筆的順序改變（讀 `position` 的，和照原本的順序取第一筆、取前幾筆的除外）。`limit` 在清單外面求，不是逐筆的。好幾筆因為不同的原因求不出值時，原因依序取 `VALUE_ABSENT`、`DIVISION_BY_ZERO`、`RESULT_OUT_OF_RANGE`、`ORDER_TIED`（超過求值的上限時停在那裡）；`map` 有一筆求不出值時整個性質求不出值，不管別筆有沒有超出範圍。先用 `where` 篩掉沒有值的就求得出。裡面不能引用具名的 Predicate（`FIELD_OUTSIDE_LIST`）。
- 代號和巢狀（D487 (2)）：逐筆的運算可以放在另一個逐筆求值的地方裡，這時裡面讀得到好幾筆，`as` 替每一筆取代號，欄位用 `of` 說讀的是哪一筆。只有一筆時兩個都可以不寫；讀得到不只一筆時欄位的 `of` 一定要寫（`UNKNOWN_ITEM`，寫了不存在的代號也是）。代號是 camelCase，不能和外面的代號相同，只差大小寫也算相同（`NAME_INVALID`，D551 (14)）；代號只在那個運算裡面有用，可以和名詞同名。運算的 `list` 和 `as` 屬於它自己，`list` 的 `of` 只能寫外面的代號。例如「每一條規則都至少有一位 owner 核准」：

  ```json
  {
  	"op": "forall",
  	"list": "rules",
  	"as": "rule",
  	"holds": {
  		"op": "exists",
  		"list": "approvals",
  		"as": "approval",
  		"holds": { "op": "eq", "args": [{ "field": "path", "of": "approval" }, { "field": "path", "of": "rule" }] }
  	}
  }
  ```

  「每一張訂單的每一筆明細數量都大於 0」讀的是訂單裡面的清單：

  ```json
  {
  	"op": "forall",
  	"list": "orders",
  	"as": "order",
  	"holds": {
  		"op": "forall",
  		"list": { "field": "lines", "of": "order" },
  		"as": "line",
  		"holds": { "op": "gt", "args": [{ "field": "quantity", "of": "line" }, { "literal": { "type": "integer", "value": "0" } }] }
  	}
  }
  ```
- 沿 ref 讀（D467 (3)）：`{ "field": "view", "follow": ["app", "designSystem"] }` 讀這一筆的 `view`（ref）指到的那一筆的 `app`（ref）指到的那一筆的 `designSystem`。`field` 和 `follow` 除了最後一個都要是 ref 或 record 欄位（否則是 `TYPE_MISMATCH`），每一個都要是目前走到的那個 list 或 record 的欄位（否則是 `UNKNOWN_FIELD`）；走到 record 是往它裡面走，走到 ref 是換到對方那一筆。經過的 list 也是這個公式或 Predicate 要的輸入（記在依賴圖裡）。經過的 ref 或 record 沒有值時是 `VALUE_ABSENT`。
- record 的運算（D498 (3)）：`{ "record": { ... } }` 每個欄位寫一個運算式。省略可以不給的欄位就是沒有值；省略必填的欄位、寫了型別裡沒有的 key 是型別錯誤。整筆是一起算的：有一個欄位求不出值，整筆就求不出值，之後讀這個公式的其他欄位也是；好幾個欄位因為不同的原因求不出值時，原因的先後和逐筆求值相同。`if` 和 `coalesce` 選的是整筆：`coalesce` 選到前面那一筆時，那一筆沒有值的欄位不會拿後面那一筆的來補。

- `rounding` 是 `half-up`、`half-even`、`down`、`up`、`floor`、`ceiling`。
- 字面值：`{ "type": "boolean", "value": true }`、`{ "type": "integer", "value": "3", "unit"? }`、`{ "type": "decimal", "value": "0.05", "unit"? }`、`{ "type": "money", "currency": "TWD", "value": "1000", "unit"? }`、`{ "type": "enum", "value": "PAID" }`、`{ "type": "duration", "value": "PT2H" }`、`{ "type": "instant", "value": "2026-01-01T00:00:00Z" }`、`{ "type": "text", "value": "備註" }`、`{ "type": "set", "values": ["READ", "WRITE"] }`（可以是空的；集合字面值的型別就是它的那些值）、`{ "type": "set", "of": "text", "values": ["a", "b"] }`、`{ "type": "set", "of": "integer", "values": ["80", "443"] }`（`of` 是 `text` 或 `integer`，值不重複，不收 `unit`；可以是空的，空的和哪一種集合都可以一起算）。數值是十進位字串（`-?(0|[1-9]\d*)(\.\d+)?`，integer 沒有小數），不用指數、加號或空白。

### 取第一筆

`collect` 從一份清單挑出 `where` 成立的筆，照 `orderBy` 排好，取第一筆的 `of`。例如「有空的主持人裡，優先度最高的先，相同時選最久沒被預約的」：

```json
{
	"op": "collect",
	"list": "hosts",
	"as": "h",
	"where": { "op": "eq", "args": [{ "field": "available", "of": "h" }, { "literal": { "type": "boolean", "value": true } }] },
	"orderBy": [
		{ "by": { "field": "priority", "of": "h" }, "direction": "desc" },
		{ "by": { "op": "coalesce", "args": [{ "field": "lastBookedAt", "of": "h" }, { "literal": { "type": "instant", "value": "1970-01-01T00:00:00Z" } }] } }
	],
	"first": true,
	"of": { "field": "name", "of": "h" }
}
```

- 取一筆一定要寫 `"first": true`；沒有寫的給出一份清單，見「給出一份清單」。`first` 和 `limit` 不能一起寫（`SHAPE_INVALID`）。
- `orderBy` 由外層到內層，至少一個；`direction` 省略是 `asc`（小的先）。`by` 是數值、時間或 text（text 照碼位），其他型別是 `TYPE_MISMATCH`。
- 沒有宣告 `ordered` 的清單一定要寫 `orderBy`，否則是 `TYPE_MISMATCH`；有宣告的可以不寫，取位置最前面的那一筆。有宣告的清單寫了 `orderBy` 時，原本的順序是接在最後的一層：每一層都平手就取位置最前面的（不管 `direction`），所以不會並列。
- `of` 是結果，可以讀那一筆的欄位、`position`，也可以是 `{ "record": ... }`；省略時是整筆，型別是有同樣欄位的 record。裡面還不能有清單（`TYPE_MISMATCH`）。
- 一筆符合的都沒有時沒有值，放進公式時型別要寫 `optional`；沒有寫時，一筆符合的都沒有就是 `VALUE_ABSENT`。
- **並列**：沒有宣告 `ordered` 的清單，排在最前面的不只一筆時，它們的 `of` 都相同（或都沒有值）就是那個值；不同時求不出值，是 `ORDER_TIED`，`path` 是這個 `collect`。最後加一層照識別欄位排的，就不會並列。
- `where` 每一筆都求；`by` 只求 `where` 成立的，每一筆照層的順序求，停在第一個求不出的，沒有值是 `VALUE_ABSENT`（可以用 `where` 篩掉，或用 `coalesce` 給替代的值）；`of` 只求排在最前面的那幾筆。
- `list`、`as`、巢狀和不能引用具名的 Predicate 都和其他逐筆的運算相同。

### 給出一份清單

型別是 list 的公式（清單公式）給出一份清單。它的整個運算式是一個沒有 `first` 的 `collect`，或把幾個這種 `collect` 接起來的 `concat`；兩種都不能寫在別的地方。例如「開著的出價裡，金額最高的前 `n` 筆」：

```json
{
	"type": {
		"type": "list",
		"identity": "id",
		"ordered": true,
		"fields": { "id": { "type": "text" }, "amount": { "type": "integer" } }
	},
	"expression": {
		"op": "collect",
		"list": "bids",
		"where": { "op": "eq", "args": [{ "field": "open" }, { "literal": { "type": "boolean", "value": true } }] },
		"orderBy": [{ "by": { "field": "amount" }, "direction": "desc" }, { "by": { "field": "id" } }],
		"limit": { "noun": "n" },
		"of": { "record": { "id": { "field": "id" }, "amount": { "field": "amount" } } }
	}
}
```

- `type` 和 list 名詞的型別寫法相同：`fields`、`maxItems`、`identity`、`ordered`；不收 `optional`。運算式不是沒有 `first` 的 `collect` 也不是 `concat`，或型別不是 list 的公式寫了這兩種，都是 `SHAPE_INVALID`。
- `where`、`orderBy`、`limit`、`of` 都可以省略：沒有 `where` 是全部，沒有 `orderBy` 是不排，沒有 `limit` 是不截，沒有 `of` 是整筆。`where`、`orderBy`、`as` 和「取第一筆」相同；`first` 和 `limit` 不能同時寫（`SHAPE_INVALID`）。
- `of` 是一筆的內容，要是 record，每個欄位放得進 `type` 宣告的欄位（和公式的型別同一套規則）。裡面還不能有清單，也還不能有 `of` 寫的集合（`type` 的欄位也是）。`type` 的欄位是 ref 時，它的值要直接取自指到同一個 list 的 ref，或那個 list 自己的識別欄位（經過 `if`、`coalesce` 也可以），這樣指到的那一筆一定存在；其他的值把欄位宣告成識別欄位的型別。不合的都是 `TYPE_MISMATCH`。
- `limit` 最多留幾筆，是沒有單位的 integer，在清單外面求，讀不到那一筆的欄位。要有順序才能寫：有 `orderBy`，或來源的清單有 `ordered`；都沒有是 `TYPE_MISMATCH`。負的字面值是 `TYPE_MISMATCH`；算出來是負的是 `RESULT_OUT_OF_RANGE`，`path` 指到 `limit`；沒有值是 `VALUE_ABSENT`。
- `type` 有 `ordered` 時，順序是結果的一部分，所以也要有 `orderBy` 或來源有 `ordered`，否則是 `TYPE_MISMATCH`。`type` 沒有 `ordered` 時，排過的結果一樣放得進去，只是順序不算。
- **並列**：來源有宣告 `ordered` 時，`orderBy` 每一層都平手的照原本的順序，不會並列（D511）。沒有宣告時，兩種情況是 `ORDER_TIED`，`path` 是這個 `collect`：
  - `limit` 切在並列的中間，而且並列的那幾筆 `of` 不全相同。全部相同時留下哪幾筆都一樣，就求得出值（D512）。被切掉的那幾筆 `of` 求不出值時，整個也求不出值。
  - `type` 有 `ordered`，而且留下來的有兩筆並列、`of` 不同。
- 結果要放得進 `type`：超過 `maxItems`、識別值重複、欄位超出範圍或 `onlyIf` 不成立卻有值，都是 `RESULT_OUT_OF_RANGE`；必填的欄位沒有值是 `VALUE_ABSENT`。`path` 是這個公式。
- 其他運算用 `"list": { "formula": "<名稱>" }` 逐筆讀它，包括另一個清單公式；`type` 有 `ordered` 才讀得到 `position`。整份只能直接寫成 `eq`、`neq` 的一邊，和同一種型別的清單比（性質裡可以帶 `run`）；其他地方是 `TYPE_MISMATCH`。清單公式之間的循環引用和其他公式相同，是 `REFERENCE_CYCLE`。

### 把幾份接起來

清單公式的運算式可以是 `concat`：`args` 的每一個是一份沒有 `first` 的 `collect`，結果是第一份的每一筆，再來是第二份的每一筆，依此類推。例如「移除這一批取代的，再加上這一批裡有寫鍵的」：

```json
{
	"type": {
		"type": "list",
		"identity": "id",
		"fields": { "id": { "type": "text" }, "key": { "type": "text" } }
	},
	"expression": {
		"op": "concat",
		"args": [
			{
				"op": "collect",
				"list": "definitions",
				"as": "d",
				"where": {
					"op": "not",
					"args": [{
						"op": "exists",
						"list": "batchWrites",
						"as": "w",
						"holds": { "op": "eq", "args": [{ "field": "id", "of": "w" }, { "field": "id", "of": "d" }] }
					}]
				}
			},
			{
				"op": "collect",
				"list": "batchWrites",
				"as": "w",
				"where": { "op": "isPresent", "args": [{ "field": "key", "of": "w" }] }
			}
		]
	}
}
```

- `args` 至少一份。每一份的寫法和規則都和單獨一個 `collect` 相同（`list`、`as`、`where`、`orderBy`、`limit`、`of`），各自的 `limit` 只截自己那一份。不是沒有 `first` 的 `collect` 是 `SHAPE_INVALID`，`path` 是那一份；另一個清單公式要寫成讀它的 `collect`，`concat` 裡面不能再放 `concat`。
- 每一份各自要放得進 `type`；放不進去時 `path` 是那一份（`["formulas", "<名稱>", "expression", "args", 1]`），不是整個公式。
- 不去重：同樣的一筆出現兩次就是兩筆。
- `type` 有 `ordered` 時先照 `args` 的順序，再照每一份自己的順序，所以每一份都要有順序（`orderBy`，或來源有 `ordered`）。`position` 是在接起來的整份裡第幾筆。
- **並列**只在同一份裡面看，`path` 是那一份的 `collect`；不同的兩份之間先後是固定的。
- 任何一份求不出值，整個就求不出值；好幾份因為不同的原因求不出值時，原因的先後和逐筆求值相同。
- `maxItems` 和識別欄位看接起來的整份：同一個識別值出現在兩份裡也是重複，是 `RESULT_OUT_OF_RANGE`，`path` 是這個公式。

## Predicate

| 形狀 | 說明 |
| --- | --- |
| `{ "op": "eq" \| "neq" \| "gt" \| "gte" \| "lt" \| "lte", "args": [a, b] }` | 比較；record 只有 `eq`、`neq` |
| `{ "op": "in", "args": [a, [b, ...]] }` | 等於其中一個；至少一個選項 |
| `{ "op": "isPresent", "args": [a] }` | `a` 有值 |
| `{ "op": "matches", "args": [a], "pattern": "<樣式>" }` | text `a` 整段符合樣式 |
| `{ "op": "contains", "args": [集合, a] }` | `a` 在集合裡；`a` 的型別要和集合裡的值比得起來（enum、text、integer） |
| `{ "op": "subset", "args": [a, b] }` | 集合 `a` 的每個值都在 `b` 裡 |
| `{ "op": "isEmpty", "args": [a] }` | 集合是空的 |
| `{ "op": "all" \| "any", "args": [p, ...] }` | 至少一個 Predicate |
| `{ "op": "not", "args": [p] }` | 否定 |
| `{ "op": "forall" \| "exists", "list": <清單>, "as"?: "<代號>", "holds": p }` | list 的每一筆都（`forall`）或至少一筆（`exists`）讓 `p` 成立；空的 list 時 `forall` 成立、`exists` 不成立 |
| `{ "predicate": "<名稱>", "run"? }` | 引用別的 Predicate；不能在逐筆求值的地方；`run` 見「性質」 |

## 性質

性質描述一個對所有輸入都應該成立的主張，可以拿同一份定義的兩次求值來比（例如「折價券多 1 元，總額不會變多」）：

```text
{
  "assume"?: <Predicate>,
  "followUp"?: { "<名詞>": <運算式> | <清單的新內容> },
  "sourceOnly"?: ["<名詞>", ...],
  "holds": <Predicate>,
  "description": "選填"
}

清單的新內容：
{ "op": "map", "as"?: "<代號>", "set": { "<欄位>": <運算式> } }
{ "edit": {
  "remove"?: { "as"?: "<代號>", "where": <Predicate> },
  "change"?: { "as"?: "<代號>", "where"?: <Predicate>, "set": { "<欄位>": <運算式> } },
  "add"?: [{ "record": { "<欄位>": <運算式> } }, ...]
} }
{ "formula": "<清單公式>" }
```

- `assume`：只看讓它成立的輸入。省略時看所有輸入。
- `followUp`：第二組輸入怎麼由第一組算出來。純量和 record 的名詞寫運算式；list 名詞寫 `map`、`edit` 或 `{ "formula" }`。`map` 的 `set` 至少一個欄位，裡面的運算式對每一筆明細各求一次，可以用 `{ "field" }` 讀那一筆原本的欄位；裡面有逐筆的運算時用 `as` 替那一筆取代號。沒列到的名詞和欄位照抄第一組的值。record 名詞裡面的清單只能照抄自己原本的那一份（`{ "noun", "follow" }`），或在可以不給時改成沒有值；list 的一筆裡面的清單也一樣，照抄寫 `{ "field", "follow"? }`。運算式都用第一組輸入求值。
- `edit`：先移除、再改、再新增，`remove`、`change`、`add` 至少寫一個，讀到的都是第一組的值。
  - `remove` 拿掉 `where` 成立的每一筆。`change` 只看留下來的筆：`where` 成立的照 `set` 改，省略 `where` 是每一筆都改；沒有 `where`、也沒有 `remove` 和 `add` 的 `change` 就是 `map`。沒列到的筆和欄位不變。
  - `add` 至少一筆，每一筆寫 `{ "record" }`，照清單公式的 `of` 的規則檢查：必填的欄位都要寫，`optional` 和有 `onlyIf` 的可以省略。要新增幾筆是寫定的；筆數由資料決定時寫成清單公式整份換掉。
  - 宣告 `ordered` 的，留下來的筆相對順序不變，新增的照寫的順序接在最後。沒有宣告的，順序不是值的一部分。
  - 被移除的筆不求 `change`。其他的 `where` 或欄位有一筆求不出值時，整個性質就求不出值，不會當成不成立；同時有放不進範圍的值時看先後，見下面。
  - 每一筆裡面有清單，或有裝文字、整數、識別值的集合時，還不能 `remove`、`add` 和整份換掉（`TYPE_MISMATCH`，和清單公式相同）；`change` 和 `map` 可以。
- `{ "formula" }`：整份換成那個清單公式的內容。欄位照清單公式的 `of` 的規則放進名詞的型別；名詞宣告 `ordered` 時，公式的型別也要宣告。只能直接寫一個清單公式的名稱，不能放在 `if` 裡，也不能寫別的 list 名詞。
- `holds`：要成立的 Predicate。性質有 `followUp` 時，`holds` 裡對名詞、公式和 Predicate 的引用可以加 `"run": "followUp"`，讀第二組輸入算出來的值；沒有加的讀第一組。`run` 只能出現在這裡，值只有 `"followUp"` 一種。`map` 把 enum、集合欄位設成的值和 `holds` 比的字面值沒有交集，是性質的答案（成立或反例），不是下面「型別規則」的 `TYPE_MISMATCH`；作者自己寫的比較照型別規則檢查。
- `followUp` 的值要放得進那個名詞或欄位的型別（規則和公式宣告的型別相同，範圍除外）。算出來的值超出名詞或欄位的範圍時，那一組輸入不算數：既不是成立，也不是反例。`edit` 和整份換掉之後識別值重複、筆數超過 `maxItems`，或有 ref 指到被移除的筆也一樣。必填的名詞或欄位算出來沒有值時，性質求不出值（`VALUE_ABSENT`）。
- `followUp` 裡有的值求不出、有的放不進範圍時，結果看先遇到哪一個：
  - 不同的名詞照 `followUp` 寫的順序，先遇到的那一個決定；ref 指不指得到，全部的名詞都算完才看。
  - 同一個 list 名詞的不同筆：有一筆求不出值就是求不出值，不看先後。
  - 同一筆的不同欄位：`map` 和只有 `change` 的 `edit` 照 `set` 寫的順序，先遇到的那一個決定；有 `remove` 或 `add` 的 `edit` 和整份換掉，求不出值優先。
  - 兩種都不是成立，也不是反例，不影響性質成不成立。
- `sourceOnly`：只屬於第一組輸入的名詞，例如一次呼叫的參數。沒寫時沒有這種名詞。
  - 第一組輸入的 ref 照樣檢查；第二組輸入照抄這些名詞的值，但是不檢查它們的 ref 還指不指得到，所以 `edit` 移除了參數指到的那一筆時，那一組輸入照樣算數。別的名詞的 ref 照樣檢查。
  - `holds` 在第二組輸入上沿著這樣的 ref 讀到已經不在的筆時，性質求不出值（`INPUT_INVALID`），不是成立，也不是反例。
  - 至少一個，不重複；要有 `followUp`，也不能寫 `followUp` 改的名詞（`SHAPE_INVALID`）。沒有這個名詞時是 `UNKNOWN_NOUN`。
- `assume`、`followUp`、`holds` 裡可以引用公式和 Predicate；性質不出現在依賴圖和比較的位置裡。

## 型別規則

- 加減、比較、`min`、`max`、`if` 的兩支、`in` 的選項要同類、同幣別、同單位。不同幣別是 `CURRENCY_MISMATCH`，不同單位是 `UNIT_MISMATCH`。
- enum 的比較（`eq`、`neq`、`in` 的每個選項）兩邊的值要有交集，完全沒有交集時是 `TYPE_MISMATCH`（比較的結果永遠相同）；enum 字面值的型別就是它那一個值。比較的一邊是 `if` 時，每一支分別和另一邊檢查（巢狀的 `if` 展開）。`if` 本身的兩支一律取聯集，不在 `if` 報錯，由公式宣告的型別檢查。
- 乘除把單位的指數相加減，抵銷後是無量綱；`round`、`sum` 保留單位。換算寫成帶單位的字面值，例如公克換公斤是 `÷ 1000 g/kg`（`{ "literal": { "type": "decimal", "value": "1000", "unit": { "g": 1, "kg": -1 } } }`）。和帶單位的值加減、比較的字面值也要帶同樣的單位，`0` 也一樣。
- 幣別：金額乘金額、數值除以金額是 `TYPE_MISMATCH`；同幣別的金額相除時幣別抵銷，單位照乘除另外計算。
- 公式宣告的型別要放得下推得的型別：同類、同幣別、同單位，小數位數不超過宣告（超過要明確 `round`），宣告 `integer` 時結果必須是整數。
- 沒有值（D498 (1)）：`{ "absent": true }` 和任何型別都合得起來（`if` 的兩支、`coalesce`），但是不能當運算元，拿來比較或計算是 `TYPE_MISMATCH`。可能沒有值的運算式放進必填的公式、名詞或欄位不是型別錯誤，是要查的主張（README 的 `given`）；一定沒有值的才是 `TYPE_MISMATCH`。`coalesce` 的運算元和 `if` 的兩支同一套規則；enum 運算元的值都在其他運算元裡時（例如 `coalesce(status, "closed")` 的 `"closed"`），不必和比較的另一邊有交集。
- record（D498 (3)）：`eq`、`neq` 的兩邊要有相同的欄位，每個欄位都比得起來（集合的欄位要有交集，相同是值完全一樣）；直接寫的 `{ "record" }` 可以省略對方可以不給的欄位。兩邊的整筆有一邊沒有值時求不出值（`VALUE_ABSENT`）；裡面的欄位兩邊都沒有值算相同，只有一邊沒有值算不同。record 不能比大小、不能用 `in`，也不能當算術的運算元。裡面有清單的照「順序和相同」比。放進公式、名詞或欄位時，每個欄位各自照宣告的型別檢查。診斷的訊息寫出完整的路徑，例如 `field body.code`、`f.body.code is outside 0..9`。
- 單位只是型別檢查：同一份定義去掉所有 `unit` 之後，求值的結果逐項相同。
- 時間（D465）：`instant − instant` 是 duration（scale 0）；`instant ± duration` 是 instant，duration 要是整數秒（scale 0，帶小數秒的要先 `round`，否則是 `SCALE_MISMATCH`）；`duration ± duration` 是 duration，scale 取較細的；duration 乘、除不帶幣別、單位的數值還是 duration，duration 除以 duration 是不帶單位的數值。instant 不能乘除、`round`、`sum`。duration 和 instant 只和同一種時間比較、取 `min`、`max`、放進同一個 `if`，和數值混用是 `TYPE_MISMATCH`。
- 文字（D467、D497）：`eq`、`neq`，以及照碼位先後的 `gt`、`gte`、`lt`、`lte`（不看語系，也不是 UTF-16 單位的順序）；不能用 `in`，兩邊都要是 text。`matches` 和 `foldCase` 只收 text。宣告的 `maxLength`、`pattern` 和數值的範圍一樣在求值時檢查（`RESULT_OUT_OF_RANGE`），不是型別錯誤。
- `foldCase`（D497）：`letters` 必填。`ascii` 只把 A–Z 換成 a–z；`unicode` 是 Unicode 完整的 case folding（CaseFolding.txt 的 C 和 F），不是轉小寫，也不看語系：`ΟΔΟΣ` 和 `οδοσ`、`STRASSE` 和 `straße` 都相同。結果可能比原本長。資料的版本是 `EXPRESSION_UNICODE_VERSION`（D500）。
- 集合（D466）：`union`、`intersect`、`difference`、`subset` 兩邊的 `values` 要有交集（空集合的字面值和誰都相容），完全沒有交集時是 `TYPE_MISMATCH`；結果可能放進去的值是兩邊的聯集。例外（D537）：`union` 的兩邊都直接是集合的字面值時不用有交集，例如 `{ "op": "union", "args": [{ "literal": { "type": "set", "values": ["MON"] } }, { "literal": { "type": "set", "values": ["TUE"] } }] }` 的型別是 `MON`、`TUE` 兩個值的集合。只看直接寫的：一邊是 `if` 或另一個運算時照舊，即使裡面都是字面值；要把這種值合起來，寫成一個字面值，或把一邊放進宣告了集合型別的公式。字面值沒有寫來自哪一個 enum，兩邊是不是同一種由呼叫端檢查。`contains` 的值是 enum，要有可能在集合裡。集合不能用 `eq`、`neq`、`in` 和比大小比較，改用 `subset`、`contains`、`isEmpty`。宣告集合的公式，推得的值都要在宣告的 `values` 裡。
- 裝文字、整數和識別值的集合：
  - `union`、`intersect`、`difference`、`subset`、`if` 的兩支、`coalesce` 的運算元，和 `contains` 的值，裡面的值要能用 `eq` 比：文字對文字，整數對同單位的整數，識別值照對方識別欄位的型別。不能比是 `TYPE_MISMATCH`，單位不同是 `UNIT_MISMATCH`；字面值不寫單位，所以有單位的整數集合不能和不是空的字面值一起算。空集合的字面值和誰都相容；只有 `contains` 直接拿沒寫 `of` 的空集合時，值還是要寫 enum，改寫成 `of` 是那種值的空集合就可以。
  - **不同清單的識別值不能一起算**（D551 (12)）：指到不同清單（而且不是 `identitiesOf` 說的同一份）的兩個 ref 集合，和用 `contains` 拿一個識別值去問另一份清單的集合，都是 `TYPE_MISMATCH`。識別值是 ref 欄位的值，和 list 名詞的識別欄位；清單公式和裡面的清單的識別欄位沒有 ref 指得到，當成一般的值。算過的（`foldCase`、`sum`、加減）和經過公式的（宣告成一般的型別）也是一般的值，和誰都可以比。`if`、`coalesce` 可以在不同清單的集合或識別值裡選一個；選出來的再和別的一起算時，每一支都要對得上另一邊的某一支。和一般的值聯集過的集合也是一般的集合。真的要當成一般的文字或整數比時，把一邊宣告成那種值的集合：一筆裡的欄位改它自己的型別，名詞可以經過公式，例如型別是 `{ "type": "set", "of": { "type": "text" } }` 的公式直接讀那個 ref 集合。
  - 識別值是 enum 的 ref 集合可以和寫出來的 enum 值的字面值一起算，還不能和 enum 值的集合的名詞、欄位、公式一起算（`TYPE_MISMATCH`）。
  - `intersectOver` 不收這種集合（`TYPE_MISMATCH`）：空的 list 的交集是可以放的全部值，文字和整數列不出來。改寫成 `forall` 加 `contains`。
  - 公式、名詞（`followUp`）和欄位宣告成這種集合時，元素的種類不同是 `TYPE_MISMATCH`；某個值超出 `of` 的範圍、長度或樣式，或超過 `maxItems`，和其他的範圍一樣在求值時檢查（`RESULT_OUT_OF_RANGE`）。宣告成 `of` 是 ref 的，值要取自指到同一份清單的 ref 集合，這樣指到的那一筆一定存在；其他的值宣告成識別欄位的型別的集合。
  - 不能用 `eq`、`neq`、`in` 直接比，和 enum 值的集合相同；是 record 或清單的欄位時跟著整筆一起比，照元素相不相同，不看順序。
  - `map` 把欄位設成這種集合時，只能照抄同一筆自己的那一個欄位，或在可以不給時改成沒有值。

## 值

`evaluateExpression` 的輸入和 `expressionValueSchema` 產生的 JSON Schema 描述同一種寫法：duration、instant 是上面的 ISO 8601 字串，text 是字串，集合是不重複的值的陣列（順序不拘）；數值是十進位字串，依數學上的值判斷是否在型別的格點上（scale 2 時 `"1.250"` 和 `"1.25"` 是同一個值，`"1.255"` 不在格點上；integer 也接受 `"2.0"`；`-0` 等於 `0`），位數不超過 `maxDigits`，要在 `min`、`max` 之間；單位和幣別由型別決定，值不另外寫；enum 是 `values` 裡的字串；record 是欄位齊全、沒有多餘欄位的物件；list 和裡面的清單是這種物件的陣列。`optional` 的名詞沒有值時寫 `null`，省略是漏寫（`INPUT_MISSING`）；`optional` 的欄位沒有值時省略，寫 `null` 是 `INPUT_INVALID`。JSON Schema 把前者寫成 `anyOf` 加上 `null`，後者不列進 `required`；有 `onlyIf` 的欄位也不列，條件寫在 `allOf` 的 `if`、`then`、`else`；record 是 `additionalProperties: false` 的 `object`。JSON Schema 把格點和範圍寫成 `pattern`，帶單位的數值另外有 `x-bedrock-unit` 標註，值是正規的單位字串（例如 `"1/kg"`，不含幣別）。duration、instant 的 `pattern` 只寫文法和 duration 的小數位數（instant 不檢查日期是否存在），範圍寫在 `x-bedrock-min`、`x-bedrock-max` 標註，標準的驗證器不檢查，所以擋得比 `evaluateExpression` 鬆；schema 的 `description` 寫明這一點；text 有 `maxLength`；有 `pattern` 時 schema 的 `pattern` 是 `^(?:<樣式>)$`（標準的 `pattern` 不是整段比對；命名的一段拿掉名稱），一行文字的規則放在 `allOf`；集合是 `uniqueItems` 的 `array`，`of` 寫的集合另外有 `items`（每一個值的 schema，ref 的帶 `x-bedrock-ref`）和 `maxItems`；`uniqueItems` 看不出 `"1"` 和 `"1.0"` 相同。有識別欄位的 list 帶 `x-bedrock-identity`（識別欄位的 key），宣告 `ordered` 的帶 `"x-bedrock-ordered": true`；ref 欄位是對方識別欄位的值的 schema 加上 `x-bedrock-ref`（對方 list 的名稱），對方識別欄位的型別由呼叫端用 `expressionValueSchema` 的 `refs` 選項給（key 是 list 的名稱，沒給時是 `UNKNOWN_NOUN`）。識別值不重複、ref 指到存在的那一筆，標準的驗證器都不檢查，`description` 寫明這一點。

### 正規形式

求值的結果：`optional` 的公式沒有值時是 `{ "type": "absent" }`；record 是 `{ "type": "record", "fields": { "<key>": <結果> } }`，沒有值的欄位不列；record 裡的清單是 `{ "type": "list", "items": [<record 的結果>, ...] }`，照輸入的順序；duration 寫成正規的期間（天、時、分、秒依序拆開，是 0 的項目不寫，秒的小數去掉結尾的零，0 是 `PT0S`，負的在前面加 `-`，例如 `P1DT1H1M1.5S`）；instant 寫成 `YYYY-MM-DDThh:mm:ssZ`，算出來超出 0001 到 9999 年時是 `RESULT_OUT_OF_RANGE`；集合是 `{ "type": "set", "values": [...] }`，照型別的 `values` 的順序，`of` 寫的集合照值的先後。比較的紀錄（`comparisons`）和比較的切換點裡，時間的兩邊是秒數（instant 從 1970-01-01T00:00:00Z 起算）。

數值的正規形式（`canonicalExpressionDecimal`）：去掉小數部分結尾的零，全部是零時連小數點一起去掉，`-0` 寫成 `0`，例如 `"1.250"` 是 `"1.25"`。這和 `bedrock/decision` 的 solver 產生的見證是同一種寫法。存放值的一方在寫入時轉成這個形式，同一個值只有一種寫法；`defineExpression` 和 `evaluateExpression` 依數學上的值判斷，不要求輸入已經是正規形式。
