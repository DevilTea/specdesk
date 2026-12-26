import { rm } from 'node:fs/promises'
import { afterAll, afterEach, describe, expect, it } from 'vitest'

import { readForValidation } from '../src/platform/derived-index/focused'
import type { ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { claimGate, claimsIn } from '../src/platform/semantic/claim-plan'
import { runClaim } from '../src/platform/semantic/claim-runner'
import { claimJob, type ClaimSubject } from '../src/platform/semantic/claim-slice'
import { ownSampling } from '../src/platform/semantic/expression-sampling'
import { ExpressionWorld, type WorldResource } from '../src/platform/semantic/expression-world'
import type { ReplayOutcome } from '../src/platform/semantic/operation-conclusions'
import { replaySubject } from '../src/platform/semantic/replay'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { reissued, UUID } from './support/reissued'

// 主張的結果只看內容，不看 ID（20 §7「主張的結果」、D526 的背景）：同一份內容寫進兩個 Workspace，結論、層級和提醒要相同。驗收：
// (1) 全部的 ID 重新產生、資源的順序打亂，每一種主張的結果（換回原本的 ID 之後）完全相同。
// (2) 反例換回原本的 ID 之後能重放。
// (3) 內容分不出來的元素（對稱）、互相指到的資源，結論也相同。
// (4) 前提很少成立的主張：錯的規格要有反例，符合前提的樣本太少時要報沒有檢查完。

const cleanup: string[] = []
afterEach(() => setCheckLimits(undefined))
afterAll(() => Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))))

const int = (value: string) => ({ literal: { type: 'integer', value } })
const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })
const field = (name: string, of: string) => ({ field: name, of })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const all = (...args: unknown[]) => ({ op: 'all', args })
const not = (arg: unknown) => ({ op: 'not', args: [arg] })
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } } as SemanticOperation)
const rule = (alias: string, data: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } } as SemanticOperation)
const outcome = (key: string, kind: 'success' | 'failure', changes?: readonly string[]) => ({ key, code: key.toUpperCase(), title: key, kind, ...(changes ? { changes } : {}) })
const time = { type: 'instant' }
const number = { type: 'integer', min: '1' }

/** 會議室預約（試寫的規格縮小）；`checksDisabled` 是 false 時漏掉「停用的會議室不能預約」。 */
function booking(checksDisabled: boolean): readonly SemanticOperation[] {
	const upcoming = (v: string) => op('gt', field('startsAt', v), { noun: 'now' })
	return [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '預約', summary: '預約會議室。' } },
		noun('now', time), noun('startsAt', time), noun('endsAt', time), noun('roomId', { type: 'text' }), noun('newNumber', number), noun('caller', { type: 'text' }),
		noun('rooms', { type: 'list', identity: 'id', fields: [{ key: 'id', type: { type: 'text' } }, { key: 'disabled', type: { type: 'boolean' } }] }),
		noun('reservations', { type: 'list', identity: 'number', fields: [{ key: 'number', type: number }, { key: 'room', type: { type: 'ref', list: 'rooms' } }, { key: 'booker', type: { type: 'text' } }, { key: 'startsAt', type: time }, { key: 'endsAt', type: time }] }),
		{ op: 'create', kind: 'operation', alias: 'tmp:reserve', data: { key: 'reserve', title: '預約', params: ['roomId', 'startsAt', 'endsAt', 'caller'], outcomes: [
			outcome('noRoom', 'failure'), ...(checksDisabled ? [outcome('off', 'failure')] : []), outcome('badPeriod', 'failure'), outcome('taken', 'failure'), outcome('tooMany', 'failure'), outcome('sameNumber', 'failure'), outcome('reserved', 'success', ['reservations']),
		] } },
		rule('exists', { anchors: [{ operationId: 'reserve', kind: 'condition', outcome: 'noRoom', predicate: 'roomExists' }], expression: { predicates: { roomExists: { predicate: { op: 'exists', list: 'rooms', as: 'r', holds: op('eq', field('id', 'r'), { noun: 'roomId' }) } } } } }),
		rule('enabled', { anchors: [
			...(checksDisabled ? [{ operationId: 'reserve', kind: 'condition', outcome: 'off', predicate: 'roomIsOn' }] : []),
			{ operationId: 'reserve', kind: 'invariant', outcome: 'reserved', predicate: 'offRoomsAreFree' },
		], expression: { predicates: {
			roomIsOn: { predicate: { op: 'exists', list: 'rooms', as: 'r', holds: all(op('eq', field('id', 'r'), { noun: 'roomId' }), op('eq', field('disabled', 'r'), bool(false))) } },
			offRoomsAreFree: { predicate: { op: 'forall', list: 'reservations', as: 'v', holds: { op: 'any', args: [not(upcoming('v')), not(op('eq', { ...field('room', 'v'), follow: ['disabled'] }, bool(true)))] } } },
		} } }),
		rule('period', { anchors: [{ operationId: 'reserve', kind: 'condition', outcome: 'badPeriod', predicate: 'endsLater' }], expression: { predicates: { endsLater: { predicate: op('gt', { noun: 'endsAt' }, { noun: 'startsAt' }) } } } }),
		rule('overlap', { anchors: [{ operationId: 'reserve', kind: 'condition', outcome: 'taken', predicate: 'isFree' }, { operationId: 'reserve', kind: 'invariant', outcome: 'reserved', predicate: 'noOverlaps' }], expression: { predicates: {
			isFree: { predicate: not({ op: 'exists', list: 'reservations', as: 'v', holds: all(op('eq', field('room', 'v'), { noun: 'roomId' }), op('lt', field('startsAt', 'v'), { noun: 'endsAt' }), op('lt', { noun: 'startsAt' }, field('endsAt', 'v'))) }) },
			noOverlaps: { predicate: { op: 'forall', list: 'reservations', as: 'a', holds: { op: 'forall', list: 'reservations', as: 'b', holds: { op: 'any', args: [op('eq', field('number', 'a'), field('number', 'b')), op('neq', field('room', 'a'), field('room', 'b')), op('lte', field('endsAt', 'a'), field('startsAt', 'b')), op('lte', field('endsAt', 'b'), field('startsAt', 'a'))] } } } },
		} } }),
		rule('limit', { anchors: [{ operationId: 'reserve', kind: 'condition', outcome: 'tooMany', predicate: 'mayAddOne' }, { operationId: 'reserve', kind: 'invariant', outcome: 'reserved', predicate: 'withinLimit' }], expression: { predicates: Object.fromEntries(([['mayAddOne', 'lt'], ['withinLimit', 'lte']] as const).map(([key, compare]) =>
			[key, { predicate: op(compare, { op: 'count', list: 'reservations', as: 'v', where: all(op('eq', field('booker', 'v'), { noun: 'caller' }), upcoming('v')) }, int('3')) }])) } }),
		rule('unique', { anchors: [{ operationId: 'reserve', kind: 'condition', outcome: 'sameNumber', predicate: 'isNew' }], expression: { predicates: { isNew: { predicate: not({ op: 'exists', list: 'reservations', as: 'v', holds: op('eq', field('number', 'v'), { noun: 'newNumber' }) }) } } } }),
		rule('booked', { anchors: [{ operationId: 'reserve', kind: 'effect', outcome: 'reserved' }], expression: { effects: [{ outcome: 'reserved', set: { reservations: { edit: { add: [{ record: { number: { noun: 'newNumber' }, room: { noun: 'roomId' }, booker: { noun: 'caller' }, startsAt: { noun: 'startsAt' }, endsAt: { noun: 'endsAt' } } }] } } } }] } }),
	]
}

/** 公式、性質（有對的、有錯的、前提很少成立的）、決策表、`effect` 的比對和 `assume` 錨點以外的主張。 */
const VALUES: readonly SemanticOperation[] = [
	...ORDER_NOUNS,
	...ORDER_RULES,
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '別的', summary: '別的。' } },
	noun('amount', { type: 'integer', min: '0', max: '100000' }), noun('limit', { type: 'integer', min: '0', max: '100000' }), noun('level', { type: 'enum', values: ['low', 'high'] }), noun('code', { type: 'text', maxLength: 6, pattern: '[A-Za-z]{2}[0-9]{1,3}' }),
	rule('products', { expression: {
		formulas: { square: { type: { type: 'integer', min: '0', max: '500' }, expression: op('mul', { noun: 'amount' }, { noun: 'limit' }) } },
		properties: {
			rarely: { assume: all(op('eq', { noun: 'amount' }, { noun: 'limit' }), op('gt', { noun: 'amount' }, int('70'))), holds: op('gte', op('mul', { noun: 'amount' }, { noun: 'amount' }), { noun: 'limit' }) },
			wrong: { assume: op('eq', { noun: 'amount' }, { noun: 'limit' }), holds: op('lt', op('mul', { noun: 'amount' }, { noun: 'amount' }), int('90000')) },
			folded: { assume: { op: 'matches', args: [{ noun: 'code' }], pattern: 'A.*' }, holds: { op: 'matches', args: [{ op: 'foldCase', arg: { noun: 'code' }, letters: 'ascii' }], pattern: 'a.*' } },
		},
	} }),
	{ op: 'create', kind: 'operation', alias: 'tmp:raise', data: { key: 'raise', title: '提高', outcomes: [outcome('raised', 'success', ['amount'])] } },
	...(['1', '2'] as const).map(step => rule(`raise${step}`, { anchors: [{ operationId: 'raise', kind: 'effect', outcome: 'raised' }], expression: { effects: [{ outcome: 'raised', set: { amount: op('add', { noun: 'amount' }, int(step)) } }] } })),
]

/** 內容分不出來的兩個名詞和兩條 Rule、互相指到的兩份清單。 */
const SYMMETRIC: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '對稱', summary: '對稱。' } },
	noun('left', { type: 'integer', min: '0', max: '999' }), noun('right', { type: 'integer', min: '0', max: '999' }),
	...(['people', 'teams'] as const).map((key, index) => noun(key, { type: 'list', identity: 'id', fields: [{ key: 'id', type: number }, { key: 'other', type: { type: 'ref', list: ['teams', 'people'][index] } }, { key: 'size', type: number }] })),
	rule('sum', { expression: { properties: {
		small: { holds: op('lt', op('mul', { noun: 'left' }, { noun: 'right' }), int('900000')) },
		large: { assume: op('eq', { noun: 'left' }, { noun: 'right' }), holds: op('gte', op('mul', { noun: 'left' }, { noun: 'right' }), { noun: 'left' }) },
	} } }),
	...(['people', 'teams'] as const).map(list => rule(`linked${list}`, { expression: { predicates: { [`${list}Linked`]: { predicate: { op: 'exists', list, as: 'p', holds: op('gt', { ...field('other', 'p'), follow: ['size'] }, field('size', 'p')) } } } } })),
]

/** 讀到沒給的值，剛好要抽到 637 才看得到（`tests/semantic-optional-values.test.ts` 的例子）：種子含 ID 時大約 0.4% 的 ID 抽不到。 */
const RARE: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '折抵', summary: '折抵金額。' } },
	noun('serial', { type: 'integer', min: '0', max: '1000000000' }), noun('coupon', { type: 'integer', min: '1', max: '100', optional: true }),
	rule('rare', { expression: { predicates: { rare: { predicate: { op: 'any', args: [not(op('eq', op('mul', { noun: 'serial' }, { noun: 'serial' }), int('405769'))), op('gt', { noun: 'coupon' }, int('3'))] } } } } }),
	rule('later', { expression: { predicates: { later: { predicate: all(op('eq', { noun: 'serial' }, int('637')), { predicate: 'rare' }) } } } }),
]

/** 狀態、條件、列了卻沒有 `effect` 的名詞。 */
const STATES: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '燈', summary: '開關燈。' } },
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) } as SemanticOperation,
	noun('uses', { type: 'integer', min: '0', max: '900' }), noun('memo', { type: 'text' }), noun('most', { type: 'integer', min: '0', max: '900' }),
	{ op: 'create', kind: 'operation', alias: 'tmp:use', data: { key: 'use', title: '使用', params: ['most'], outcomes: [outcome('refused', 'failure'), outcome('used', 'success', ['uses', 'memo'])] } },
	rule('few', { anchors: [{ operationId: 'use', kind: 'condition', outcome: 'refused', predicate: 'below' }, { operationId: 'use', kind: 'invariant', outcome: 'used', predicate: 'small' }], expression: { predicates: { below: { predicate: op('lt', { noun: 'uses' }, { noun: 'most' }) }, small: { predicate: op('lte', op('mul', { noun: 'uses' }, { noun: 'uses' }), int('100000')) } } } }),
	...(['1', '2'] as const).map(step => rule(`use${step}`, { anchors: [{ operationId: 'use', kind: 'effect', outcome: 'used' }], expression: { effects: [{ outcome: 'used', set: { uses: { op: 'if', condition: { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }, then: op('add', { noun: 'uses' }, int(step)), else: { noun: 'uses' } } } }] } })),
]

/** 系統自己挑的值（D524）：`spare` 挑了但沒有限制（B 級），沒有別的地方讀到它。 */
const PICKS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '指派', summary: '指派主持人。' } },
	noun('hosts', { type: 'list', identity: 'name', fields: [{ key: 'name', type: { type: 'text' } }, { key: 'load', type: { type: 'integer', min: '0' } }] }),
	noun('bookings', { type: 'list', identity: 'number', fields: [{ key: 'number', type: number }, { key: 'host', type: { type: 'text' } }] }),
	noun('host', { type: 'text' }), noun('second', { type: 'text' }), noun('spare', { type: 'text' }), noun('newNumber', number), noun('most', { type: 'integer', min: '0', max: '9' }),
	{ op: 'create', kind: 'operation', alias: 'tmp:assign', data: { key: 'assign', title: '指派', params: ['most'], outcomes: [outcome('none', 'failure'), { ...outcome('assigned', 'success', ['bookings']), choices: [{ noun: 'host' }, { noun: 'second' }, { noun: 'spare' }, { noun: 'newNumber', fresh: true }] }] } } as unknown as SemanticOperation,
	rule('someone', { anchors: [{ operationId: 'assign', kind: 'condition', outcome: 'none', predicate: 'anyHost' }], expression: { predicates: { anyHost: { predicate: { op: 'exists', list: 'hosts', as: 'h', holds: op('lte', field('load', 'h'), { noun: 'most' }) } } } } }),
	...(['host', 'second'] as const).map(key => rule(`${key}Least`, { anchors: [{ operationId: 'assign', kind: 'choice', outcome: 'assigned', predicate: `${key}Least` }], expression: { predicates: { [`${key}Least`]: { predicate: { op: 'exists', list: 'hosts', as: 'h', holds: all(op('eq', field('name', 'h'), { noun: key }), { op: 'forall', list: 'hosts', as: 'o', holds: op('lte', field('load', 'h'), field('load', 'o')) }) } } } } })),
	rule('booked', { anchors: [{ operationId: 'assign', kind: 'effect', outcome: 'assigned' }], expression: { effects: [{ outcome: 'assigned', set: { bookings: { edit: { add: [{ record: { number: { noun: 'newNumber' }, host: { noun: 'host' } } }] } } } }] } }),
	rule('known', { anchors: [{ operationId: 'assign', kind: 'invariant', outcome: 'assigned', predicate: 'hostKnown' }], expression: { predicates: { hostKnown: { predicate: { op: 'exists', list: 'hosts', as: 'h', holds: op('eq', field('name', 'h'), { noun: 'host' }) } } } } }),
]

const written = async (operations: readonly SemanticOperation[]): Promise<readonly WorldResource[]> => {
	const { engine } = await expressionWorkspace(cleanup)
	await write(engine, operations)
	return (await indexOf(engine)).resources.map(({ kind, id, deleted, data }) => ({ kind, id, deleted, data }))
}

const compute = async (world: ExpressionWorld, subject: ClaimSubject): Promise<unknown> => {
	const { job, labels } = claimJob(world, subject)
	return labels.revert(await claimInSlice(structuredClone(job)))
}
const SEEDS = [1, 2, 3] as const

describe('the results of claims do not depend on the IDs', () => {
	it.each([['a booking', booking(true)], ['a booking that misses a check', booking(false)], ['values', VALUES], ['states', STATES], ['picks', PICKS]] as const)('gives the same result for every claim after all IDs are generated again: %s', async (name, operations) => {
		// 證明的預算小一點，讓「剛好做不完」的主張多一些：這時最容易隨順序改變。
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 256 })
		const resources = await written(operations)
		const world = new ExpressionWorld(resources)
		const subjects = claimsIn(world).map(({ subject }) => subject)
		expect(subjects.length).toBeGreaterThan(4)
		const before = await Promise.all(subjects.map(subject => compute(world, subject)))
		// 有證不完、要靠抽樣的，才測得到。
		if (name !== 'states') expect(JSON.stringify(before)).toContain('"sampled"')
		for (const seed of SEEDS) {
			const other = reissued(resources, seed)
			const again = new ExpressionWorld(other.resources)
			expect(claimsIn(again)).toHaveLength(subjects.length)
			for (const [index, subject] of subjects.entries()) {
				const moved = other.renew(subject)
				expect(claimJob(again, moved).job, JSON.stringify(subject)).toEqual(claimJob(world, subject).job)
				expect(other.back(await compute(again, moved)), JSON.stringify(subject)).toEqual(before[index] === undefined ? undefined : JSON.parse(JSON.stringify(before[index])))
			}
		}
	}, 240_000)

	it('finds the value that is not given for every set of IDs, not only for most of them', async () => {
		const resources = await written(RARE)
		const later = claimsIn(new ExpressionWorld(resources)).map(({ subject }) => subject)
		const base = await Promise.all(later.map(subject => compute(new ExpressionWorld(resources), subject)))
		expect(JSON.stringify(base)).toContain('formula.value_absent')
		const world = new ExpressionWorld(resources)
		for (let seed = 1; seed <= 300; seed++) {
			const other = reissued(resources, seed)
			const again = new ExpressionWorld(other.resources)
			// 交給檢查的內容完全相同，結果就一定相同。
			for (const subject of later) expect(claimJob(again, other.renew(subject)).job).toEqual(claimJob(world, subject).job)
		}
	}, 60_000)

	it('cuts the same content for a definition from inside another claim, so that one can rely on what the other reports', async () => {
		for (const operations of [booking(true), VALUES, SYMMETRIC]) {
			const world = new ExpressionWorld(await written(operations))
			const definitions = claimsIn(world).flatMap(({ subject }) => subject.kind === 'definition' ? [subject] : [])
			for (const { subject } of claimsIn(world)) {
				const { job, labels } = claimJob(world, subject)
				const inside = new ExpressionWorld(job.resources)
				for (const definition of definitions) {
					const moved = labels.apply(definition)
					if (inside.definition(moved.id) ?? inside.property(moved.id)) expect(claimJob(inside, moved).job.key).toBe(claimJob(world, definition).job.key)
				}
			}
		}
	}, 60_000)

	it.each([['a booking', booking(true)], ['values', VALUES], ['mutual references', SYMMETRIC], ['states', STATES], ['picks', PICKS]] as const)('cuts the same content when only one file is validated, so that the answer to a write matches the full validation: %s', async (_, operations) => {
		const { engine } = await expressionWorkspace(cleanup)
		await write(engine, operations)
		const index = await indexOf(engine)
		const full = new ExpressionWorld(index.resources)
		let asked = 0
		for (const { file } of index.resources) {
			const read = await engine.withReadLock(() => readForValidation(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
			const gate = claimGate('wait')
			await read.validate({ ...gate, look: (world, subject, place) => {
				// 讀進來的其他檔案的主張也會問，但是只有寫到的檔案的診斷會回。
				if (index.resources.find(item => item.id === place.node)?.file !== file) return 'outside'
				asked++
				expect(claimJob(world, subject).job.key, `${file} ${JSON.stringify(subject)}`).toBe(claimJob(full, subject).job.key)
				return 'outside'
			} })
		}
		expect(asked).toBeGreaterThan(0)
	}, 60_000)

	it('decides the same for elements that the content cannot tell apart, and for lists that refer to each other', async () => {
		const resources = await written(SYMMETRIC)
		const world = new ExpressionWorld(resources)
		const conclusions = async (of: ExpressionWorld) => (await Promise.all(claimsIn(of).map(({ subject }) => compute(of, subject)))).map(result => JSON.stringify(result, (key, value: unknown) => key === 'inputs' || key === 'values' ? Object.values(value as object).map(item => JSON.stringify(item).replaceAll(UUID, 'id')).sort() : typeof value === 'string' ? value.replaceAll(UUID, 'id') : value)).sort()
		const before = await conclusions(world)
		expect(before.join()).toContain('"counterexample"')
		for (const seed of SEEDS) expect(await conclusions(new ExpressionWorld(reissued(resources, seed).resources))).toEqual(before)
	}, 60_000)

	it('leaves a text alone that happens to be written like an ID, wherever a value is a text', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '碼', summary: '碼。' } },
			noun('code', { type: 'text' }), noun('codes', { type: 'set', of: { type: 'text' }, maxItems: 2 }), noun('size', { type: 'integer', min: '0', max: '9' }),
			noun('rows', { type: 'list', maxItems: 1, identity: 'code', fields: [{ key: 'code', type: { type: 'text' } }] }), noun('picked', { type: 'list', maxItems: 1, fields: [{ key: 'row', type: { type: 'ref', list: 'rows' } }] }),
		])
		const id = aliases['tmp:size']!
		const text = { literal: { type: 'text', value: id } }
		const starts = (value: unknown) => ({ op: 'matches', args: [value], pattern: `${id.slice(0, 8)}.*` })
		const same = op('eq', { noun: 'code' }, text)
		const properties = (alias: string, items: unknown) => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: aliases['tmp:f']!, statement: alias, expression: { properties: items } } }) as unknown as SemanticOperation
		const { aliases: made } = await write(engine, [properties('prefix', { prefix: { assume: same, holds: starts({ noun: 'code' }) }, again: { assume: same, holds: starts({ noun: 'code' }) } }), properties('others', {
			order: { assume: same, holds: op('lt', { noun: 'code' }, { literal: { type: 'text', value: '02' } }) },
			// 也讀到那個名詞：ID 換掉的時候，文字照樣不能換。
			wrong: { assume: all(same, op('eq', { noun: 'size' }, int('3'))), holds: not(starts({ noun: 'code' })) },
			within: { assume: op('contains', { noun: 'codes' }, text), holds: not(op('contains', { noun: 'codes' }, text)) },
			listed: { assume: { op: 'exists', list: 'picked', as: 'p', holds: op('eq', field('row', 'p'), text) }, holds: op('lt', { op: 'count', list: 'picked' }, int('1')) },
		})])
		const found = (await validate(engine)).filter(item => item.code.startsWith('property.'))
		const world = new ExpressionWorld((await indexOf(engine)).resources)
		const broken = found.filter(item => item.code === 'property.counterexample')
		expect(broken.map(item => world.property(item.sampling!.property!)!.element.key).sort()).toEqual(['listed', 'within', 'wrong'])
		expect(found).toHaveLength(broken.length)
		for (const item of broken) {
			expect(JSON.stringify(item.sampling!.inputs)).toContain(`"${id}"`)
			const subject = replaySubject(item, world, world)!
			// 帶著的輸入寫的是文字的那一格不換。
			expect(JSON.stringify((claimJob(world, subject).job.subject as { inputs: unknown }).inputs)).toContain(`"${id}"`)
			expect(await runClaim<ReplayOutcome>(world, subject)).toBe('broken')
		}
		// 文字不是引用：切出來的內容沒有 ID 剛好相同的那個名詞。
		const prefix: ClaimSubject = { kind: 'definition', id: world.propertiesOf(made['tmp:prefix']!)[0]!.id }
		expect(claimJob(world, prefix).job.resources.filter(item => item.kind === 'noun').map(item => item.data.key)).toEqual(['code'])
		// 那個名詞換一個 ID，不再和文字相同：讀不到它的主張完全不變。
		const apart = new ExpressionWorld(world.resources.map(item => item.id === id ? { ...item, id: `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}` } : item))
		expect(claimJob(apart, prefix).job).toEqual(claimJob(world, prefix).job)
	}, 60_000)

	it('gives the claims of one operation the same content, cut and relabeled once', async () => {
		const names = Array.from({ length: 100 }, (_, index) => `n${index}`)
		const resources = await written([
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '改', summary: '改。' } },
			...names.map(name => noun(name, { type: 'integer', min: '0', max: '9' })),
			{ op: 'create', kind: 'operation', alias: 'tmp:reset', data: { key: 'reset', title: '重設', outcomes: [outcome('done', 'success', names)] } },
			rule('zero', { anchors: [{ operationId: 'reset', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: Object.fromEntries(names.map(name => [name, int('0')])) }] } }),
		])
		const world = new ExpressionWorld(resources)
		const jobs = claimsIn(world).filter(({ subject }) => subject.kind === 'effectResult').map(({ subject }) => claimJob(world, subject))
		expect(jobs).toHaveLength(100)
		// 同一份陣列、同一份 labels：不是每個名詞各換一次。
		expect(new Set(jobs.map(({ job }) => job.resources)).size).toBe(1)
		expect(new Set(jobs.map(({ labels }) => labels)).size).toBe(1)
		expect(new Set(jobs.map(({ job }) => job.key)).size).toBe(100)
	}, 60_000)

	it('uses what another definition reports itself, not what this content would give', async () => {
		for (const operations of [RARE, VALUES]) {
			const resources = await written(operations)
			const world = new ExpressionWorld(resources)
			const definitions = claimsIn(world).flatMap(({ subject }) => subject.kind === 'definition' ? [subject] : [])
			const own = (of: ExpressionWorld, id: string) => JSON.parse(JSON.stringify(ownSampling(of, id) ?? null)) as unknown
			for (const seed of [...SEEDS, 4, 5, 6]) {
				const other = reissued(resources, seed)
				const again = new ExpressionWorld(other.resources)
				for (const definition of definitions) expect(other.back(own(again, other.renew(definition).id)), JSON.stringify(definition)).toEqual(own(world, definition.id))
			}
		}
	}, 120_000)

	it('tells elements apart by where they are used before it looks at their names', async () => {
		const resources = await written([
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '差', summary: '差。' } },
			noun('left', { type: 'integer', min: '0', max: '9' }), noun('right', { type: 'integer', min: '0', max: '9' }),
			rule('gap', { expression: { predicates: { gap: { predicate: op('lt', op('mul', { noun: 'left' }, int('2')), { noun: 'right' }) } } } }),
		])
		const swapped = resources.map((item): WorldResource => item.kind === 'noun' ? { ...item, data: { ...item.data, key: item.data.key === 'left' ? 'right' : 'left' } } : item)
		const [world, renamed] = [new ExpressionWorld(resources), new ExpressionWorld(swapped)]
		const { subject } = claimsIn(world)[0]!
		// 改 `key` 不改變結果（D328）：哪一個在左邊由用的地方決定。
		for (const { id } of resources) expect(claimJob(renamed, subject).labels.apply(id)).toBe(claimJob(world, subject).labels.apply(id))
	})
})

const invariants = (found: readonly ValidationDiagnostic[]) => found.filter(item => item.code.startsWith('anchor.') || item.code.startsWith('effect.'))

describe('claims whose premise is rarely met (D526)', () => {
	it('finds the reservation of a disabled room that a missing check allows, and the counterexample can be replayed', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		await write(engine, booking(false))
		const found = invariants(await validate(engine))
		const wrong = found.filter(item => item.code === 'anchor.effect_breaks_invariant')
		expect(wrong).toHaveLength(1)
		expect(wrong[0]!.message).toContain('offRoomsAreFree')
		const world = new ExpressionWorld((await indexOf(engine)).resources)
		const subject = replaySubject(wrong[0]!, world, world)!
		expect(await runClaim<ReplayOutcome>(world, subject)).toBe('broken')
	}, 60_000)

	it('says nothing more when the check is there, and keeps the size that was proved', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		await write(engine, booking(true))
		expect(invariants(await validate(engine)).map(item => [item.code, item.message])).toEqual([])
		const world = new ExpressionWorld((await indexOf(engine)).resources)
		const results = await Promise.all(claimsIn(world).filter(({ subject }) => subject.kind === 'invariant').map(({ subject }) => compute(world, subject) as Promise<{ verdict: { status: string; bounded?: { size: number } } }>))
		expect(results.map(({ verdict }) => verdict.status)).toEqual(['sampled', 'sampled', 'sampled'])
		// 兩個跨筆的都有限定大小；沿 ref 讀的那一個，證明處理不了。
		expect(results.filter(({ verdict }) => (verdict.bounded?.size ?? 0) > 0)).toHaveLength(2)
	}, 60_000)

	it('reports a property that only a few samples reach as not finished, with how many and why it is not proved', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '少', summary: '少。' } },
			noun('amount', { type: 'integer', min: '0', max: '100000' }), noun('limit', { type: 'integer', min: '0', max: '100000' }),
			// 兩個乘積都要剛好：證明層和抽樣都很難找到。
			rule('few', { expression: { properties: { few: { assume: all(op('eq', op('mul', { noun: 'amount' }, { noun: 'limit' }), int('0')), op('lt', op('mul', { noun: 'amount' }, { noun: 'amount' }), int('4')), op('lt', op('mul', { noun: 'limit' }, { noun: 'limit' }), int('4'))), holds: op('lt', op('mul', { noun: 'amount' }, { noun: 'limit' }), int('5')) } } } }),
			rule('three', { expression: { properties: { three: { assume: all(op('gte', { noun: 'amount' }, int('501')), op('lte', { noun: 'amount' }, int('503')), op('eq', { noun: 'limit' }, int('9'))), holds: op('gt', op('mul', { noun: 'amount' }, { noun: 'limit' }), int('5')) } } } }),
		])
		const found = (await validate(engine)).filter(item => item.code.startsWith('property.'))
		expect(found.map(item => [item.level, item.kind, item.code])).toEqual([['advisory', 'checkIncomplete', 'property.sampling_incomplete']])
		expect(found[0]!.message).toMatch(/only \d different valid inputs? .* at least 10 are needed.*\(\d+ samples: \d+ checked.*there is no proof either because the definition is nonlinear/u)
	}, 60_000)
})
