import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, flag, n, not, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

// 名字：`for` 的值、`fresh` 挑的編號和規格裡寫出來的值（17 §1.1「`fresh` 要和哪些值不同」、§2 的 `for`、§6）。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const ask = async (operations: readonly SemanticOperation[], claim: Json) => (await claimSpace(cleanup, operations, { c: claim })).ask()

const text = (value: string): Json => ({ literal: { type: 'text', value } })
const rows = (type: unknown, initial: readonly Json[] = []) => noun('rows', { type: 'list', fields: [field('id', type)], identity: 'id' }, { initial, ...SYSTEM })
const has = (value: Json): Json => ({ op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, value) })
const add = (type: unknown) => [noun('id', type), operation('add', [outcome('done', { changes: ['rows'], choices: [{ noun: 'id', fresh: true }] })]), effect('tmp:addEffect', 'add', 'done', { rows: { edit: { add: [{ record: { id: n('id') } }] } } })]
const drop = (type: unknown) => [noun('at', type), ...does('drop', { rows: { edit: { remove: { as: 'r', where: cmp('eq', { field: 'id', of: 'r' }, n('at')) } } } }, { params: ['at'] })]
const NUMBER = { type: 'integer' }
const POSITIVE = { type: 'integer', min: '1' }

describe('系統挑的編號', () => {
	it('`for` 的那一個挑得到', async () => {
		const spec = [rows(TEXT), noun('which', TEXT), ...add(TEXT)]
		expect(await ask(spec, { kind: 'invariant', for: ['which'], assert: not(has(n('which'))) })).toMatch(/^fails add\(id=\S+\):done$/u)
		expect(await ask([...spec, ...drop(TEXT)], { kind: 'absence', for: ['which'], after: has(n('which')), never: not(has(n('which'))) })).toMatch(/^fails add\(id=(\S+)\):done drop\(at=\1\):done$/u)
	})

	it('刪掉之後不會再挑到同一個', async () => {
		// 一次只放得下一筆：`which` 挑過、刪掉之後就再也沒有了。
		const spec = [rows(TEXT), noun('which', TEXT), noun('id', TEXT), operation('add', [failure('full'), outcome('done', { changes: ['rows'], choices: [{ noun: 'id', fresh: true }] })]), effect('tmp:addEffect', 'add', 'done', { rows: { edit: { add: [{ record: { id: n('id') } }] } } }), predicated('condition', 'tmp:addWhen', 'add', 'full', cmp('eq', { op: 'count', list: 'rows', as: 'r' }, int(0))), ...drop(TEXT)]
		expect(await ask(spec, { kind: 'recoverability', for: ['which'], when: has(n('which')), assert: not(has(n('which'))) })).toBe('holds')
		expect(await ask(spec, { kind: 'recoverability', for: ['which'], assert: has(n('which')) })).toMatch(/^fails add\(id=(\S+)\):done drop\(at=\1\):done$/u)
	})

	it('一開始的資料裡的不會挑到；寫在別處的整數會，文字不會', async () => {
		expect(await ask([rows(POSITIVE, [{ id: '1' }]), ...add(POSITIVE), ...drop(POSITIVE), flag('again'), operation('mark', [failure('no'), outcome('done', { changes: ['again'] })]), effect('tmp:markEffect', 'mark', 'done', { again: TRUE }), predicated('condition', 'tmp:markWhen', 'mark', 'no', not(has(int(1))))], { kind: 'absence', after: yes(n('again')), never: has(int(1)) })).toMatch(/^holds/u)
		expect(await ask([rows(POSITIVE), ...add(POSITIVE)], { kind: 'invariant', assert: not(has(int(1))) })).toBe('fails add(id=1):done')
		expect(await ask([rows(TEXT), ...add(TEXT)], { kind: 'invariant', assert: not(has(text('A'))) })).toBe('holds')
	})

	it('寫出來的數不合型別時不會挑到，也不會傳進來', async () => {
		expect(await ask([rows(POSITIVE), ...add(POSITIVE)], { kind: 'invariant', assert: not(has(int(0))) })).toBe('holds')
		expect(await ask([rows(NUMBER), ...add(NUMBER)], { kind: 'invariant', assert: not(has(int(0))) })).toBe('fails add(id=0):done')
		const spec = [rows(POSITIVE), ...add(POSITIVE), flag('on'), noun('which', POSITIVE), ...does('go', { on: TRUE }, { params: ['which'], when: cmp('eq', n('which'), int(0)) }), ...does('look', { on: TRUE }, { params: ['which'], when: cmp('eq', n('which'), int(0)) })]
		expect(await ask(spec, { kind: 'invariant', assert: not(yes(n('on'))) })).toMatch(/^holds|^undecided/u)
	})

	it('同一個結果挑的兩個不一樣', async () => {
		const spec = [rows(TEXT), noun('id', TEXT), noun('other', TEXT), flag('same'), operation('add', [outcome('done', { changes: ['same'], choices: [{ noun: 'id', fresh: true }, { noun: 'other' }] })]), effect('tmp:addEffect', 'add', 'done', { same: { op: 'if', condition: cmp('eq', n('id'), n('other')), then: TRUE, else: n('same') } }), number('x', 0), ...does('bump', { x: plus('x', 1) }, { when: cmp('lt', n('x'), int(1)) })]
		expect(await ask(spec, { kind: 'invariant', assert: not(yes(n('same'))) })).toBe('holds')
	})
})

describe('`fresh` 挑得到還存在別處的名字（17 §1.1：只避開識別值、挑過的、這次的參數和寫出來的文字）', () => {
	const pick = (extra: Json = {}, when?: Json) => does('pick', { lid: n('id'), ...extra }, { ...(when ? { when } : {}), extra: { choices: [{ noun: 'id', fresh: true }] } })
	const note = (type: unknown) => [noun('t', type), flag('noted'), ...does('note', { last: n('t'), noted: TRUE }, { params: ['t'], when: not(yes(n('noted'))) })]
	const same = all(yes(n('noted')), yes(n('picked')), cmp('eq', n('last'), n('lid')))
	/** `last`、`lid` 的起始值是寫出來的 A、B（整數是 7、8）。 */
	const spec = (type: unknown, [first, second]: readonly [string, string]) => [noun('id', type), noun('last', type, { initial: first, ...SYSTEM }), noun('lid', type, { initial: second, ...SYSTEM }), flag('picked'), ...note(type), ...pick({ picked: TRUE }, yes(n('noted')))]

	it('傳進來記著的那一個', async () => {
		expect(await ask(spec(TEXT, ['A', 'B']), { kind: 'invariant', assert: not(same) })).toMatch(/^fails note\(t=(\S+)\):done pick\(id=\1\):done$/u)
		expect(await ask(spec(TEXT, ['A', 'B']), { kind: 'reachability', assert: same })).toMatch(/^holds note\(t=(\S+)\):done pick\(id=\1\):done$/u)
		expect(await ask(spec(NUMBER, ['7', '8']), { kind: 'invariant', assert: not(same) })).toMatch(/^fails note\(t=(\S+)\):done pick\(id=\1\):done$/u)
	})

	it('不會挑到的：現在的識別值、挑過的（還存著也一樣）', async () => {
		const mark = { edit: { add: [{ record: { id: n('id') } }] } }
		// `first` 挑的記在 `last`；清單清掉之後 `last` 還存著它，`pick` 不會再挑到。
		const twice = [rows(TEXT), noun('id', TEXT), noun('last', TEXT, { initial: 'A', ...SYSTEM }), noun('lid', TEXT, { initial: 'B', ...SYSTEM }), ...does('first', { last: n('id'), rows: mark }, { extra: { choices: [{ noun: 'id', fresh: true }] } }), ...does('clear', { rows: { edit: { remove: { as: 'r', where: cmp('neq', { field: 'id', of: 'r' }, text('B')) } } } }), ...pick()]
		expect(await ask(twice, { kind: 'invariant', assert: cmp('neq', n('last'), n('lid')) })).toBe('holds')
		// 傳進來的一放進清單就是識別值：還在的時候挑不到，刪掉之後挑得到。
		const put = (extra: readonly SemanticOperation[]) => [rows(TEXT), noun('id', TEXT), noun('last', TEXT, { initial: 'A', ...SYSTEM }), noun('lid', TEXT, { initial: 'B', ...SYSTEM }), noun('t', TEXT), flag('noted'), ...does('put', { last: n('t'), noted: TRUE, rows: { edit: { add: [{ record: { id: n('t') } }] } } }, { params: ['t'], when: all(not(yes(n('noted'))), cmp('neq', n('t'), text('B'))) }), ...extra, ...pick({}, yes(n('noted')))]
		const differ = { kind: 'invariant', assert: cmp('neq', n('last'), n('lid')) }
		expect(await ask(put([]), differ)).toBe('holds')
		expect(await ask(put(does('clear', { rows: { edit: { remove: { as: 'r', where: cmp('neq', { field: 'id', of: 'r' }, text('B')) } } } })), differ)).toMatch(/^fails put\(t=(\S+)\):done clear:done pick\(id=\1\):done$/u)
	})

	it('外面決定、沒有寫起始值的文字', async () => {
		expect(await ask([noun('id', TEXT), noun('last', TEXT, { outside: 'fixed', ...SYSTEM }), noun('lid', TEXT, { initial: 'B', ...SYSTEM }), flag('picked'), ...pick({ picked: TRUE })], { kind: 'invariant', assert: not(all(yes(n('picked')), cmp('eq', n('last'), n('lid')))) })).toMatch(/^fails pick\(id=\S+\):done$/u)
	})

	it('由 `fresh` 挑出來的主體：不會叫寫出來的名字，也不會叫另一個主體的名字', async () => {
		const accounts = [noun('acc', TEXT), lamp('account', { per: { nounId: 'tmp:acc' } }), noun('vip', TEXT, { initial: 'A', ...SYSTEM }), noun('seen', { type: 'boolean' }, { per: { nounId: 'tmp:acc' }, initial: false })]
		const register = operation('register', [outcome('done', { creates: 'tmp:account', choices: [{ noun: 'acc', fresh: true }] })])
		expect(await ask([...accounts, register], { kind: 'reachability', for: ['acc'], assert: any(yes(n('seen')), not(yes(n('seen')))) })).toMatch(/^holds register\(acc=\S+\):done$/u)
		expect(await ask([...accounts, register], { kind: 'reachability', for: ['acc'], assert: cmp('eq', n('acc'), n('vip')) })).toBe('fails')

		// 名字由參數給的：別的帳號註冊過的，`pick` 不會再挑到，所以只能先挑、再用同一個名字註冊。
		const named = [noun('acc', TEXT), lamp('account', { per: { nounId: 'tmp:acc' } }), noun('id', TEXT), noun('last', TEXT, { initial: 'A', ...SYSTEM }), noun('lid', TEXT, { initial: 'B', ...SYSTEM }), operation('register', [failure('taken'), outcome('done', { creates: 'tmp:account', changes: ['last'] })], ['acc']), effect('tmp:registerEffect', 'register', 'done', { last: n('acc') }), predicated('condition', 'tmp:registerWhen', 'register', 'taken', cmp('neq', n('acc'), text('B'))), ...pick({}, cmp('neq', n('last'), text('A')))]
		expect(await ask(named, { kind: 'invariant', assert: cmp('neq', n('last'), n('lid')) })).toMatch(/^fails register\(acc=\S+\):done pick\(id=(\S+)\):done register\(acc=\1\):done$/u)
	})
})
