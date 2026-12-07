import type { DecisionExpression, DecisionLiteral, DecisionPredicate, SourcePath } from './types'
import { compareNumeric, equalValues, isNumeric } from '../core/decimal'

interface Demand {
	expression: DecisionExpression
	path: SourcePath
}
type Observer = (predicate: DecisionPredicate, path: SourcePath, result: boolean) => void

/** 純量和圖求值器共用的有順序、依需求驅動的 predicate 語意。 */
export function* predicateSteps(predicate: DecisionPredicate, path: SourcePath, observe?: Observer): Generator<Demand, boolean, DecisionLiteral> {
	let value: boolean
	switch (predicate.op) {
		case 'all':
		case 'any': {
			value = predicate.op === 'all'
			for (const [index, arg] of predicate.args.entries()) {
				const result = yield* predicateSteps(arg, [...path, 'args', index], observe)
				if (result !== value) {
					value = result
					break
				}
			}
			break
		}
		case 'not':
			value = !(yield* predicateSteps(predicate.args[0], [...path, 'args', 0], observe))
			break
		case 'in': {
			const subject = yield { expression: predicate.args[0], path: [...path, 'args', 0] }
			value = false
			for (const [index, arg] of predicate.args[1].entries()) {
				if (equalValues(subject, yield { expression: arg, path: [...path, 'args', 1, index] })) {
					value = true
					break
				}
			}
			break
		}
		default: {
			const left = yield { expression: predicate.args[0], path: [...path, 'args', 0] }
			const right = yield { expression: predicate.args[1], path: [...path, 'args', 1] }
			if (predicate.op === 'eq' || predicate.op === 'neq') {
				value = equalValues(left, right) === (predicate.op === 'eq')
			}
			else {
				if (!isNumeric(left) || !isNumeric(right))
					throw new TypeError('Ordering requires numeric operands')
				const comparison = compareNumeric(left, right)
				switch (predicate.op) {
					case 'gt':
						value = comparison > 0
						break
					case 'gte':
						value = comparison >= 0
						break
					case 'lt':
						value = comparison < 0
						break
					case 'lte':
						value = comparison <= 0
						break
				}
			}
		}
	}
	observe?.(predicate, path, value)
	return value
}

export function evaluatePredicate(predicate: DecisionPredicate, resolve: (expression: DecisionExpression) => DecisionLiteral): boolean {
	const steps = predicateSteps(predicate, [])
	let step = steps.next()
	while (!step.done)
		step = steps.next(resolve(step.value.expression))
	return step.value
}
