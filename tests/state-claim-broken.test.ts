import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { isRecord, type JsonObject, type JsonValue } from '../src/domain/validation'
import { buildDerivedIndex, type DerivedIndex } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { claimDiagnostics, validateWith } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimWorld } from '../src/platform/semantic/claim-job'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { claimJob } from '../src/platform/semantic/claim-slice'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { answerStateClaim, askedClaim, type StateClaimQuestion, type StateClaimSubject } from '../src/platform/semantic/state-claim'
import { constructsUsed } from '../src/platform/semantic/state-model/constructs'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { useSlicedClaims } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { BOOL, does, n, NATURAL, number, NUMBER, plus, SYSTEM } from './support/state-claim'
import { claimsWorkspace, CLAIMS_WORKSPACE_INDEX, cmp, failure, FEATURE, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, stateIndex } from './support/state-model'

// 改壞規格的任何一處（17 §5.4，D591）：狀態主張的答案要和改之前相同，或是沒有查完；只有規格改了還是合法的，答案才可以真的不同。
// 改了還是合法的不看：那是另一份規格，切片的答案和整份相同由 state-claim-slice.test.ts 看。改的方法：文字多一個字、ID 換成不存在的、布林反過來、整個拿掉、換成 3、欄位名稱寫錯。有寫 A、B 級的錯、答案又變成另一個確定的結論，就是說錯了。

vi.setConfig({ testTimeout: 180_000 })

/** 設成 1 時每一處都改（大約多 3 倍的時間）。 */
const STEP = Number(process.env.SPECDESK_TEST_STEP ?? 6)

const cleanup: string[] = []
afterEach(async () => {
	useSlicedClaims()
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const MISSING = '01900000-0000-7000-8000-00000000dead'
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
type Path = readonly (string | number)[]
/** 欄位名稱寫錯。 */
const RENAMED = Symbol('renamed')
type Edit = JsonValue | typeof RENAMED | undefined
function* changes(value: JsonValue, path: Path = []): Generator<readonly [Path, Edit]> {
	if (path.length > 0) {
		if (typeof value === 'string') yield [path, `${value}z`]
		if (typeof value === 'string' && ID.test(value)) yield [path, MISSING]
		if (typeof path.at(-1) === 'string') yield [path, RENAMED]
		if (typeof value === 'boolean') yield [path, !value]
		yield [path, undefined]
		if (typeof value === 'object') yield [path, 3]
	}
	if (Array.isArray(value)) for (const [index, item] of value.entries()) yield* changes(item, [...path, index])
	else if (isRecord(value)) for (const [key, item] of Object.entries(value)) yield* changes(item as JsonValue, [...path, key])
}
function changed(data: JsonObject, path: Path, to: Edit): JsonObject {
	const copy = structuredClone(data) as Record<string | number, unknown>
	const holder = path.slice(0, -1).reduce<Record<string | number, unknown>>((at, step) => at[step] as Record<string | number, unknown>, copy)
	if (to === RENAMED) {
		holder[`${path.at(-1)!}z`] = holder[path.at(-1)!]
		delete holder[path.at(-1)!]
	}
	else if (to !== undefined) holder[path.at(-1)!] = to
	else if (Array.isArray(holder)) holder.splice(path.at(-1) as number, 1)
	else delete holder[path.at(-1)!]
	return copy as JsonObject
}

/** `turnOn` 要照決策表才做得到的 Lifecycle。 */
const DOOR = { op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: { ...keyViewOf({ subject: { title: 'door', summary: 'door 的狀態' }, model: { kind: 'fsm', id: 'door', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } }, events: { turnOn: { condition: true } } } as never), ...SYSTEM } } as unknown as SemanticOperation
const SPEC = [
	FEATURE, number('a', 0), number('b', 0), number('c', 0), noun('lim', NATURAL, { initial: '2' }), noun('qty', NATURAL), noun('mode', { type: 'enum', values: [{ value: 'lo' }, { value: 'hi' }] }, { initial: 'lo', ...SYSTEM }),
	rule('tmp:dbl', { expression: { formulas: { dbl: { type: NUMBER, expression: plus('a', 'a') } } } }), noun('twice', NUMBER, { definedBy: { formula: 'dbl' } }),
	rule('tmp:small', { expression: { predicates: { small: { predicate: cmp('lt', n('a'), n('lim')) } } } }),
	...does('add', { a: plus('a', 1) }, { when: { predicate: 'small' } }),
	...does('bump', { b: plus('b', 'qty') }, { params: ['qty'], when: cmp('lte', plus('b', 'qty'), int(2)) }),
	// 沒有條件的：改壞之後少了它，「不成立」會變成「成立」。
	...does('grow', { c: plus('c', 1) }),
	...does('hi', { mode: lit('enum', 'hi') }, { extra: { choices: [{ noun: 'pk' }] } }), noun('pk', { type: 'integer', min: '0', max: '2' }), predicated('choice', 'tmp:only', 'hi', 'done', cmp('lt', n('pk'), int(2))),
	lamp('job', SYSTEM), operation('start', [failure('early'), outcome('done', { changes: [], events: [{ lifecycleId: 'tmp:job', event: 'turnOn', whenUnavailable: 'early' }] })]), predicated('condition', 'tmp:ready', 'start', 'early', cmp('gte', n('a'), int(1))),
	DOOR,
	rule('tmp:gate', { anchors: [{ lifecycleId: 'tmp:door', kind: 'condition', event: 'turnOn' }], decisionTable: { key: 'gate', inputs: ['small'], hitPolicy: 'unique', outputs: [{ key: 'pass', type: BOOL }], rules: [{ key: 'yes', when: { small: true }, then: { pass: false } }, { key: 'no', when: { small: false }, then: { pass: true } }], guards: [{ event: 'turnOn', output: 'pass', values: [true] }] } }),
]
const on = (lifecycle: string): Json => ({ state: { lifecycleId: lifecycle }, in: ['on'] })
const CLAIMS: Json = {
	cap: { kind: 'invariant', assert: cmp('lte', n('a'), int(2)) },
	over: { kind: 'invariant', assert: cmp('lte', n('twice'), int(3)) },
	two: { kind: 'invariant', assert: cmp('lte', n('b'), int(2)) },
	free: { kind: 'invariant', assert: cmp('lte', n('c'), int(3)) },
	mode: { kind: 'reachability', assert: cmp('eq', n('mode'), lit('enum', 'hi')) },
	started: { kind: 'reachability', assert: on('tmp:job') },
	early: { kind: 'absence', after: on('tmp:job'), never: cmp('lt', n('a'), int(1)) },
	open: { kind: 'absence', after: on('tmp:door'), never: cmp('lt', n('a'), int(2)) },
}

describe('改壞規格的任何一處', () => {
	it('不會說成另一個確定的結論', async () => {
		setClaimExecutor(async () => { throw new Error('這裡不算') })
		const space = await claimsWorkspace(cleanup, [...SPEC, rule('tmp:claims', { expression: { claims: CLAIMS } })])
		const snapshot = engineSnapshot(space.engine)
		const base = await stateIndex(space)
		const claims = base.resources.find(item => item.id === space.ids['tmp:claims'])!.data.expression as { claims: Record<string, { key: string }> }
		const answers = async (index: DerivedIndex) => {
			const gate = claimGate('now')
			await claimDiagnostics(index, gate)
			const world = indexWorld(index)
			return new Map(gate.open.flatMap(({ subject }) => {
				if (subject.kind !== 'stateClaim') return []
				const question = claimJob(world, subject).job.subject as StateClaimQuestion
				const own = claimWorld(claimJob(world, subject).job)
				const claim = askedClaim(question)
				const compared = () => new Set(constructsUsed(own, relevantTo(own, claim), claim, question.rule).keys())
				// 有錯到列不出寫法的：和產品一樣由 `answerStateClaim` 處理。
				let all: ReadonlySet<string> | undefined
				try { all = compared() }
				catch { all = undefined }
				return [[claims.claims[(subject as StateClaimSubject).claim]!.key, answerStateClaim(own, question, { maxTime: 3000, maxStates: 3000, ...(all ? { compared: all } : {}) }).status] as const]
			}))
		}
		const errors = async (index: DerivedIndex) => (await validateWith(index, claimGate('now'))).filter(item => item.level === 'error')
		const before = await answers(base)
		expect(await errors(base)).toEqual([])
		expect(Object.fromEntries(before)).toEqual({ cap: 'holds', over: 'fails', two: 'holds', free: 'fails', mode: 'holds', started: 'holds', early: 'holds', open: 'holds' })

		const names = new Map(Object.entries(space.ids).map(([alias, id]) => [id, alias.slice(4)]))
		// 說明和哪些主張有關的地方每一處都改；其他的平常隔幾處改一處。
		const always = /^(?:anchors|outcomes)\b/u
		let at = 0
		const wrong: string[] = []
		const seen = { broken: 0, unaffected: 0, undecided: 0 }
		for (const resource of base.resources) {
			if (resource.id === space.ids['tmp:claims']) continue
			for (const [path, to] of changes(resource.data)) {
				if (!always.test(path.join('/')) && at++ % STEP !== 0) continue
				const edited = Buffer.from(JSON.stringify({ id: resource.id, ...JSON.parse(Buffer.from((await snapshot.read([resource.file])).get(resource.file)!).toString()) as Json, ...Object.fromEntries(Object.keys(resource.data).map(key => [key, undefined])), ...changed(resource.data, path, to) }))
				const read = async (paths: readonly string[]) => new Map([...await snapshot.read(paths)].map(([file, bytes]) => [file, file === resource.file ? edited : bytes]))
				const index = await space.engine.withReadLock(() => buildDerivedIndex({ ...snapshot, read }, CLAIMS_WORKSPACE_INDEX))
				const found = await errors(index)
				if (found.length === 0) continue
				seen.broken++
				for (const [key, status] of await answers(index)) {
					seen[status === 'undecided' ? 'undecided' : 'unaffected']++
					if (status !== 'undecided' && status !== before.get(key)) wrong.push(`${resource.kind} ${names.get(resource.id)} /${path.join('/')} => ${to === undefined ? '拿掉' : to === RENAMED ? '名稱寫錯' : JSON.stringify(to)}：${key} ${before.get(key)} → ${status}（${[...new Set(found.map(item => `${item.code} ${item.path}`))].join('、')}）`)
				}
			}
		}
		expect(wrong).toEqual([])
		if (process.env.SPECDESK_TEST_STEP) console.log(seen)
		expect(seen.broken).toBeGreaterThan(200)
		// 無關的錯不影響別的主張。
		expect(seen.unaffected).toBeGreaterThan(seen.broken)
	})
})
