// bedrock/expression 的序列化型別（D306、D307、D310）。
// 名詞（有型別的定義）、公式（Formula）和判斷（Predicate）共用同一套 Expression：Predicate 是回傳 Boolean 的 Expression。
import type { DiagnosticBase } from '../core/diagnostic'
import type { BooleanScalarType, DecimalScalarType, EnumScalarType, IntegerScalarType, MoneyScalarType, ScalarRange } from '../core/scalar'
import type { SourcePath } from '../core/types'
import type { Unit } from '../core/unit'

export type { DeepReadonly, SourcePath } from '../core/types'

/** 乘除和 round 的捨入方式。 */
export type ExpressionRoundingMode = 'half-up' | 'half-even' | 'down' | 'up' | 'floor' | 'ceiling'

/**
 * 單位（量綱）：作者自訂的單位名稱 → 非零整數指數，例如每公斤是 `{ "kg": -1 }`（D359）。每個名稱是獨立的基本單位，
 * 沒有隱含的換算；名稱分大小寫、要是 NFC，不能有空白、`*`、`/`、`^` 和括號，也不能是 `1`。無量綱不寫單位。
 */
export type ExpressionUnit = Unit

/** 數值型別在 core 的純量型別上加的欄位：core 的範圍（十進位字串）和單位。 */
export interface ExpressionNumericRefinement extends ScalarRange {
	unit?: ExpressionUnit
}

/**
 * 純量的型別，種類是 core 的那一套（D326 第 5 點）。數值的範圍和值都用十進位字串，求值時是精確十進位，不經過 JS number。
 * - `integer`：整數。
 * - `decimal`：最多 `scale` 位小數的十進位數。
 * - `money`：帶幣別的金額，最多 `scale` 位小數；不同幣別不能相加、比較。幣別不是單位，`unit` 另外計算。
 * - `enum`：`values` 是不重複、不空的一行字串（API 實際送的傳輸值，例如 `IN_PROGRESS`）。
 */
export type ExpressionScalarType = ExpressionGivenType & ExpressionOptional & ExpressionWithin

/**
 * 內部用，形狀檢查不收：`record` 展開之後（lowering.ts）一個欄位有沒有值受外層的 `record` 限制。`within` 是外層的標記（同一層的名詞，或同一個 list 的欄位）：可以不給的
 * `record` 多一個只有一種值、可以沒有值的 enum，有值就是那一筆有給。標記沒有值時這個欄位一定沒有值；`tied` 是必填的欄位：標記有值時一定有值。有 `within` 的型別一定是
 * `optional`。
 */
export interface ExpressionWithin {
	within?: string
	tied?: true
}

/**
 * 名詞、list 的欄位和公式的型別可以加 `optional`（D498 (1)）：可以沒有值。沒有值和 `false`、`"0"`、空的文字、空的集合都不同；直接拿來算是求不出值
 * （`VALUE_ABSENT`），先用 `isPresent` 問有沒有，或用 `coalesce` 給替代的值。
 */
export interface ExpressionOptional {
	optional?: true
	/** 只有 list 和 `record` 的欄位可以寫，見 {@link ExpressionOnlyIf}。 */
	onlyIf?: ExpressionOnlyIf
}

/**
 * 同一筆的另一個欄位決定有沒有這個欄位（D498 (3)、D509）：`{ "kind": ["PERCENT"] }` 是同一筆的 `kind` 是這幾個值時才有，而且必填；其他時候不能給，`kind` 自己沒有值時也是。
 * 剛好一個 key，是同一筆的 enum 欄位；不能和 `optional` 一起寫。展開之後（lowering.ts）key 是展開的名稱，而且一定帶 `optional`。
 */
export type ExpressionOnlyIf = Readonly<Record<string, readonly string[]>>

type ExpressionGivenType
	= | BooleanScalarType
		| (IntegerScalarType & ExpressionNumericRefinement)
		| (DecimalScalarType & ExpressionNumericRefinement)
		| (MoneyScalarType & ExpressionNumericRefinement)
		| EnumScalarType
		| ExpressionDurationType
		| ExpressionInstantType
		| ExpressionTextType
		| ExpressionSetType

/**
 * 期間（D465）：秒數，最多 `scale` 位小數（沒寫是 0，寫 3 就到毫秒）。`min`、`max` 是 ISO 8601 的期間（`PT1S`），只收日、時、分、
 * 秒，1 天是 86400 秒。不帶 `unit`：不和帶單位的數值混用。
 */
export interface ExpressionDurationType {
	type: 'duration'
	scale?: number
	min?: string
	max?: string
}

/** UTC 的時間點（D465），整數秒。`min`、`max` 是 ISO 8601 的 UTC 時間（`2026-12-18T00:00:00Z`）；值在 0001 到 9999 年之間。 */
export interface ExpressionInstantType {
	type: 'instant'
	min?: string
	max?: string
}

/**
 * 一行文字（D467 (1)）：`maxLength` 是最多幾個字元（Unicode code point），`pattern` 是整段文字要符合的樣式（D497，寫法見
 * pattern.ts）。比較是 `eq`、`neq` 和照碼位先後的 `gt`、`gte`、`lt`、`lte`；證明時當成不透明的值。
 */
export interface ExpressionTextType {
	type: 'text'
	maxLength?: number
	pattern?: string
}

/** `foldCase` 換哪些字母（D497）：`ascii` 只有 A–Z，`unicode` 是 Unicode 完整的 case folding。 */
export type ExpressionFoldLetters = 'ascii' | 'unicode'

/** 樣式裡的一種字元（說明用）：一個字元、一段範圍，或一個類別（`digit`、`word` 只有 ASCII，`any` 是任何字元）。 */
export type ExpressionPatternCharacters
	= | { text: string }
		| { from: string, to: string }
		| { class: 'any' | 'digit' | 'notDigit' | 'word' | 'notWord' | 'space' | 'notSpace' }

/** 樣式的結構（說明用，`describeExpressionPattern`）：連續的固定字元合成一段 `text`；`max` 沒寫是沒有上限。 */
export type ExpressionPatternPart
	= | { kind: 'text', text: string }
		/** 這幾種字元裡的一個；`not` 是這幾種以外的一個。 */
		| { kind: 'characters', not?: true, characters: readonly ExpressionPatternCharacters[] }
		| { kind: 'repeat', part: ExpressionPatternPart, min: number, max?: number }
		| { kind: 'sequence', parts: readonly ExpressionPatternPart[] }
		| { kind: 'choice', options: readonly ExpressionPatternPart[] }
		| { kind: 'group', name: string, part: ExpressionPatternPart }

/**
 * enum 值的集合（D466）：`values` 是可以放進集合的 enum 值（寫法和 enum 的 `values` 相同）。值是不重複的 enum 值的陣列。名稱沿用
 * `ExpressionScalarType`：它是「不是 list 的型別」，集合也算。
 */
export interface ExpressionSetType {
	type: 'set'
	values: readonly string[]
}

/**
 * 文字、整數或某份清單的識別值的集合（D466、D508）：`of` 是裡面的值的型別，範圍和 text、integer、ref 欄位相同，不能寫 `optional`、`onlyIf`。`maxItems` 是最多幾個值；沒有寫時，有上下界的 integer 是範圍裡的
 * 個數，ref 是對方清單的 `maxItems`。值是不重複的陣列，順序不算。求值、證明和抽樣時是只有識別欄位的清單（open-sets.ts）。
 */
export interface ExpressionOpenSetType extends ExpressionOptional {
	type: 'set'
	of: ExpressionSetElementType
	maxItems?: number
}
export type ExpressionSetElementType
	= | ExpressionTextType
		| (IntegerScalarType & ExpressionNumericRefinement)
		| { type: 'ref', list: string }

/**
 * list 的欄位指向另一個 list 的一筆（D467 (2)）：`list` 是同一份定義裡的 list 名詞，要宣告識別欄位；值是那一筆的識別值，型別就是對方
 * 識別欄位的型別。只能當 list 的欄位。`optional` 是可以不指到任何一筆。
 */
export interface ExpressionRefType extends ExpressionOptional, ExpressionWithin {
	type: 'ref'
	list: string
}

/**
 * 一筆有欄位的資料（D498 (3)）：`fields` 以欄位的 key 識別，沒有列的欄位不能出現。欄位可以是另一筆 `record`；ref 只能出現在 list 的一筆裡面。
 */
export interface ExpressionRecordType extends ExpressionOptional {
	type: 'record'
	fields: Readonly<Record<string, ExpressionFieldType>>
}

/** list 和 `record` 的欄位的型別：純量、ref、`record`，或裡面的清單。 */
export type ExpressionFieldType = ExpressionScalarType | ExpressionOpenSetType | ExpressionRefType | ExpressionRecordType | ExpressionInnerListType

/**
 * 明細這種 record 的 list：`fields` 以欄位的 key 識別（key 是小寫開頭的 camelCase）；`identity` 是識別欄位的 key（D467 (2)），欄位的型別是
 * text、integer 或 enum，不能是 `optional`，值在 list 裡不重複。一筆裡面可以再有清單（{@link ExpressionInnerListType}）。
 *
 * `ordered` 是順序也算內容：逐筆的運算可以讀 `{ position }`，兩份清單每個位置都相同才相等。沒有宣告時順序不算，兩份清單是同樣的內容、同樣的筆數就相等。它是型別的一部分：
 * 一份有宣告、一份沒有的不是同一種型別。
 */
export interface ExpressionListType {
	type: 'list'
	fields: Readonly<Record<string, ExpressionFieldType>>
	maxItems?: number
	identity?: string
	ordered?: true
	/** @internal */
	inside?: ExpressionPool
}

/**
 * `record` 或 list 的一筆裡面的清單（D498 (3)、D508）：只屬於那一筆，識別值在那一筆的清單裡不重複，別處的 ref 指不進來。`record` 名詞裡的用
 * `{ noun, follow }` 逐筆讀，list 的每一筆裡面的用 `{ field, of }`。
 */
export interface ExpressionInnerListType extends ExpressionListType, ExpressionOptional {}

/** 名詞的型別：純量、集合、`record`，或 list。 */
export type ExpressionValueType
	= | ExpressionScalarType
		| ExpressionOpenSetType
		| ExpressionRecordType
		| ExpressionListType

export interface ExpressionNoun {
	type: ExpressionValueType
	/** 有 `identity` 的 list 名詞才有：它的識別值算這個名稱的 list 名詞的，兩份可以一起算（D551 (12)）；例如還沒檢查過的同一種資料。那個名詞不必在定義裡。 */
	identitiesOf?: string
	description?: string
}

/** 字面值；帶單位的數值和帶單位的值加減、比較時，字面值也要帶同樣的單位（包括 `0`）。 */
export type ExpressionLiteral
	= | { type: 'boolean', value: boolean }
		| { type: 'integer', value: string, unit?: ExpressionUnit }
		| { type: 'decimal', value: string, unit?: ExpressionUnit }
		| { type: 'money', currency: string, value: string, unit?: ExpressionUnit }
		| { type: 'enum', value: string }
		/** 期間，ISO 8601（`PT12H`、`PT0.2S`），只收日、時、分、秒。 */
		| { type: 'duration', value: string }
		/** UTC 的時間點，ISO 8601（`2026-12-18T00:00:00Z`）。 */
		| { type: 'instant', value: string }
		/** 一行文字。 */
		| { type: 'text', value: string }
		/** enum 值的集合：不重複的 enum 值，可以是空的。 */
		| { type: 'set', values: readonly string[] }
		/** 文字或整數的集合：不重複的值，可以是空的。 */
		| { type: 'set', of: 'text' | 'integer', values: readonly string[] }

/**
 * 性質的 `holds` 裡的引用可以加 `run: "followUp"`，讀第二組輸入求出來的值；沒寫是來源輸入（D361）。其他地方不能寫。
 */
export type ExpressionRun = 'followUp'

/**
 * 只在展開之後的定義裡（lowering.ts）：全部的筆裡面的清單接成的一份。`list` 是外面那一層，每一筆屬於它的第幾筆記在欄位 `#owner`；筆數上限、識別欄位和順序是每一份各自的；`mark` 是外面那一筆的欄位，
 * 有值才有這一份。
 */
export interface ExpressionPool { readonly list: string, readonly mark: string, readonly maxItems?: number, readonly identity?: string, readonly ordered?: true }

/**
 * 逐筆求值的運算讀哪一份清單：list 名詞的名稱，或 `record` 名詞裡面的清單（D498 (3)），例如 `{ noun: "order", follow: ["lines"] }`；經過的 `record` 或清單自己沒有值時求不出值。
 * `{ field: "lines", of: "order" }` 是外面讀到的那一筆裡面的清單，`follow` 往它的 `record` 欄位裡面走，`of` 的規則和讀欄位相同。
 * `{ formula: "topBids" }` 是清單公式的結果；那個公式求不出值時，讀它的也求不出值。
 */
export type ExpressionListSource = string | { noun: string, follow: readonly string[] } | { formula: string } | { field: string, of?: string, follow?: readonly string[] }

/** 只在展開之後的定義裡：這個運算只讀外面那一筆（`of` 的規則和讀欄位相同）裡面的那一份。 */
export interface ExpressionWithinItem { readonly of?: string }

/**
 * 只在展開之後的定義裡（整份清單的比較，lowering.ts）：`at` 是只讀和外面那一筆（代號）位置相同的那一筆，沒有時一筆都沒有；`run` 是讀第二組輸入的清單（和引用的 `run` 相同）。
 */
export interface ExpressionPairing { readonly at?: string, readonly run?: ExpressionRun }

/** 一層排序：依 `by` 的值，`asc`（沒寫時）由小到大，`desc` 由大到小。`by` 是數值、時間或文字，文字照碼位的順序。 */
export interface ExpressionOrderKey { readonly by: ExpressionNode, readonly direction?: 'asc' | 'desc' }

/**
 * 有 `first` 時從清單挑出排在第一的那一筆，算出 `of`（沒寫是整筆的 `record`）；一筆都沒有時沒有值。
 * - 只看 `where` 成立的；它們依 `orderBy` 一層一層比，每一層的 `by` 都要有值。`orderBy` 只有清單有宣告 `ordered` 時可以不寫，取的是位置最前面的。
 * - 清單有宣告 `ordered` 時，`orderBy` 每一層都平手的取原本順序最前面的那一筆（D511）。
 * - 沒有宣告的，好幾筆並列第一時，`of` 都算出同樣的結果（或都沒有值）才算得出來，否則是 `ORDER_TIED`。沒被選到的不求 `of`。
 *
 * 沒有 `first` 時結果是清單，只能是清單公式（{@link ExpressionFormula} 的 `type` 是 list）的整個運算式：
 * - 留下 `where` 成立的，依 `orderBy` 排，取前 `limit` 筆，每一筆算出 `of`（要是 `record`，每一筆都要有值）；沒寫的部分是全部、不排、不截、整筆。
 * - `limit` 是在清單外面求的 integer，有 `orderBy` 或清單有宣告 `ordered` 才能寫；算出負的是 `RESULT_OUT_OF_RANGE`。
 * - 清單沒有宣告 `ordered` 時，`limit` 切在並列的中間、並列的那幾筆 `of` 不全相同是 `ORDER_TIED`（D512）；公式的型別有 `ordered` 時，留下來的並列而且 `of` 不同也是。
 */
export interface ExpressionCollect extends ExpressionPairing {
	readonly op: 'collect'
	readonly list: ExpressionListSource
	readonly as?: string
	/** @internal */
	readonly within?: ExpressionWithinItem
	readonly where?: ExpressionPredicate
	readonly orderBy?: readonly ExpressionOrderKey[]
	readonly first?: true
	/** 只和沒有 `first` 的一起寫。 */
	readonly limit?: ExpressionNode
	readonly of?: ExpressionNode
	/**
	 * 只在展開之後的定義裡：清單沒有宣告 `ordered` 也照原本的順序決定平手。
	 * @internal
	 */
	readonly placed?: true
}

/**
 * 把幾份清單依 `args` 的順序接起來：先是第一份的每一筆，再來是第二份的。只能是清單公式的整個運算式，每一份都是沒有 `first` 的 {@link ExpressionCollect}，至少一份。
 * - 同樣的一筆出現兩次就是兩筆；公式的型別有識別欄位時，識別值重複（同一份裡或不同的兩份）是 `RESULT_OUT_OF_RANGE`。
 * - 並列只在同一份裡面看，規則和單獨一個 `collect` 相同；有一份求不出值，整個就求不出值。
 */
export interface ExpressionConcat {
	readonly op: 'concat'
	readonly args: readonly ExpressionNode[]
}

export type ExpressionNode
	= | { literal: ExpressionLiteral }
		/** 沒有值（D498 (1)）：`if` 的一支、`followUp` 或 `optional` 的公式的值。拿來比較或計算是型別錯誤，問有沒有用 `isPresent`。 */
		| { absent: true }
		/**
		 * `follow` 讀 `record` 名詞、公式裡面的欄位（D498 (3)），例如 `{ noun: "response", follow: ["status"] }`；經過的 `record` 沒有值時求不出值。名詞是
		 * list、或讀到清單時是整份清單：只能放進 `record` 的清單欄位、問有沒有值，或用 `eq`、`neq` 和同一種型別的清單比。
		 */
		| { noun: string, run?: ExpressionRun, follow?: readonly string[] }
		| { formula: string, run?: ExpressionRun, follow?: readonly string[] }
		/** 組一筆 `record`（D498 (3)）：欄位的 key → 值；可以不給的欄位省略就是沒有值。 */
		| { record: Readonly<Record<string, ExpressionNode>> }
		/**
		 * 內部用，形狀檢查不收：`record` 展開之後的求值順序（lowering.ts）。依序：`evaluated` 每一個都要求得出來（沒有值也可以；好幾個求不出時，算哪一個和寫的順序無關）；
		 * `needs` 每一個都要有值，否則是讀到沒有的值；最後是 `arg` 的值，`required` 是一定要有值，寫的是訊息裡的名稱（`f.a`）。`certain` 只給分析看：前面都通過時 `arg` 一定有值。
		 * `reads` 是 `arg` 代表的那份清單：求值不看它，但它是這個運算式用到的名詞，反例和樣本要有它的內容。
		 */
		| { op: 'checked', reads?: string, evaluated?: readonly ExpressionNode[], needs?: readonly ExpressionNode[], arg: ExpressionNode, required?: string, certain?: true }
		/**
		 * 只能出現在對 list 逐筆求值的地方（`sum` 的 `of`、`where`，`count` 的 `where`，`forall`、`exists` 的 `holds`，`unionOver`、
		 * `intersectOver` 的 `of`，`collect` 的 `where`、`orderBy`、`of`）：目前這一筆的欄位。`follow` 沿 ref 讀對方那一筆的欄位（D467 (3)）：`field` 和 `follow` 除了最後一個
		 * 都要是 ref 欄位或 `record` 欄位，例如 `{ field: "view", follow: ["app", "designSystem"] }` 是 `w.view.app.designSystem`。
		 * `of` 是哪一筆的代號（逐筆運算的 `as`）：外面還有別的一筆時一定要寫，只有一筆時可以省略。
		 */
		| { field: string, of?: string, follow?: readonly string[] }
		/**
		 * 代號是 `position` 的那一筆在它自己那份清單裡是第幾筆，從 1 起算（裡面的清單各自從 1 算）；沒有單位的整數。那份清單要宣告 `ordered`，代號一定要寫。
		 */
		| { position: string }
		| { op: 'add' | 'sub', args: readonly [ExpressionNode, ExpressionNode] }
		| { op: 'mul' | 'div', args: readonly [ExpressionNode, ExpressionNode], scale?: number, rounding?: ExpressionRoundingMode }
		| { op: 'round', arg: ExpressionNode, scale: number, rounding: ExpressionRoundingMode }
		| { op: 'min' | 'max', args: readonly ExpressionNode[] }
		| { op: 'if', condition: ExpressionPredicate, then: ExpressionNode, else: ExpressionNode }
		/** `as` 替這一筆取代號，裡面的 `{ field, of }` 用它說讀哪一筆；逐筆的運算可以放在另一個的裡面（D487 (2) 的擴充）。 */
		| ({ op: 'sum', list: ExpressionListSource, as?: string, within?: ExpressionWithinItem, of: ExpressionNode, where?: ExpressionPredicate } & ExpressionPairing)
		/** 集合的聯集、交集、差集（D466）。 */
		| { op: 'union' | 'intersect' | 'difference', args: readonly [ExpressionNode, ExpressionNode] }
		/** 集合裡有幾個值（D466），結果是 integer。 */
		| { op: 'count', arg: ExpressionNode }
		/** list 裡 `where` 成立的筆數（D467 (3)），沒有 `where` 是全部的筆數；結果是 integer。 */
		| ({ op: 'count', list: ExpressionListSource, as?: string, within?: ExpressionWithinItem, where?: ExpressionPredicate } & ExpressionPairing)
		/** 第一個有值的（D498 (1)）；前面有值時後面的不求值，全部沒有值時沒有值。 */
		| { op: 'coalesce', args: readonly ExpressionNode[] }
		/** 不分大小寫的寫法（D497）：兩邊都換過再比，就是不分大小寫的比較。 */
		| { op: 'foldCase', arg: ExpressionNode, letters: ExpressionFoldLetters }
		/** 每一筆的集合 `of` 的聯集、交集（D466）；空的 list 的聯集是空集合，交集是型別的全部值。 */
		| ({ op: 'unionOver' | 'intersectOver', list: ExpressionListSource, as?: string, within?: ExpressionWithinItem, of: ExpressionNode } & ExpressionPairing)
		| ExpressionCollect
		| ExpressionConcat

export type ExpressionComparisonOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'

/** 和 decision 的 Predicate 同一種形狀，運算元是 expression 的 Expression；另外可以用名稱引用別的 Predicate。 */
export type ExpressionPredicate
	/**
	 * `eq`、`neq` 也比整筆 `record` 和整份清單（型別要相同）：`record` 每個欄位相同，沒有值的欄位兩邊都沒有值才相同，集合逐值比；清單照 {@link ExpressionListType} 的 `ordered`。
	 * 兩邊都要有值，否則求不出值。
	 */
	= | { op: ExpressionComparisonOperator, args: readonly [ExpressionNode, ExpressionNode] }
		| { op: 'in', args: readonly [ExpressionNode, readonly ExpressionNode[]] }
		| { op: 'all' | 'any', args: readonly ExpressionPredicate[] }
		| { op: 'not', args: readonly [ExpressionPredicate] }
		/** 有沒有值（D498 (1)）。 */
		| { op: 'isPresent', args: readonly [ExpressionNode] }
		/** 整段文字符合樣式（D497），寫法和 text 型別的 `pattern` 相同。 */
		| { op: 'matches', args: readonly [ExpressionNode], pattern: string }
		/** 集合包含這個 enum 值（D466）。 */
		| { op: 'contains', args: readonly [ExpressionNode, ExpressionNode] }
		/** 前一個集合的每個值都在後一個集合裡（D466）。 */
		| { op: 'subset', args: readonly [ExpressionNode, ExpressionNode] }
		/** 集合是空的（D466）。 */
		| { op: 'isEmpty', args: readonly [ExpressionNode] }
		/** list 的每一筆都（`forall`）或至少一筆（`exists`）讓 `holds` 成立（D467 (3)）；空的 list 時 `forall` 成立、`exists` 不成立。 */
		| ({ op: 'forall' | 'exists', list: ExpressionListSource, as?: string, within?: ExpressionWithinItem, holds: ExpressionPredicate } & ExpressionPairing)
		| { predicate: string, run?: ExpressionRun }

/** 公式。`type` 是 list 時（清單公式），`expression` 整個是一個沒有 `first` 的 {@link ExpressionCollect}。 */
export interface ExpressionFormula {
	type: ExpressionValueType
	expression: ExpressionNode
	description?: string
}

export interface ExpressionPredicateDefinition {
	predicate: ExpressionPredicate
	description?: string
}

/** `followUp` 裡 list 名詞的寫法：每一筆明細照 `set` 改欄位（運算式讀的是來源那一筆的欄位），沒列的欄位照抄（D361）。 */
export interface ExpressionListMap {
	op: 'map'
	/** 來源那一筆的代號：`set` 裡有逐筆的運算時用。 */
	as?: string
	set: Readonly<Record<string, ExpressionNode>>
}

/**
 * `followUp` 裡改一份清單的寫法：先移除、再改、再新增，全部讀來源輸入，至少寫一個。沒列到的筆和欄位照抄。
 * - `remove`：移除 `where` 成立的每一筆。
 * - `change`：移除之後留下的筆裡，`where` 成立的（沒寫是每一筆）照 `set` 改欄位。沒有 `where` 的 `change` 就是 `map`。
 * - `add`：照寫的順序接在最後的幾筆，讀不到清單的任何一筆。
 */
export interface ExpressionListEdit {
	edit: {
		remove?: { as?: string, where: ExpressionPredicate }
		change?: { as?: string, where?: ExpressionPredicate, set: Readonly<Record<string, ExpressionNode>> }
		add?: readonly { record: Readonly<Record<string, ExpressionNode>> }[]
	}
}

/**
 * 撰寫的性質（D361）：對每一組合法的來源輸入，`assume` 成立時 `holds` 要成立。
 * - `assume`：來源輸入要滿足的前提，沒寫是一律成立。
 * - `followUp`：第二組輸入，名詞 → 由來源輸入算出的新值；沒列的名詞照抄。list 名詞用 `map`、`edit`，或 `{ formula }` 整份換成一個清單公式的結果。算出來的值
 *   超出名詞的範圍時，這組來源輸入不算（捨棄）。
 * - `holds`：要成立的 Predicate；引用加上 `run: "followUp"` 讀第二組輸入的值。
 * - `sourceOnly`：只屬於來源輸入的名詞，例如一次呼叫的參數。第二組輸入照抄它們的值，但是不檢查它們的 ref 還指不指得到；沿著指不到的 ref 讀是求不出值。來源輸入的 ref 照樣檢查。
 *   有 `followUp` 才能寫，不能寫 `followUp` 改的名詞。
 * 性質不被引用，名稱自成一個名稱空間。
 */
export interface ExpressionProperty {
	assume?: ExpressionPredicate
	followUp?: Readonly<Record<string, ExpressionNode | ExpressionListMap | ExpressionListEdit>>
	sourceOnly?: readonly string[]
	holds: ExpressionPredicate
	description?: string
}

export interface ExpressionDefinition {
	nouns: Readonly<Record<string, ExpressionNoun>>
	formulas?: Readonly<Record<string, ExpressionFormula>>
	predicates?: Readonly<Record<string, ExpressionPredicateDefinition>>
	properties?: Readonly<Record<string, ExpressionProperty>>
}

/** expression 產生的 diagnostic code（D311：UPPER_SNAKE，不加 namespace）。 */
export type ExpressionDiagnosticCode
	= | 'JSON_INVALID'
		| 'SHAPE_INVALID'
		| 'NAME_INVALID'
		| 'NUMBER_INVALID'
		| 'RANGE_INVALID'
		| 'UNIT_INVALID'
		| 'PATTERN_INVALID'
		| 'UNKNOWN_NOUN'
		| 'UNKNOWN_FORMULA'
		| 'UNKNOWN_PREDICATE'
		| 'UNKNOWN_FIELD'
		| 'FIELD_OUTSIDE_LIST'
		/** `of` 不是外面任何一筆的代號，或外面不只一筆卻沒有寫 `of`。 */
		| 'UNKNOWN_ITEM'
		| 'REFERENCE_CYCLE'
		| 'TYPE_MISMATCH'
		| 'CURRENCY_MISMATCH'
		| 'UNIT_MISMATCH'
		| 'SCALE_MISMATCH'
		| 'ROUNDING_REQUIRED'
		| 'DEFINITION_LIMIT'
		| 'DEFINITION_NOT_VALIDATED'
		| 'INPUT_MISSING'
		| 'INPUT_INVALID'
		| 'INPUT_OUT_OF_RANGE'
		| 'INPUT_UNEXPECTED'
		| 'RESULT_OUT_OF_RANGE'
		| 'DIVISION_BY_ZERO'
		| 'VALUE_ABSENT'
		/** `collect` 並列第一的幾筆算出不同的結果，選哪一筆定不下來。 */
		| 'ORDER_TIED'
		| 'EVALUATION_LIMIT'
		| 'QUERY_INVALID'
		| 'PROOF_UNSUPPORTED'
		| 'PROOF_LIMIT'
		| 'SAMPLE_LIMIT'

/**
 * `error`：寫入或求值的錯誤；`incomplete`：上限用完或不支援的證明，不代表違規。和 lifecycle 一樣用 severity 表示未完成
 * （decision 用 code 和外層的 status；D311 不合併 severity）。
 */
export interface ExpressionDiagnostic extends DiagnosticBase<ExpressionDiagnosticCode, 'error' | 'incomplete', SourcePath> {
	related?: readonly SourcePath[]
	/** `VALUE_ABSENT`：沒有給的是哪一個（{@link ExpressionAbsentSource}）；直接寫 `{ absent: true }` 時沒有。 */
	absent?: ExpressionAbsentSource
}

/** 沒有值的來源（D498 (1)）：沒有給的名詞、list 的欄位，自己寫了 `{ absent: true }` 的公式，或 `collect` 在 `first` 這份清單裡一筆符合的都沒有；`follow` 是 `record` 裡面的哪一個欄位（D498 (3)）。清單在一筆裡面時，`list`、`first` 的 `noun` 是最外面的名詞、`follow` 一路走到那份清單。 */
export type ExpressionAbsentSource = { noun: string, follow?: readonly string[] } | { list: string | { noun: string, follow: readonly string[] }, field: string, follow?: readonly string[] } | { formula: string, follow?: readonly string[] } | { first: string | { noun: string, follow: readonly string[] } | { formula: string } }

/**
 * 輸入：數值用十進位字串（money 的幣別和單位由名詞的型別決定），boolean 用 boolean，enum 用字串，duration、instant 用 ISO 8601
 * 的字串，text 用字串，set 用值的陣列（不重複，順序不算），list 用物件陣列。`optional` 的名詞沒有值時寫 `null`（省略是漏寫），`optional` 的欄位沒有值時
 * 省略（寫 `null` 是值不合型別）。`record` 是物件，裡面的欄位和 list 的一筆同一種寫法；裡面的清單是物件陣列。
 */
export type ExpressionInputScalar = string | boolean | readonly string[]
/** 一筆：`record` 的值，或 list 的一筆。 */
export interface ExpressionInputRecord { readonly [field: string]: ExpressionInputScalar | ExpressionInputRecord | readonly ExpressionInputRecord[] }
export type ExpressionInputValue = ExpressionInputScalar | null | ExpressionInputRecord | readonly ExpressionInputRecord[]
export type ExpressionInputs = Readonly<Record<string, ExpressionInputValue>>

/** 公式的結果：數值寫成宣告的 scale 的十進位字串（例如 money scale 2 是 `"1080.00"`）；單位見公式宣告的型別。 */
export type ExpressionOutputValue
	= | { type: 'boolean', value: boolean }
		| { type: 'integer', value: string }
		| { type: 'decimal', value: string }
		| { type: 'money', currency: string, value: string }
		| { type: 'enum', value: string }
		/** 正規的 ISO 8601 期間：天、時、分、秒依序拆開，0 的項目不寫，秒的小數去掉結尾的零（`P1DT1H`、`PT0.5S`、`PT0S`）。 */
		| { type: 'duration', value: string }
		| { type: 'instant', value: string }
		| { type: 'text', value: string }
		/** enum 值照型別的 `values` 的順序；文字照碼位、整數照大小由小到大，識別值照對方識別欄位的型別。 */
		| { type: 'set', values: readonly string[] }
		/** 一筆 `record`：沒有值的欄位不列。 */
		| { type: 'record', fields: Readonly<Record<string, ExpressionOutputValue>> }
		/** `record` 裡面的清單，每一筆照輸入的順序；或清單公式的結果，照排好的順序（沒有 `orderBy` 時照來源的順序）。 */
		| { type: 'list', items: readonly { type: 'record', fields: Readonly<Record<string, ExpressionOutputValue>> }[] }
		/** `optional` 的公式沒有值。 */
		| { type: 'absent' }

export type ExpressionItemResult<T>
	= | { status: 'value', value: T }
		| { status: 'failed', diagnostic: ExpressionDiagnostic }

/**
 * 比較的位置（邊界覆蓋用）：公式和 Predicate 裡每一個 `eq`、`neq`、`gt`、`gte`、`lt`、`lte`。`scale` 是數值比較兩邊
 * 靜態 scale 較細的一個，`10^-scale` 是兩邊的差翻轉的間距；`perItem` 表示比較在逐筆求值的地方（`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver`、`collect`），每一筆各求一次。
 * duration、instant 是數值（秒數），`time` 是它的種類。
 */
export interface ExpressionComparisonSite {
	path: SourcePath
	operator: ExpressionComparisonOperator
	operand: 'number' | 'boolean' | 'enum' | 'text'
	time?: 'duration' | 'instant'
	scale?: number
	perItem: boolean
}

/**
 * 一次求值裡實際算到的一個比較和它兩邊的值：數值是精確的十進位字串（去掉結尾的零；duration、instant 是秒數，instant 從
 * 1970-01-01T00:00:00Z 起算），enum 和 text 是字串，boolean 是 boolean。
 * `item` 是 `sum` 裡那一筆明細的索引。
 */
export interface ExpressionComparisonRecord {
	path: SourcePath
	operator: ExpressionComparisonOperator
	left: string | boolean
	right: string | boolean
	result: boolean
	item?: number
}

/** 一次求值裡走到的一個 `if` 分支：`path` 是那個 `if` 的位置；同一個分支只列一次，照第一次走到的順序。 */
export interface ExpressionBranchRecord {
	path: SourcePath
	branch: 'then' | 'else'
}

/** 一個公式或 Predicate（求值紀錄用）。 */
export interface ExpressionDefinitionRef {
	kind: 'formula' | 'predicate'
	name: string
}

/** 求值讀到的：公式、Predicate，或名詞（輸入）。 */
export type ExpressionReadTarget = ExpressionDefinitionRef | { kind: 'noun', name: string }

/**
 * 一次求值裡，`from` 的本體實際讀到 `to` 的值：求值走到那個引用才算，`if` 沒走到的一邊、短路沒有算到的引用都不列出。同一組只列一次，照第一次讀到的順序。
 * 只記錄，不改變求值的結果。
 */
export interface ExpressionReadRecord {
	from: ExpressionDefinitionRef
	to: ExpressionReadTarget
}

export type ExpressionEvaluationResult
	= | { success: true, formulas: Readonly<Record<string, ExpressionItemResult<ExpressionOutputValue>>>, predicates: Readonly<Record<string, ExpressionItemResult<boolean>>>, comparisons?: readonly ExpressionComparisonRecord[], branches?: readonly ExpressionBranchRecord[], reads?: readonly ExpressionReadRecord[] }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

export interface ExpressionEvaluationRequest {
	formulas?: readonly string[]
	predicates?: readonly string[]
	/** true 時結果另外列出求值時算到的每個比較和兩邊的值（`comparisons`）。 */
	comparisons?: boolean
	/** true 時結果另外列出求值時走到的 `if` 分支（`branches`）。 */
	branches?: boolean
	/** true 時結果另外列出每個公式、Predicate 的本體實際讀到的公式、Predicate 和名詞（`reads`）。 */
	reads?: boolean
	/** 輸入是改過之後的一組值時，仍然是改之前的值的名詞（和性質的 `sourceOnly` 同一個意思）：不檢查它們的 ref 指不指得到，沿著指不到的 ref 讀是求不出值。 */
	sourceOnly?: readonly string[]
}

/** {@link ExpressionPropertyEvaluation} 要另外列出什麼。 */
export interface ExpressionPropertyEvaluationRequest {
	/** true 時結果另外列出在來源輸入上算到的每個比較和兩邊的值（`comparisons`）；第二組輸入上的不列。 */
	comparisons?: boolean
	/** true 時結果另外列出 `followUp` 的每個名詞，它的值實際讀到的公式、Predicate 和名詞（`reads`），和 `holds` 在來源輸入上讀到的（`holdsReads`）。 */
	reads?: boolean
}

/**
 * 一個性質在一組來源輸入上的結果：
 * - `holds`、`violated`：前提成立、第二組輸入合法、`holds` 求得出值，結果是成立或不成立。
 * - `unmet`：前提不成立。
 * - `discarded`：第二組輸入超出名詞的範圍，這組來源輸入不算；`diagnostic` 指出是哪一個名詞或欄位。
 * - `failed`：前提、第二組輸入或 `holds` 求值失敗（除以 0、讀到沒有的值、公式超出宣告的範圍、超過求值的上限）。
 * `followUp` 是算出來的第二組輸入（性質有 `followUp`、而且算得出來時）。`comparisons`、`reads`、`holdsReads` 只在 {@link ExpressionPropertyEvaluationRequest} 要求時有；`reads` 的 key 是 `followUp` 的名詞，值是算它
 * 的時候直接或經過別的定義讀到的，`holdsReads` 是求 `holds` 時讀到的（第二組輸入上的不列），中途求不出值時只有讀到那裡為止的。
 */
export type ExpressionPropertyEvaluation
	= | { success: true, outcome: 'holds' | 'violated' | 'unmet', followUp?: ExpressionInputs, comparisons?: readonly ExpressionComparisonRecord[], reads?: Readonly<Record<string, readonly ExpressionReadTarget[]>>, holdsReads?: readonly ExpressionReadTarget[] }
		| { success: true, outcome: 'discarded' | 'failed', diagnostic: ExpressionDiagnostic, followUp?: ExpressionInputs, comparisons?: readonly ExpressionComparisonRecord[], reads?: Readonly<Record<string, readonly ExpressionReadTarget[]>>, holdsReads?: readonly ExpressionReadTarget[] }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/**
 * 只問一個性質的 `followUp` 算出來的第二組輸入合不合法（D519），不看 `holds`；前提成立、`followUp` 的每個運算式都求得出值的來源輸入才算。
 * - `fits`：每個值都放得進名詞的型別：範圍、長度和樣式、`onlyIf`、`maxItems`、識別值不重複。
 * - `linked`：值都放得進型別時，`noun` 的每個 ref 都指得到第二組輸入裡的一筆。別的名詞的 ref 不看。`sourceOnly` 的名詞不能問。
 */
export type ExpressionFollowUpClaim
	= | { readonly kind: 'fits', readonly property: string }
		| { readonly kind: 'linked', readonly property: string, readonly noun: string }

/**
 * {@link ExpressionFollowUpClaim} 在一組來源輸入上的結果。`violated` 的 `diagnostic` 指到第一個不合法的地方（`INPUT_OUT_OF_RANGE`，或識別值重複、ref 指不到時的 `INPUT_INVALID`）；
 * `discarded` 只有問 `linked` 時有：值放不進型別，由 `fits` 回報。
 */
export type ExpressionFollowUpEvaluation
	= | { success: true, outcome: 'holds' | 'unmet', followUp?: ExpressionInputs }
		| { success: true, outcome: 'violated' | 'discarded' | 'failed', diagnostic: ExpressionDiagnostic, followUp?: ExpressionInputs }
		| { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 每個公式或 Predicate 依賴的名詞和公式（直接的和遞移的），以及反過來誰依賴它（給 Impact 用）。 */
export interface ExpressionDependencyEntry {
	nouns: readonly string[]
	formulas: readonly string[]
	predicates: readonly string[]
	transitiveNouns: readonly string[]
	transitiveFormulas: readonly string[]
	transitivePredicates: readonly string[]
}
export interface ExpressionDependencies {
	formulas: Readonly<Record<string, ExpressionDependencyEntry>>
	predicates: Readonly<Record<string, ExpressionDependencyEntry>>
	/** key 是名詞、公式或 Predicate 的名稱，值是遞移依賴它的公式和 Predicate（`formula:<名稱>`、`predicate:<名稱>`）。 */
	dependents: Readonly<Record<string, readonly string[]>>
}

export interface ExpressionLimits {
	/** 一份 definition 裡的運算式節點總數。 */
	maxNodes: number
	/** 運算式的巢狀深度。 */
	maxDepth: number
	/** 一次求值的 work 單位（每個節點算一次）。 */
	maxWork: number
	/** 一個 list 輸入最多幾筆。 */
	maxListItems: number
	/**
	 * 一個數值最多幾位數字（不算正負號和小數點）。輸入、字面值和每一步運算的結果都檢查；運算依結果的位數扣 work，
	 * 所以連續相乘造成的大數會在這裡停下來，回報 EVALUATION_LIMIT（定義裡的字面值是 DEFINITION_LIMIT）。
	 */
	maxDigits: number
}
