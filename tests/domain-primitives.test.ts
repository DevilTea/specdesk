import { describe, expect, it } from 'vitest'

import { canonicalJsonBytes, canonicalJsonStringify } from '../src/domain/canonical-json'
import { validateUniqueFullUuidClaims } from '../src/domain/identity-index'
import { resourceIdentityKey } from '../src/domain/resource-identity'

/**
 * 共用的領域基礎：canonical JSON、資源識別鍵和跨資源的 UUID 唯一性。原本的測試隨使用它們的領域一起移出版控
 * （D188），這裡依它們各自宣告的契約直接驗證。
 */

const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'

describe('canonical JSON', () => {
	it('orders object members by key at every depth and keeps array order', () => {
		const a = { b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } }
		const b = { a: { c: 'x', d: [3, { y: null, z: true }] }, b: 1 }
		expect(canonicalJsonStringify(a)).toBe('{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}')
		expect(canonicalJsonStringify(b)).toBe(canonicalJsonStringify(a))
		expect(canonicalJsonStringify([2, 1])).not.toBe(canonicalJsonStringify([1, 2]))
	})

	it('writes no whitespace, leaves out undefined members and serializes scalars as JSON does', () => {
		expect(canonicalJsonStringify({ a: undefined, b: 'é "q"', c: 1.5, d: false })).toBe('{"b":"é \\"q\\"","c":1.5,"d":false}')
		expect(canonicalJsonStringify(null)).toBe('null')
		expect(canonicalJsonStringify('x')).toBe('"x"')
	})

	it('encodes the canonical text as UTF-8 bytes with exactly one trailing newline', () => {
		const bytes = canonicalJsonBytes({ b: 'é', a: 1 })
		expect(new TextDecoder().decode(bytes)).toBe('{"a":1,"b":"é"}\n')
		expect([...bytes]).toEqual([...Buffer.from('{"a":1,"b":"é"}\n', 'utf8')])
		expect(canonicalJsonBytes({ a: 1, b: 'é' })).toEqual(bytes)
	})
})

describe('resource identity keys', () => {
	it('tells resources apart by kind and key, and gives the same resource the same key', () => {
		expect(resourceIdentityKey({ kind: 'workspace', key: 'workspace' })).toBe(resourceIdentityKey({ kind: 'workspace', key: 'workspace' }))
		expect(resourceIdentityKey({ kind: 'view', key: UUID_A })).not.toBe(resourceIdentityKey({ kind: 'flow', key: UUID_A }))
		expect(resourceIdentityKey({ kind: 'view', key: UUID_A })).not.toBe(resourceIdentityKey({ kind: 'view', key: UUID_B }))
	})

	it('cannot be confused by a kind or key that contains the other\'s characters', () => {
		const keys = new Set([
			resourceIdentityKey({ kind: 'ab', key: 'c' }),
			resourceIdentityKey({ kind: 'a', key: 'bc' }),
			resourceIdentityKey({ kind: 'a/b', key: 'c' }),
			resourceIdentityKey({ kind: 'a', key: 'b/c' }),
		])
		expect(keys.size).toBe(4)
	})
})

describe('cross-resource UUID ownership', () => {
	it('accepts distinct UUIDs across resources', () => {
		expect(validateUniqueFullUuidClaims([
			{ id: UUID_A, resource: 'view', path: '/views/0' },
			{ id: UUID_B, resource: 'flow', path: '/flows/0' },
		]).ok).toBe(true)
	})

	it('refuses a UUID claimed twice, naming the first owner', () => {
		const result = validateUniqueFullUuidClaims([
			{ id: UUID_A, resource: 'view', path: '/views/0' },
			{ id: UUID_A, resource: 'flow', path: '/flows/0' },
		])
		expect(result.ok).toBe(false)
		expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'identity.duplicate_uuid', path: '/flows/0/id', message: expect.stringContaining('view at /views/0') })])
	})

	it('refuses a claim that is not a full UUID or names no resource kind', () => {
		const result = validateUniqueFullUuidClaims([
			{ id: 'short-id', resource: 'view', path: '/views/0' },
			{ id: UUID_B, resource: '', path: '/flows/0' },
		])
		expect(result.ok).toBe(false)
		const codes = result.diagnostics.map(item => `${item.code} ${item.path}`)
		expect(codes).toContain('identity.missing_resource_kind /flows/0/resource')
		expect(codes.some(code => code.endsWith('/views/0/id'))).toBe(true)
	})
})
