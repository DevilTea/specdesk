import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
	BUILT_IN_ACCESS_PRESETS,
	HUMAN_ONLY_PERMISSION_KEYS,
	isPermissionKeyName,
	keyRequirements,
	keysOfPreset,
	PERMISSION_KEYS,
	writeKeyForKind,
	type BuiltInPresetId,
	type PermissionKey,
} from '../src/application/access/keys'
import { createLeaseManager, LOCKABLE_KINDS } from '../src/application/access/leases'
import {
	ACCESS_OPERATIONS,
	authorizeLeaseAcquire,
	authorizeOperation,
	effectiveKeys,
	type AccessOperation,
	type ScopeDenied,
} from '../src/application/access/policy'
import { MEMBER_KINDS, type MemberPrincipal, type Principal, type SystemPrincipal } from '../src/application/access/principal'
import { specdeskMcpInstructions } from '../src/mcp/server'
import { createWorkspaceApplicationSession } from '../src/application/services/workspace-session'
import { FileNativePersistence } from '../src/persistence'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { connectMcp, presetKeys, scoped, testMember } from './support/access'
import { createCurrentWorkspace } from './support/workspace-layout'

const VIEW_ID = '11111111-1111-4111-8111-111111111111'
const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** A current-schema Workspace. View 和 Review thread 隨後續階段的程式碼移出版控（D188）。 */
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'specdesk-access-policy-'))
	roots.push(root)
	const persistence = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
	await createCurrentWorkspace(persistence, { i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} })
	const app = createWorkspaceApplicationSession(persistence)
	return { root, persistence, app }
}

const CAPTURE: SystemPrincipal = { type: 'system', id: 'system:capture', credential: 'system' }

/**
 * The roles of the role matrix, which permission keys replaced (Discussion #140). Each is the id of
 * the built-in Access preset that holds its keys; a principal carries keys and a label, never a role.
 */
type AccessRole = BuiltInPresetId
const ACCESS_ROLES: readonly AccessRole[] = ['viewer', 'reviewer', 'editor', 'owner']

/** The role each parity member was derived from. */
const ROLE_OF = new Map<Principal, AccessRole>()

/** Every role, member kind and credential, holding the keys of that role's preset, plus the system credential. */
const PRINCIPALS: readonly Principal[] = [
	...ACCESS_ROLES.flatMap(role => MEMBER_KINDS.flatMap(kind => (['session', 'token'] as const).map((credential) => {
		const principal = testMember({ nickname: `${kind}-${role}-${credential}`, preset: role, kind, credential })
		ROLE_OF.set(principal, role)
		return principal
	}))),
	CAPTURE,
]

/** The role matrix's effective role: Agents were capped at Editor. */
function legacyRole(principal: MemberPrincipal): AccessRole {
	const role = ROLE_OF.get(principal)!
	return principal.kind === 'agent' && role === 'owner' ? 'editor' : role
}

function describePrincipal(principal: Principal): string {
	return principal.type === 'system' ? principal.id : principal.nickname
}

/**
 * The role matrix in force before permission keys (code@6a96641 `src/application/access/policy.ts`),
 * frozen here as the parity baseline: roles are cumulative, Agents are capped at Editor, `H` is
 * human only, `S` cookie session only, and `system` the system credential allowlist.
 */
const ROLE_MATRIX: Readonly<Record<AccessOperation, Readonly<{ min: AccessRole; H?: true; S?: true; system?: true }>>> = {
	readPointResource: { min: 'viewer', system: true },
	listPointResources: { min: 'viewer', system: true },
	searchPointResources: { min: 'viewer', system: true },
	listEvidence: { min: 'viewer', system: true },
	readArtifact: { min: 'viewer', system: true },
	readAssetContent: { min: 'viewer', system: true },
	readPreview: { min: 'viewer', system: true },
	assessHandoffReadiness: { min: 'viewer' },
	listLeases: { min: 'viewer' },
	// Added with the change-event stream (issue #69): `workspace.read`, like the lease list.
	subscribeEvents: { min: 'viewer' },
	readProductKit: { min: 'viewer' },
	readRequirements: { min: 'viewer' },
	// Added with View thumbnails (issue #481, Clause 01a19bb9-8f1f-7482-b6fd-f131a284178e): `workspace.read`, and no system credential.
	readViewThumbnail: { min: 'viewer' },
	listViewThumbnails: { min: 'viewer' },
	requestViewThumbnails: { min: 'viewer' },
	readAccessPresets: { min: 'viewer' },
	// Added with the read-only changes view (Feature 01a1ece7-8d4e-763c-8897-2c35ef129a4d): `workspace.read`, and no system credential.
	listChanges: { min: 'viewer' },
	readChangeDiff: { min: 'viewer' },
	readChangeBlob: { min: 'viewer' },
	readSession: { min: 'viewer', S: true },
	endSession: { min: 'viewer', S: true },
	createReviewThread: { min: 'reviewer' },
	appendReviewMessage: { min: 'reviewer' },
	reanchorReviewThread: { min: 'reviewer' },
	submitReadyForReview: { min: 'reviewer' },
	reopenReviewThread: { min: 'reviewer' },
	setReviewDisplayHint: { min: 'reviewer' },
	promoteReviewToDecision: { min: 'reviewer' },
	// Added with the Decision lifecycle (issue #86): `reviews.promote`, `views.write` and the human-only `decisions.decide`.
	createDecisionFromReview: { min: 'reviewer' },
	deferDecision: { min: 'editor' },
	reopenDecision: { min: 'editor' },
	decideDecision: { min: 'owner', H: true, S: true },
	editReviewMessage: { min: 'reviewer' },
	retractReviewThread: { min: 'reviewer' },
	resolveReviewThread: { min: 'reviewer', H: true, S: true },
	createView: { min: 'editor' },
	updateViewSpec: { min: 'editor' },
	updateViewStructure: { min: 'editor' },
	// Added with the reference-impact acknowledgement (issue #75): the kind's write key, an Agent included.
	deleteView: { min: 'editor' },
	deleteFlow: { min: 'editor' },
	deleteAsset: { min: 'editor' },
	// Added with the View metadata operation (issue #56): `views.write`, like the other View writes.
	updateViewMetadata: { min: 'editor' },
	updateWorkspaceSettings: { min: 'editor' },
	createLocale: { min: 'editor' },
	updateLocale: { min: 'editor' },
	createFlow: { min: 'editor' },
	updateFlow: { min: 'editor' },
	createAsset: { min: 'editor' },
	replaceAsset: { min: 'editor' },
	composeProductKit: { min: 'editor' },
	updateProductKit: { min: 'editor' },
	restartKitBuild: { min: 'editor' },
	readKitBuildLog: { min: 'viewer' },
	readKitSource: { min: 'viewer' },
	updateComponentRegistry: { min: 'editor' },
	captureFormalEvidence: { min: 'editor' },
	captureFlowEvidence: { min: 'editor' },
	captureInteractionEvidence: { min: 'editor' },
	recordChecksRun: { min: 'editor' },
	validateFlow: { min: 'viewer' },
	// Added with the Product Kit Checks (issue #141 Part 14): `evidence.capture`, Workbench sessions only.
	runProductKitChecks: { min: 'editor', S: true },
	exportHandoff: { min: 'editor' },
	acquireLeases: { min: 'editor' },
	releaseLeases: { min: 'editor' },
	forceReleaseLease: { min: 'owner', H: true, S: true },
	administerAccess: { min: 'owner', H: true, S: true },
	updateAccessPresets: { min: 'owner', H: true, S: true },
}

function roleMatrixAllows(principal: Principal, operation: AccessOperation): boolean {
	const rule = ROLE_MATRIX[operation]
	if (principal.type === 'system') return rule.system === true
	const effective = legacyRole(principal)
	return ACCESS_ROLES.indexOf(effective) >= ACCESS_ROLES.indexOf(rule.min) && (!rule.H || principal.kind === 'human') && (!rule.S || principal.credential === 'session')
}

/**
 * One authorization request: the operation, whose role-matrix decision is the baseline, and the key
 * decision.
 */
type ParityCase = Readonly<{ label: string; operation: AccessOperation; decide: (principal: Principal) => ScopeDenied | undefined }>

const PARITY_CASES: readonly ParityCase[] = [
	// An acquire always names at least one resource, so it is decided per requested kind below.
	...(Object.keys(ACCESS_OPERATIONS) as AccessOperation[]).filter(operation => operation !== 'acquireLeases').map(operation => ({ label: operation, operation, decide: (principal: Principal) => authorizeOperation(principal, operation) })),
	...LOCKABLE_KINDS.map(kind => ({ label: `acquireLeases(${kind})`, operation: 'acquireLeases' as const, decide: (principal: Principal) => authorizeLeaseAcquire(principal, [kind]) })),
	{ label: 'acquireLeases(every kind)', operation: 'acquireLeases', decide: principal => authorizeLeaseAcquire(principal, LOCKABLE_KINDS) },
]

/**
 * The decisions the specification changes on purpose. Rule 01a11c09-c125-752e-aa98-b4c063b2b7fb:
 * releasing one's own leases needs no key, where the role matrix asked for Editor.
 */
const INTENDED_CHANGES: readonly string[] = (['viewer', 'reviewer'] as const).flatMap(role => MEMBER_KINDS.flatMap(kind =>
	(['session', 'token'] as const).map(credential => `releaseLeases as ${kind}-${role}-${credential}: refused → allowed`)))

describe('parity: role-derived keys decide as the role matrix did', () => {
	it('enumerates every operation in the policy data', () => {
		expect(Object.keys(ACCESS_OPERATIONS).sort()).toEqual(Object.keys(ROLE_MATRIX).sort())
	})

	it('gives every role, kind and credential the same decision on every operation, except the changes the specification names', () => {
		const changed: string[] = []
		let compared = 0
		for (const { label, operation, decide } of PARITY_CASES) {
			for (const principal of PRINCIPALS) {
				compared += 1
				const before = roleMatrixAllows(principal, operation)
				const denied = decide(principal)
				const id = `${label} as ${describePrincipal(principal)}`
				if (denied) expect(denied.code, id).toBe('auth.scope_denied')
				if ((denied === undefined) !== before) changed.push(`${id}: ${before ? 'allowed' : 'refused'} → ${denied ? 'refused' : 'allowed'}`)
			}
		}
		// The operations and 7 lease acquires, for 16 members and the system credential.
		expect(compared).toBe((Object.keys(ACCESS_OPERATIONS).length - 1 + 7) * 17)
		expect(changed.sort()).toEqual([...INTENDED_CHANGES].sort())
	})


})

/**
 * Clause 01a11c09-a930-7e31-bb0a-9e2bee79490c, transcribed independently of the key data: the
 * built-in Access presets in order, each with the keys it adds to the one before it.
 */
const PRESET_STEPS: readonly Readonly<{ id: AccessRole; name: string; adds: readonly string[] }>[] = [
	{ id: 'viewer', name: 'Viewer', adds: ['workspace.read', 'product-kit.source.read'] },
	{ id: 'reviewer', name: 'Reviewer', adds: ['reviews.write', 'reviews.submit', 'reviews.promote', 'reviews.resolve'] },
	{ id: 'editor', name: 'Editor', adds: ['views.write', 'flows.write', 'locales.write', 'assets.write', 'settings.write', 'product-kit.write', 'product-kit.compose', 'evidence.capture', 'handoff.export'] },
	{ id: 'owner', name: 'Owner', adds: ['decisions.decide', 'locks.force-release', 'presets.manage', 'members.manage'] },
]

describe('the permission key catalog (Clauses 01a11c09-a26e, 01a11c09-a200, 01a11c09-a2db, 01a11c09-a930, 01a11c09-a42a)', () => {
	it('records the catalog in order, with its humanOnly keys', () => {
		expect(PERMISSION_KEYS).toEqual([
			'workspace.read',
			'product-kit.source.read',
			'reviews.write',
			'reviews.submit',
			'reviews.promote',
			'reviews.resolve',
			'decisions.decide',
			'views.write',
			'flows.write',
			'locales.write',
			'assets.write',
			'settings.write',
			'product-kit.write',
			'product-kit.compose',
			'evidence.capture',
			'handoff.export',
			'locks.force-release',
			'presets.manage',
			'members.manage',
		])
		expect(HUMAN_ONLY_PERMISSION_KEYS).toEqual(['reviews.resolve', 'decisions.decide', 'locks.force-release', 'presets.manage', 'members.manage'])
	})

	it('accepts only `<domain>.<capability>` key names, every segment starting with a lowercase letter', () => {
		for (const key of PERMISSION_KEYS) expect(isPermissionKeyName(key), key).toBe(true)
		for (const name of ['oauth2.read', 'product-kit.source.read', 'a.b', 'kit-v2.read-all'])
			expect(isPermissionKeyName(name), name).toBe(true)
		for (const name of ['views', 'Views.write', 'views.2', '2fa.read', 'views..write', '.views.write', 'views.write.', 'a-.b', 'a--b.c', '-a.b', 'a.-b', 'views_write.x', 'views.write ', 7, null])
			expect(isPermissionKeyName(name), String(name)).toBe(false)
	})

	it('records each key\'s requirements', () => {
		const requirements = Object.fromEntries(PERMISSION_KEYS.map(key => [key, keyRequirements(key)]))
		expect(requirements).toEqual({
			'workspace.read': [],
			'product-kit.source.read': ['workspace.read'],
			'reviews.write': ['workspace.read'],
			'reviews.submit': ['reviews.write'],
			'reviews.promote': ['reviews.write'],
			'reviews.resolve': ['reviews.write'],
			'decisions.decide': ['workspace.read'],
			'views.write': ['workspace.read'],
			'flows.write': ['workspace.read'],
			'locales.write': ['workspace.read'],
			'assets.write': ['workspace.read'],
			'settings.write': ['workspace.read'],
			'product-kit.write': ['product-kit.source.read'],
			'product-kit.compose': ['product-kit.write'],
			'evidence.capture': ['workspace.read'],
			'handoff.export': ['workspace.read'],
			'locks.force-release': ['workspace.read'],
			'presets.manage': ['workspace.read'],
			'members.manage': ['workspace.read'],
		})
	})

	it('records the built-in presets, each holding every requirement of its keys, and applies none of their humanOnly keys to an Agent', () => {
		let accumulated: string[] = []
		expect(BUILT_IN_ACCESS_PRESETS.map(preset => [preset.id, preset.name])).toEqual(PRESET_STEPS.map(step => [step.id, step.name]))
		for (const [index, step] of PRESET_STEPS.entries()) {
			accumulated = [...accumulated, ...step.adds]
			const preset = BUILT_IN_ACCESS_PRESETS[index]!
			expect(preset.keys).toEqual(PERMISSION_KEYS.filter(key => accumulated.includes(key)))
			for (const key of preset.keys) for (const required of keyRequirements(key)) expect(preset.keys, `${preset.id}: ${key}`).toContain(required)
			expect(keysOfPreset('human', preset.keys)).toEqual(preset.keys)
			// Agents never hold a humanOnly key.
			expect(keysOfPreset('agent', preset.keys)).toEqual(preset.keys.filter(key => !HUMAN_ONLY_PERMISSION_KEYS.includes(key)))
		}
		expect(PRESET_STEPS.flatMap(step => step.adds).sort()).toEqual([...PERMISSION_KEYS].sort())
		// The Agent cap: the Owner preset applied to an Agent gives exactly the Editor keys.
		expect(presetKeys('owner', 'agent')).toEqual(presetKeys('editor', 'agent'))
	})

	it('maps each resource kind to its write key', () => {
		expect(['view', 'flow', 'locale', 'asset', 'workspace', 'product-kit', 'access-presets'].map(writeKeyForKind))
			.toEqual(['views.write', 'flows.write', 'locales.write', 'assets.write', 'settings.write', 'product-kit.write', 'presets.manage'])
		for (const kind of ['review', 'toString', '__proto__', '']) expect(writeKeyForKind(kind), kind).toBeUndefined()
	})
})

describe('authorization by permission keys', () => {
	const ALL = PERMISSION_KEYS
	const member = (keys: readonly PermissionKey[], overrides: Partial<Omit<MemberPrincipal, 'type' | 'keys'>> = {}) =>
		testMember({ nickname: 'pat', kind: 'human', credential: 'session', ...overrides, keys })

	it('allows each operation with exactly its keys and refuses it without any one of them, naming that key (Rule 01a11485-eaac)', () => {
		for (const [operation, rule] of Object.entries(ACCESS_OPERATIONS) as [AccessOperation, typeof ACCESS_OPERATIONS[AccessOperation]][]) {
			// A per-resource operation is authorized with the keys of its resources (see the fail-closed test).
			if ('perResourceKeys' in rule) continue
			expect(authorizeOperation(member(rule.requiredKeys), operation), operation).toBeUndefined()
			for (const key of rule.requiredKeys) {
				const denied = authorizeOperation(member(ALL.filter(held => held !== key)), operation)
				expect(denied, `${operation} without ${key}`).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [key] })
				expect(denied!.message).toContain(`\`${key}\``)
			}
		}
	})

	it('fails closed on an unknown operation, a per-resource operation named alone, and a kind with no write key', () => {
		const owner = member(ALL)
		expect(authorizeOperation(owner, 'dropDatabase' as AccessOperation)).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [] })
		expect(authorizeOperation(owner, 'toString' as AccessOperation)).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [] })
		expect(authorizeOperation(owner, 'acquireLeases')).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [] })
		expect(authorizeLeaseAcquire(owner, [])).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [] })
		expect(authorizeLeaseAcquire(owner, ['view', 'review'])).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [] })
		expect(authorizeLeaseAcquire(owner, ['view'])).toBeUndefined()
		for (const kind of ['review', '', '__proto__']) expect(writeKeyForKind(kind), kind).toBeUndefined()
	})

	it('checks only the operation\'s own keys: no key implies another', () => {
		// Every key but `views.write` grants no View write; `views.write` alone grants it, without even `workspace.read`.
		expect(authorizeOperation(member(ALL.filter(key => key !== 'views.write')), 'updateViewSpec')).toMatchObject({ requiredKeys: ['views.write'] })
		expect(authorizeOperation(member(['views.write']), 'updateViewSpec')).toBeUndefined()
		expect(authorizeOperation(member(['views.write']), 'readPointResource')).toMatchObject({ requiredKeys: ['workspace.read'] })
		expect(authorizeOperation(member(['workspace.read', 'members.manage']), 'createView')).toMatchObject({ requiredKeys: ['views.write'] })
	})

	it('names every missing key in catalog order', () => {
		expect(authorizeLeaseAcquire(member(['workspace.read']), ['view', 'flow'])).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['views.write', 'flows.write'] })
		expect(authorizeLeaseAcquire(member(['locales.write']), ['view', 'locale', 'flow', 'view'])).toMatchObject({ requiredKeys: ['views.write', 'flows.write'] })
	})

	it('honors a humanOnly key only on a human member\'s cookie session (Rule 01a11c09-bec8)', () => {
		for (const key of HUMAN_ONLY_PERMISSION_KEYS) {
			const operations = (Object.keys(ACCESS_OPERATIONS) as AccessOperation[]).filter(operation => (ACCESS_OPERATIONS[operation].requiredKeys as readonly string[]).includes(key))
			for (const operation of operations) {
				expect(authorizeOperation(member(ALL), operation), `${operation} on a session`).toBeUndefined()
				const token = authorizeOperation(member(ALL, { credential: 'token' }), operation)
				expect(token, `${operation} with a Token`).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [key] })
				expect(token!.message).toContain('signed-in Workbench session')
				// A hand-written Agent record holding the key still never uses it.
				const agent = authorizeOperation(member(ALL, { kind: 'agent' }), operation)
				expect(agent, `${operation} by an Agent`).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [key] })
				expect(agent!.message).toContain('an Agent never holds')
			}
		}
		expect(effectiveKeys(member(ALL))).toEqual(ALL)
		expect(effectiveKeys(member(ALL, { credential: 'token' }))).toEqual(ALL.filter(key => !HUMAN_ONLY_PERMISSION_KEYS.includes(key)))
		expect(effectiveKeys(member(ALL, { kind: 'agent', credential: 'session' }))).toEqual(ALL.filter(key => !HUMAN_ONLY_PERMISSION_KEYS.includes(key)))
	})

	it('serves the session routes to any cookie session with no key, and refuses them to bearer Tokens', () => {
		for (const operation of ['readSession', 'endSession'] as const) {
			expect(authorizeOperation(member([]), operation)).toBeUndefined()
			expect(authorizeOperation(member(ALL, { credential: 'token' }), operation)).toMatchObject({ code: 'auth.scope_denied', requiredKeys: [] })
		}
	})

	it('gives the system credential no key and only its allowlist (Clauses 01a114ec-ea96 and 01a11c09-a3bb)', () => {
		expect(effectiveKeys(CAPTURE)).toEqual([])
		const allowed = (Object.keys(ACCESS_OPERATIONS) as AccessOperation[]).filter(operation => authorizeOperation(CAPTURE, operation) === undefined)
		expect(allowed.sort()).toEqual(['listEvidence', 'listPointResources', 'readArtifact', 'readAssetContent', 'readPointResource', 'readPreview', 'searchPointResources'])
		for (const operation of ['listChanges', 'readChangeDiff', 'readChangeBlob'] as const)
			expect(authorizeOperation(CAPTURE, operation), operation).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ACCESS_OPERATIONS[operation].requiredKeys })
		expect(authorizeLeaseAcquire(CAPTURE, ['view'])).toMatchObject({ code: 'auth.scope_denied' })
	})

})

describe('authorization in the shared application layer', () => {
	it('refuses a lease or a write without its key, and reads with workspace.read', async () => {
		const ctx = await fixture()
		const viewer = scoped(ctx.app, testMember({ nickname: 'vera', preset: 'viewer' }))
		expect(await viewer.updateAccessPresets({ expectedRevision: null, presets: [] })).toMatchObject({ status: 'blocked', code: 'auth.scope_denied', requiredKeys: ['presets.manage'] })
		expect(viewer.acquireLeases({ resources: [{ kind: 'view', key: VIEW_ID }] })).toMatchObject({ status: 'blocked', code: 'auth.scope_denied', requiredKeys: ['views.write'] })
		expect(scoped(ctx.app, testMember({ preset: 'editor' })).forceReleaseLease({ kind: 'view', key: VIEW_ID })).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['locks.force-release'] })
		// Reads need only `workspace.read`, which every role holds.
		expect((await viewer.readPointResource('workspace', 'workspace'))?.kind).toBe('workspace')
	})

	it('tells the agent its identity, label and effective keys in the per-request instructions (Clause 01a11485-f6ea)', async () => {
		const ctx = await fixture()
		const mcp = await connectMcp(ctx.app, testMember({ nickname: 'claude-wt-a', kind: 'agent', preset: 'editor', credential: 'token' }))
		try {
			const instructions = mcp.client.getInstructions() ?? ''
			const editorKeys = presetKeys('editor', 'agent')
			expect(instructions.startsWith(`Authenticated as claude-wt-a (agent, Editor). Your effective permission keys: ${editorKeys.join(', ')}.`)).toBe(true)
			expect(editorKeys).not.toContain('reviews.resolve')
			expect(instructions).not.toMatch(/\brole\b/u)
			expect(instructions).toContain('requiredKeys')
			expect(instructions).toContain('acquire_lock')
			expect(instructions).toContain('release_lock')
		}
		finally { await mcp.close() }
	})

	it('names Custom for a key set no preset matches, and lists only the keys a bearer Token makes effective', () => {
		const translator = testMember({ nickname: 'tina', kind: 'agent', credential: 'token', keys: ['workspace.read', 'reviews.write', 'locales.write'] })
		expect(specdeskMcpInstructions(translator).startsWith('Authenticated as tina (agent, Custom). Your effective permission keys: workspace.read, reviews.write, locales.write.')).toBe(true)
		// A human Owner's Token: labeled Owner from the stored keys, but humanOnly keys take effect only on a cookie session.
		const owner = testMember({ nickname: 'mei', kind: 'human', preset: 'owner', credential: 'token' })
		const listed = /Your effective permission keys: (.+?)\. Tools/u.exec(specdeskMcpInstructions(owner))![1]!.split(', ')
		expect(specdeskMcpInstructions(owner).startsWith('Authenticated as mei (human, Owner).')).toBe(true)
		expect(listed).toEqual(PERMISSION_KEYS.filter(key => !HUMAN_ONLY_PERMISSION_KEYS.includes(key)))
		const none = testMember({ nickname: 'nobody', kind: 'human', credential: 'token', keys: [] })
		expect(specdeskMcpInstructions(none).startsWith('Authenticated as nobody (human, Custom). Your effective permission keys: none.')).toBe(true)
	})
})

describe('system principals', () => {
	it('may read but never write, and are never members or actors', async () => {
		const ctx = await fixture()
		const { createScopedWorkspaceSession } = await import('../src/application/access/scoped-session')
		const session = createScopedWorkspaceSession(ctx.app, CAPTURE, { transport: 'http', leases: createLeaseManager() })
		expect((await session.readPointResource('workspace', 'workspace'))?.kind).toBe('workspace')
		expect(await session.updateAccessPresets({ expectedRevision: null, presets: [] })).toMatchObject({ status: 'blocked', code: 'auth.scope_denied' })
		expect(session.acquireLeases({ resources: [{ kind: 'view', key: VIEW_ID }] })).toMatchObject({ code: 'auth.scope_denied' })
		expect(await session.releaseLeases({})).toMatchObject({ code: 'auth.scope_denied' })
		expect(session.listLeases).toThrow()
	})
})
