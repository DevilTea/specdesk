// 放回去的錯（計畫 §3.3、17 章 §7）：載入產品引擎時換掉一小段，不改檔案。要換的那一段必須剛好出現一次，不然直接丟出。
// 只放 4a 做得到、產品的引擎有對應的一小段的；第 1 輪的三類引擎現在就是錯的，不用放。
const C = 'check-claim.ts', S = 'system.ts', T = 'step.ts', V = 'values.ts'
export const MUTANTS = [
	['§1.4', '條件不通過時的外部失敗當成確定', T, [["passed.length > 0 ? unsure : [{ code: 'external_after_failed_condition', operation: call.operation, outcome: outcome.id }]", 'passed.length > 0 ? unsure : []']]],
	['§1.4', '已經有了也不換成 whenExists', T, [['parts.operation.outcomes.find(item => item.id === outcome.whenExists)', 'parts.operation.outcomes.find(() => false)']]],
	['§1.5', '不合型別的那一步當成不會發生', T, [['if (outside.length > 0) return [...absent, lost(outside, conflicts)]', 'if (outside.length > 0) return [...absent]']]],
	['§1.5', '挑不到值當成不能呼叫', T, [['return sure ? found : [...found,', 'return sure || true ? found : [...found,']]],
	['§1.3', '同一份依序好幾個事件，只走第一個', T, [["fireEvents(reach, [start], events) : []", 'fireEvents(reach, [start], events.slice(0, 1)) : []']]],
	['§1.2', '剛建立的主體的事件，從現在的狀態開始', T, [['created !== undefined && lifecycleSubject(world, lifecycle) === created ? 0 :', 'false ? 0 :']]],
	['§5.1', '別的主體做的事當成不會發生', C, [['this.others = othersMatter(world, { ...relevant, spent: values.spent }, on.claim)', 'this.others = othersMatter(world, { ...relevant, spent: values.spent }, on.claim).slice(0, 0)']]],
	['§5.1', '沒試到關鍵的值也說成立', C, [['const covered = coverage.missed(() => this.stop() !== undefined)', 'const covered = coverage.missed(() => this.stop() !== undefined).slice(0, 0)']]],
	['§5.1', '碰不到門檻也說成立', C, [['thresholds.stuck(starts, counter.again, counter.larger) : thresholds.missed(starts, stops))', '[] : [])'], ['for (const step of beyond.found(starts.map(item => item.key))) {', 'for (const step of beyond.found(starts.map(item => item.key)).slice(0, 0)) {']]],
	['§5.1', '不看值用完了沒有', C, [['for (const item of spentAll?.missed(starts) ?? []) {', 'for (const item of (spentAll?.missed(starts) ?? []).slice(0, 0)) {']]],
	['§5.1', '前提在範圍裡沒有成立過，也說成立', C, [['this.unsure = distinctReasons(unsure)', 'this.unsure = []'], ['if (!counter) for (const { by, unsure: only } of premises', 'if (!counter && false) for (const { by, unsure: only } of premises']]],
	['§5.1', '範圍放不下的一步不算有沒看的', S, [['omitted.add(reasonText({', 'void (reasonText({']]],
	['§5.1', '放不下的一步不記下來（門檻、前提都看不到）', S, [['blocked.push({ what, by, reached: over, after, doubts })', '']]],
	['§5.1', '數字的上限少一次', V, [['plus(largest([ZERO, ...against, ...start])!, times(plusBy, whole(2)))', 'largest([ZERO, ...against, ...start])!']]],
	['§5.1', '比較的數旁邊的值不試', V, [['for (const by of [-1, 0, 1]) add(', 'for (const by of [0]) add(']]],
	['§5.1', '只試了幾個值不列限定', C, [["limits.push({ kind: 'values', operation: operation.id, noun })", '']]],
	['§5.1', '只試了幾個值，還說確定走不到', C, [["bounds.push({ code: 'values_not_covered', operation: operation.id, noun })", '']]],
	['§5.1', '起點是猜的不列限定，也說確定', C, [["limits.push({ kind: 'start', noun })", ''], ["bounds.push({ code: 'start_guessed', noun })", '']]],
	['§2', 'happens 算到別的主體做的', S, [["who: whose.includes('other') ? 'other' : whose.includes('unclear') ? 'unclear' : 'this'", "who: 'this'"]]],
	['§1.1', '外面決定的值不會再變', S, [["for (const noun of free) for (const value of optionsFor(state, noun, []).values)", "for (const noun of free.slice(0, 0)) for (const value of optionsFor(state, noun, []).values)"]]],
	['§1.3', '環境事件不看條件', S, [['if (stopped) continue', '']]],
	['§1.3', '環境事件不會發生', S, [['for (const item of relevant.environment) for (const { move,', 'for (const item of relevant.environment.slice(0, 0)) for (const { move,']]],
	['§1.1', 'fresh 不避開挑過、用過的值', S, [['return used.has(key) || now.has(key) ? undefined : unsure', 'return unsure'], ["!present.has(wordKey(kind, value)) && !barred.has(value)", '!barred.has(value)']]],
	['§5.3', '不確定做得到的一步當成確定', S, [["steps.push(step.doubts.length > 0 ? { label, to, doubts: reasonsOf(step.doubts) } : { label, to })", 'steps.push({ label, to })']]],
]
export function mutate(at, url, source) {
	const [, , file, reps] = MUTANTS[at]
	if (!url.endsWith(`/state-model/${file}`)) return source
	for (const [from, to] of reps) { if (source.split(from).length !== 2) throw new Error(`第 ${at} 個：那一段出現 ${source.split(from).length - 1} 次：${from}`); source = source.replace(from, () => to) }
	return source
}
