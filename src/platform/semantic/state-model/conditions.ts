import { UNKNOWN_VALUE } from 'bedrock/expression'

import { claimConditions, claimReferences, claimSubjects, happensWith, mapHappens, type ClaimCondition, type RuleClaim } from '../claim-format'
import { compiledName } from '../decision-table-compile'
import type { ExpressionWorld } from '../expression-world'
import { toBedrockType } from '../noun-type'
import type { Evaluator, Truth } from './evaluate'
import { unknownReads, type View } from './moment'
import { compilePatched, hole, truthHole, truthOf, BOOLEAN_HOLE, type HoleType } from './patched'
import { readsOf } from './reads'
import { distinctReasons, type Reason } from './reasons'

/** 剛做的事符不符合主張的每一個 `happens`（照順序，`t`、`f`、`u` 是不知道）；`unclear` 是有一個說不出是對哪一個主體做的（17 §2〔共識：D570 (6)〕）。 */
export type Happened = Readonly<{ truths: string; unclear: boolean; who: 'this' | 'other' | 'unclear' }>
export type Call = Readonly<{ operation: string; outcome: string; given: ReadonlyMap<string, unknown>; who: Happened['who'] }>

export type ClaimConditions = Readonly<{
	/** 做完一個操作之後的「剛做的事」；和主張問的都不符合時是 undefined，和沒有人做事一樣。`view.moment` 是做完之後的。 */
	happened: (call: Call, view: View) => Happened | undefined
	/** 主張的一個條件；沒有寫的是 undefined。 */
	truth: (field: ClaimCondition, view: View, happened: Happened | undefined) => Truth
	/** 為什麼不知道。 */
	reasons: (field: ClaimCondition, view: View, happened: Happened | undefined) => readonly Reason[]
	/** 這個欄位有沒有問剛做的事。 */
	asks: (field: ClaimCondition) => boolean
	/** 這個欄位裡有沒有一個 `happens`，這一次說不出是對誰做的。 */
	unclear: (field: ClaimCondition, happened: Happened | undefined) => boolean
}>

type Node = Readonly<{ operation: string; outcome: string | undefined; with: readonly (readonly [noun: string, expression: unknown])[]; fields: Set<ClaimCondition> }>

/** 編譯主張的條件一次，對很多個時刻求值；編譯不過（B 級的錯）時是 undefined。 */
export function compileConditions(world: ExpressionWorld, evaluator: Evaluator, claim: RuleClaim): ClaimConditions | undefined {
	const fields = claimConditions(claim.claim)
	const nodes: Node[] = []
	const holes: Record<string, HoleType> = {}
	const predicates: Record<string, unknown> = {}
	for (const field of fields) {
		predicates[field] = mapHappens(claim.claim[field], '', (node) => {
			const { operationId, outcome } = node.happens
			const at = nodes.length
			nodes.push({ operation: String(operationId), outcome: typeof outcome === 'string' ? outcome : undefined, with: happensWith(node), fields: new Set([field]) })
			holes[`h${at}`] = BOOLEAN_HOLE
			return truthHole(`h${at}`)
		})
	}
	for (const [at, node] of nodes.entries()) for (const [index, [noun, expression]] of node.with.entries()) {
		const type = world.noun(noun)?.type
		if (!type) return undefined
		const name = `w${at}x${index}`
		holes[name] = toBedrockType(type, 'id', world.universe, { names: compiledName }) as unknown as HoleType
		predicates[name] = { op: 'eq', args: [hole(name), expression] }
	}
	const compiled = compilePatched(world, { predicates, holes })
	if (!compiled) return undefined
	const listed = new Set(claimSubjects(claim.claim))
	const reads = new Map(fields.map(field => [field, readsOf(world, [{ references: claimReferences(claim, [field]) }], listed)]))
	const mark = (happened: Happened | undefined, at: number): unknown => {
		const found = happened?.truths[at]
		return found === 't' ? true : found === 'u' ? UNKNOWN_VALUE : false
	}
	const asked = (field: ClaimCondition) => [...nodes.entries()].filter(([, node]) => node.fields.has(field)).map(([at]) => at)
	return {
		happened: ({ operation, outcome, given, who }, view) => {
			if (who === 'other' || !nodes.some(node => node.operation === operation && (node.outcome === undefined || node.outcome === outcome))) return undefined
			const values = new Map(nodes.flatMap((node, at) => node.with.map(([noun], index) => [`w${at}x${index}`, given.has(noun) ? given.get(noun) : UNKNOWN_VALUE] as const)))
			const holds = compiled.run(evaluator.inputs(compiled.closure, view), values)
			const truths = nodes.map((node, at) => {
				if (node.operation !== operation || (node.outcome !== undefined && node.outcome !== outcome)) return 'f'
				const parts = node.with.map((_, index) => truthOf(holds(`w${at}x${index}`)))
				return parts.includes(false) ? 'f' : who === 'unclear' || parts.includes('unknown') ? 'u' : 't'
			}).join('')
			return /[tu]/u.test(truths) ? { truths, unclear: who === 'unclear' && truths.includes('u'), who } : undefined
		},
		truth: (field, view, happened) => truthOf(compiled.run(evaluator.inputs(compiled.closure, view), new Map(nodes.map((_, at) => [`h${at}`, mark(happened, at)])))(field)),
		reasons: (field, view, happened) => {
			const open = asked(field).filter(at => happened?.truths[at] === 'u')
			const unsure = open.map((at): Reason => happened!.unclear ? { code: 'subject_unclear', operation: nodes[at]!.operation } : { code: 'value_unknown', operation: nodes[at]!.operation, nouns: nodes[at]!.with.map(([noun]) => noun).sort() })
			const read = unknownReads(world, view, reads.get(field)!, {})
			// 只有剛做的事不知道時，不另外寫「求不出」。
			return distinctReasons([...unsure, ...unsure.length > 0 && read.every(reason => reason.nouns === undefined && reason.lifecycles === undefined) ? [] : read])
		},
		asks: field => asked(field).length > 0,
		unclear: (field, happened) => happened?.unclear === true && asked(field).some(at => happened.truths[at] === 'u'),
	}
}

