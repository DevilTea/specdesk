export type BudgetLimit = 'work' | 'depth' | 'macrostep'

export class EngineBudgetExceeded extends Error {
	constructor(readonly limit: BudgetLimit) {
		super(`Engine ${limit} budget exhausted.`)
	}
}

/** A child scope charges the same global work counter, with an additional local cap. */
export class EngineBudget {
	#used = 0

	constructor(readonly maxWork: number, readonly maxDepth = 128, private readonly parent?: EngineBudget) {
		if (!Number.isSafeInteger(maxWork) || maxWork < 0 || !Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 128)
			throw new RangeError('Invalid internal engine budget.')
	}

	get used() {
		return this.#used
	}

	consume(amount = 1) {
		if (amount > this.maxWork - this.#used)
			throw new EngineBudgetExceeded(this.parent ? 'macrostep' : 'work')
		this.parent?.consume(amount)
		this.#used += amount
	}

	checkDepth(depth: number) {
		if (depth > this.maxDepth)
			throw new EngineBudgetExceeded('depth')
	}

	macrostep(maxWork: number): EngineBudget {
		return new EngineBudget(maxWork, this.maxDepth, this)
	}
}
