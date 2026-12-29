/**
 * 走狀態時哪裡看不出來（17 §5.6〔共識：D563〕），代碼和位置照那張表；位置都是 ID。前面是一次呼叫會遇到的，後面是走完之後才看得出來的；保證和時間的（`duty_*`、`time_grid`）還沒有。
 *
 * `value_unknown` 是讀到不知道的值：`nouns`、`lifecycles` 是不知道的那幾個，兩個都沒有時是求不出（沒給的值拿去算、除以零），或決策表的格子比到「沒有」。那個值**為什麼**不知道，這一步看不出來：沒寫
 * `effect`、沒寫 `initial` 或更早就不知道會變成什麼時，要換成那時的代碼，由走狀態的那一層換。
 */
export type ReasonCode =
	| 'spec_invalid'
	| 'effect_missing'
	| 'effect_conflict'
	| 'value_unknown'
	| 'value_out_of_type'
	| 'outcome_undecided'
	| 'external_after_failed_condition'
	| 'unavailable_unhandled'
	| 'exists_unhandled'
	| 'choice_impossible'
	| 'subject_not_given'
	| 'subject_unclear'
	| 'construct_not_compared'
	| 'owner_missing'
	| 'start_guessed'
	| 'assume_never_holds'
	| 'subjects_too_few'
	| 'threshold_not_reached'
	| 'fresh_not_exhausted'
	| 'values_not_covered'
	| 'not_found_in_range'
	| 'budget'
	| 'replay_mismatch'

export type Reason = Readonly<{
	code: ReasonCode
	operation?: string
	outcome?: string
	noun?: string
	event?: string
	lifecycle?: string
	/** 條件、`choices` 的限制在哪一條 Rule，用哪個 Predicate 或決策表。 */
	rule?: string
	predicate?: string
	table?: string
	/** 對不上的那幾條 `effect` 在哪幾條 Rule。 */
	effects?: readonly string[]
	nouns?: readonly string[]
	lifecycles?: readonly string[]
	/** 沒有對照過的是哪一種寫法、用完的是哪一種預算、範圍有哪幾項限定。 */
	detail?: string
	/** 主張的哪一個比較：條件的欄位，和它是裡面的第幾個比較（照寫的順序）。 */
	comparison?: string
}>

/** 去掉重複的，留第一個。 */
export function distinctReasons(reasons: readonly Reason[]): readonly Reason[] {
	const found = new Map<string, Reason>()
	for (const reason of reasons) {
		const key = JSON.stringify(Object.entries(reason).sort(([left], [right]) => left < right ? -1 : 1))
		if (!found.has(key)) found.set(key, reason)
	}
	return [...found.values()]
}

/** 原因和文字互換：`bedrock/transitions` 的原因是文字，同一個代碼、同一個位置要是同一段。 */
export const reasonText = (reason: Reason): string => JSON.stringify(Object.fromEntries(Object.entries(reason).filter(([, value]) => value !== undefined).sort(([left], [right]) => left < right ? -1 : 1)))
export const reasonOf = (text: string): Reason => JSON.parse(text) as Reason
