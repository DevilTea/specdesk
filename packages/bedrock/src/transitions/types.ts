// 走狀態的輸入和結果（docs/rfc/domains/17-state-model.md §1.3、§1.5、§2、§5.3）。這裡不認得操作、Rule 或 Lifecycle（D344）：呼叫端把規格換成「起點」和「下一步」。

/** 至少一個原因。內容由呼叫端定，這裡只收集、去掉重複。 */
export type TransitionReasons = readonly [string, ...string[]]

/** 起點。沒有 `doubts` 是真的可能的起點，有的是猜的（17 章 §1.2）。 */
export interface TransitionStart<State> { readonly state: State, readonly doubts?: TransitionReasons }

/**
 * 往前一步。沒有 `doubts` 是確定做得到；有的只是可能做得到，寫為什麼（17 章 §1.5）。`lost` 是「不知道會變成什麼」：之後每一個條件都是不知道，一律只算可能。
 */
export type TransitionStep<State, Label>
	= | { readonly label: Label, readonly to: State, readonly lost?: undefined, readonly doubts?: TransitionReasons }
		| { readonly label: Label, readonly lost: true, readonly doubts: TransitionReasons }

/** 從一個狀態出發的每一步。`omitted`：還有別的走法，因為檢查的範圍沒有列出來（例如清單放不下），寫為什麼。 */
export interface TransitionMoves<State, Label> { readonly steps: Iterable<TransitionStep<State, Label>>, readonly omitted?: TransitionReasons }

/**
 * `next` 和 `key` 要是純函式：同一個狀態每次給一樣的步驟，印走法時會再問一次。`key` 相同的當成同一個狀態，後面的走法和每一個條件都要一樣。
 *
 * 剛做的事（17 章 §1.3）有條件讀到時，要放進狀態和 `key`。
 *
 * **不能改傳進去的狀態**，條件也是：同一個狀態會用好幾次。改到 `key` 看得出來的地方會丟錯；看不出來的查不到。
 */
export interface TransitionSystem<State, Label> {
	readonly starts: Iterable<TransitionStart<State>>
	readonly next: (state: State) => TransitionMoves<State, Label>
	readonly key: (state: State) => string
}

/** 一個條件在一個時刻：是、否，或不知道（和為什麼）。 */
export type TransitionTruth = boolean | { readonly unknown: TransitionReasons }
export type TransitionCondition<State> = (state: State) => TransitionTruth

interface Asked<State> {
	/**
	 * 這個時刻要不要判斷，例如主張說的主體存在了沒有。沒寫就是每一刻都要。`absence` 不判斷的時刻，正在看著的照樣繼續看。
	 *
	 * 主體還不存在，但是剛做的事說不出是對誰做的那一刻也要：`assert`、`when`、`after` 裡有那個 `happens` 時，它是不知道，四種主張都一樣（D570 (6)）。漏掉那一刻，可能說錯成立。
	 */
	readonly applies?: (state: State) => boolean
}

/** 四種主張（17 章 §2）。 */
export type TransitionClaim<State>
	= | Asked<State> & { readonly kind: 'invariant' | 'reachability', readonly assert: TransitionCondition<State> }
		| Asked<State> & { readonly kind: 'recoverability', readonly when?: TransitionCondition<State>, readonly assert: TransitionCondition<State> }
		| Asked<State> & {
			readonly kind: 'absence'
			readonly after: TransitionCondition<State>
			readonly until?: TransitionCondition<State>
			readonly never: TransitionCondition<State>
			/** `after` 成立的那一刻的 `never`：剛做的事當成「沒有」（17 章 §2）。`never` 沒有讀剛做的事時，給同一個函式。一定要給，因為漏了會說錯。 */
			readonly neverAtStart: TransitionCondition<State>
		}

export interface TransitionBudget {
	/** 最多幾個狀態，正整數；起點不管幾個都放。全部的主張共用。 */
	readonly maxStates?: number
	/** 每看一個時刻之前、每展開一個狀態之前各問一次，要便宜。回傳文字就停下來，文字寫進 `exhausted`（用完 CPU 時間、記憶體）。 */
	readonly stop?: () => string | undefined
}

/** 走法裡的一步，和做完之後的狀態；`lost` 是不知道會變成什麼。 */
export type TransitionTraceStep<State, Label>
	= | { readonly label: Label, readonly state: State, readonly lost?: undefined, readonly doubts?: TransitionReasons }
		| { readonly label: Label, readonly lost: true, readonly doubts: TransitionReasons }
export interface TransitionTrace<State, Label> {
	readonly start: TransitionStart<State>
	readonly steps: readonly TransitionTraceStep<State, Label>[]
	/** `absence`：從第幾個時刻開始看（0 是起點，n 是第 n 步之後）。 */
	readonly watchedFrom?: number
}

/** 走到「不知道會變成什麼」的一種原因、一條走法（最後一步就是它），和走到那一步之前是不是都確定做得到；有確定的走法時給確定的，而且是最短的。 */
export interface TransitionLoss<State, Label> { readonly doubts: TransitionReasons, readonly reached: 'certainly' | 'possibly', readonly trace: TransitionTrace<State, Label> }

interface Checked<State, Label> {
	/** 回答這一條主張走過幾個狀態、幾條不重複的邊；和同一份圖先前問過什麼無關。 */
	readonly states: number
	readonly edges: number
	/** 停下來之前碰到的每一種；找到確定的答案就停，所以可能不是全部。 */
	readonly losses: readonly TransitionLoss<State, Label>[]
	/** 範圍沒有列出來的走法的原因，排序過；同樣只到停下來為止。有的時候，成立只在這個範圍裡算數，碰不碰得到門檻由呼叫端看（17 章 §5.1）。 */
	readonly omitted: readonly string[]
}

/**
 * - `holds`：成立。`reachability` 附最短的走法。`vacuous`：從來沒有要判斷的時刻（`subject`，主體沒有存在過），前提（`when`、`after`）一次都不可能成立（`premise`），或不確定碰不碰得到（`unsure`，D570 (4)）：只有不知道，或只在可能走得到的時刻成立。`subject` 而且有 `omitted` 時是 `undecided`；有 `limits` 時是不是試得不夠，要呼叫端自己看（D570 (8)）。
 * - `fails`：確定不成立。`trace` 是走到那一刻的最短走法；`reachability` 沒有，`vacuous` 的意思和上面相同。
 * - `undecided`：沒有查完。`reasons` 排序過、不重複，是全部看得到的原因：不知道的條件、不確定的走法、不知道會變成什麼，和擋住「走不到」「沒有路」「主體做不到」的 `omitted`、`limits`；`possible` 是一條看不出結論的走法，`ends` 是最後一刻看到什麼：`found` 是主張在那一刻不成立（`reachability` 是要找的時刻，`recoverability` 是從那裡看不到任何路），但是走法、`when`、開始或停止看的時刻不確定，或還有沒放進來的走法；`unknown` 是條件或回去的路不知道；`lost` 是不知道會變成什麼。`exhausted` 是用完哪一種預算（`states` 是狀態數），這時 `reasons` 可以是空的。
 */
export type TransitionResult<State, Label> = Checked<State, Label> & (
	| { readonly status: 'holds', readonly vacuous?: 'subject' | 'premise' | 'unsure', readonly trace?: TransitionTrace<State, Label> }
	| { readonly status: 'fails', readonly vacuous?: 'subject', readonly trace?: TransitionTrace<State, Label> }
	| { readonly status: 'undecided', readonly reasons: readonly string[], readonly exhausted?: string, readonly possible?: { readonly ends: 'found' | 'unknown' | 'lost', readonly trace: TransitionTrace<State, Label> } }
)

export interface TransitionCheckOptions {
	/** 模型本身就沒有放進全部走法的原因（例如參數只試了幾個值）。有任何一個時，不說「走不到」「沒有路」（17 章 §5.3）。 */
	readonly limits?: readonly string[]
}
