/**
 * `validate` 也列出 Lifecycle 的 merifold 檢查和整合層 lint（P1-19；24 §1）。測的不是這些檢查的測試（錨點、`eventPath`、主題、
 * 決策表）用這裡拿掉它們，只比對自己關心的診斷；這些檢查本身在 `tests/lifecycle-lint.test.ts`、`tests/lifecycles.test.ts`。
 * 「條件事件沒有 condition Rule」（P1-18）不拿掉。
 */
export const LIFECYCLE_CHECK_CODES: ReadonlySet<string> = new Set([
	'lifecycle.define_warning',
	'lifecycle.assertion_failed',
	'lifecycle.check_incomplete',
	'lifecycle.state_unreachable_under_guards',
	'lifecycle.guard_check_incomplete',
	'lifecycle.guard_value_changed_by_operation',
	'lifecycle.event_wording_missing',
	'lifecycle.state_wording_missing',
	'lifecycle.single_outcome_step',
	'lifecycle.interrupt_only_step',
	'lifecycle.fold_chain',
	'lifecycle.empty_state_machine',
	'lifecycle.user_cannot_finish',
	'lifecycle.fold_nondeterministic',
	'lifecycle.more_findings',
])

export function withoutLifecycleChecks<Item extends Readonly<{ code: string }>>(list: readonly Item[]): Item[] {
	return list.filter(item => !LIFECYCLE_CHECK_CODES.has(item.code))
}
