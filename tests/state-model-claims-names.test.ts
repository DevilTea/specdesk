import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimSpace, does, flag, n, not, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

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
