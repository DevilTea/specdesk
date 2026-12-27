import * as api from 'bedrock/transitions'

function assert(condition, message) {
	if (!condition)
		throw new Error(message)
}
assert(JSON.stringify(Object.keys(api)
	.sort()) === JSON.stringify(['checkTransitions', 'createTransitionGraph']), `Unexpected public exports: ${Object.keys(api)}`)
const graph = api.createTransitionGraph({
	starts: [{ state: 0 }],
	next: stock => ({ steps: [...(stock < 4 ? [{ label: 'restock', to: stock + 1 }] : []), ...(stock > 0 ? [{ label: 'sell', to: stock - 1, doubts: ['text only'] }] : [])] }),
	key: String,
})
const over = api.checkTransitions(graph, { kind: 'invariant', assert: stock => stock < 3 })
assert(over.status === 'fails' && over.trace.steps.map(step => step.label)
	.join() === 'restock,restock,restock', 'Counterexample failed')
assert(api.checkTransitions(graph, { kind: 'reachability', assert: stock => stock === 9 }).status === 'fails', 'Reachability failed')
const back = api.checkTransitions(graph, { kind: 'recoverability', assert: stock => stock === 0 })
assert(back.status === 'undecided' && back.reasons.join() === 'text only', 'Recoverability failed')
assert(api.checkTransitions(graph, { kind: 'absence', after: stock => stock === 4, never: stock => stock > 4, neverAtStart: stock => stock > 4 }).status === 'holds', 'Absence failed')
const endless = api.createTransitionGraph({ starts: [{ state: 0 }], next: state => ({ steps: [{ label: 'up', to: state + 1 }] }), key: String }, { maxStates: 10 })
assert(api.checkTransitions(endless, { kind: 'invariant', assert: () => true }).exhausted === 'states', 'Budget failed')
if (typeof document === 'undefined')
	// eslint-disable-next-line no-console -- stdout sentinel for the packed Node consumer.
	console.log('BEDROCK_TRANSITIONS_CONSUMER_PASS')
else
	document.body.textContent = 'BEDROCK_TRANSITIONS_CONSUMER_PASS'
