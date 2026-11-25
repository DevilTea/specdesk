import { randomUUID } from 'node:crypto'

import { inCatalogOrder, isCatalogKey, isHumanOnlyKey, isPermissionKeyName, missingRequirements, type PermissionKey } from '../../application/access/keys'
import { isMemberKind, type MemberKind } from '../../application/access/principal'
import { isFullUuid } from '../../domain/validation'
import { CREDENTIAL_ID_PATTERN, HINT_PATTERN } from './credentials'

/**
 * Host-local roster format (`$SPECDESK_HOME/workspaces/<wsid>/access.json`, `version: 2`, Clause
 * 01a11485-f895-7a0c-94d1-ed2b9cb092a9). It is not a Workspace schema: it never lives in the
 * Workspace and holds only hashes of secrets. It is the only roster version this specdesk reads: a
 * roster at any other version is refused and never rewritten (Clause
 * 01a14917-7898-72fa-a8ad-ed737e4a9eae).
 *
 * P0-07：名冊是過渡期的最少剩餘部分（`service.ts` 的說明），不再發或驗證任何憑證。舊名冊裡的 `tokens`、`invites`、
 * `sessions` 照樣讀得進來（格式不變），但不再有任何作用。名冊的 Agent 成員也沒有任何憑證，不能再驗證成任何身分；
 * Agent 改用擁有者在專案建立的 Agent token（22 §1.2）。
 */
export const ACCESS_FILE_VERSION = 2

/**
 * Clause 01a11485-f8b6-7b96-aa48-e6ff70b3facd: `{ id, nickname, kind, keys, createdAt }`. `keys`
 * are unique permission key names; a key unknown to this specdesk version is kept and grants nothing
 * (Rule 01a11c09-b7ec-786f-9723-eda32404d421).
 */
export type StoredMember = Readonly<{
	id: string
	nickname: string
	kind: MemberKind
	keys: readonly string[]
	createdAt: string
	/**
	 * 連結的平台帳號 ID（P0-05 的過渡做法，P0-06 改成專案成員之前）：用這個帳號的 cookie session 登入的人，
	 * 以這個成員的身分和 key 操作。只有人類成員有；一個帳號在同一份名冊最多連結一個成員。沒有這個欄位的
	 * 人類成員沒辦法在 Workbench 登入（舊的邀請連結和名冊 session 已經不能用）。
	 */
	accountId?: string
}>
export type StoredToken = Readonly<{
	id: string
	memberId: string
	label: string
	hash: string
	createdAt: string
	expiresAt: string | null
	lastUsedAt: string | null
	revokedAt: string | null
}>
export type StoredInvite = Readonly<{ id: string; memberId: string; hash: string; createdAt: string; expiresAt: string; usedAt: string | null }>
export type StoredSession = Readonly<{
	id: string
	memberId: string
	hash: string
	/** The origin the session was created on (Rule 01a11485-ed4a-766b-a51c-af2b9ffb1fcb). */
	origin: string
	userAgent: string
	createdAt: string
	lastSeenAt: string
	expiresAt: string
}>

export type AccessFile = Readonly<{
	version: typeof ACCESS_FILE_VERSION
	workspaceRoot: string
	hint: string
	members: readonly StoredMember[]
	tokens: readonly StoredToken[]
	invites: readonly StoredInvite[]
	sessions: readonly StoredSession[]
}>

export const NICKNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/u

export type AccessErrorCode =
	| 'access.invalid_nickname'
	| 'access.nickname_taken'
	| 'access.invalid_keys'
	| 'access.invalid_kind'
	| 'access.key_requires'
	| 'access.key_human_only'
	| 'access.unknown_key'
	| 'access.kind_immutable'
	| 'access.member_not_found'
	| 'access.token_not_found'
	| 'access.session_not_found'
	| 'access.invite_human_only'
	| 'access.invalid_expiry'
	| 'access.invalid_label'
	| 'access.store_invalid'
	| 'access.store_unsafe'
	| 'access.store_root_mismatch'
	| 'access.home_inside_workspace'
	| 'access.roster_exists'
	| 'access.roster_missing'
	| 'access.lock_busy'
	| 'access.workspace_invalid'
	| 'access.last_manager'
	| 'access.preset_not_found'
	| 'access.account_linked'
	| 'access.account_human_only'
	| 'access.account_not_found'

/** Status codes used when an AccessError reaches HTTP (Clause 01a114ec-ea2d-7f54-97d1-f981d48795fb: `access.last_manager` is 409). */
export const ACCESS_ERROR_HTTP_STATUS: Readonly<Partial<Record<AccessErrorCode, number>>> = {
	'access.member_not_found': 404,
	'access.token_not_found': 404,
	'access.session_not_found': 404,
	'access.account_not_found': 404,
	'access.nickname_taken': 409,
	'access.last_manager': 409,
	'access.account_linked': 409,
}

export class AccessError extends Error {
	readonly code: AccessErrorCode
	constructor(code: AccessErrorCode, message: string) {
		super(message)
		this.name = 'AccessError'
		this.code = code
	}
}

export function createEmptyAccessFile(workspaceRoot: string, hint: string): AccessFile {
	return { version: ACCESS_FILE_VERSION, workspaceRoot, hint, members: [], tokens: [], invites: [], sessions: [] }
}

const isoOrNull = (value: unknown) => value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)))
const iso = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value))
const hash = (value: unknown) => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value)

const originValid = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 300

const storeInvalid = (detail: string): never => { throw new AccessError('access.store_invalid', `The access store is invalid: ${detail}.`) }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Clause 01a11485-f895-7a0c-94d1-ed2b9cb092a9: a Token record has no `lan` and a session record no
 * `listener`. Rosters written before Discussion #174 carried them; Clause
 * 01a14917-7898-72fa-a8ad-ed737e4a9eae refuses such a roster, naming the field.
 */
function refuseRetiredField(kind: 'Token' | 'session', entry: Record<string, unknown>, field: 'lan' | 'listener'): void {
	if (Object.hasOwn(entry, field))
		storeInvalid(`the ${kind} ${typeof entry.id === 'string' ? JSON.stringify(entry.id) : 'entry'} carries \`${field}\`, a field this roster version does not have; remove it from the roster file`)
}

/** A `version: 2` member's `keys`: unique key names, and no `humanOnly` key on an Agent. */
function validateStoredKeys(member: Record<string, unknown>): void {
	const nickname = JSON.stringify(member.nickname)
	if (!Array.isArray(member.keys)) storeInvalid(`member ${nickname} has no keys array`)
	const keys = member.keys as unknown[]
	const invalid = keys.filter(key => !isPermissionKeyName(key))
	if (invalid.length > 0) storeInvalid(`member ${nickname} holds ${invalid.map(key => JSON.stringify(key)).join(', ')}, which ${invalid.length > 1 ? 'are not permission key names' : 'is not a permission key name'}`)
	if (new Set(keys).size !== keys.length) storeInvalid(`member ${nickname} lists a key more than once`)
	// Rule 01a11485-eac6-730b-b66b-309cc9efb169: a `humanOnly` key is never stored on an Agent. A
	// roster that says otherwise was not written by specdesk, so it is refused rather than trusted.
	const humanOnly = (keys as string[]).filter(isHumanOnlyKey)
	if (member.kind === 'agent' && humanOnly.length > 0)
		storeInvalid(`Agent member ${nickname} holds the humanOnly key${humanOnly.length > 1 ? 's' : ''} ${humanOnly.join(', ')}, which an Agent never holds; remove ${humanOnly.length > 1 ? 'them' : 'it'} from the roster file`)
}

/**
 * Strict structural validation of a parsed `access.json`. Only `version: 2` is read: any other
 * version, older or newer, is refused with `access.store_invalid` naming it (Clause
 * 01a14917-7898-72fa-a8ad-ed737e4a9eae); the store adds the file and never rewrites it.
 */
export function validateAccessFile(value: unknown): AccessFile {
	const fail = storeInvalid
	if (!isRecord(value)) fail('expected a JSON object')
	const file = value as Record<string, unknown>
	if (file.version !== ACCESS_FILE_VERSION)
		fail(`it is roster version ${JSON.stringify(file.version)}, and this specdesk reads only roster version ${ACCESS_FILE_VERSION}`)
	if (typeof file.workspaceRoot !== 'string' || !file.workspaceRoot) fail('workspaceRoot is missing')
	if (typeof file.hint !== 'string' || !HINT_PATTERN.test(file.hint)) fail('hint must be 4 base32 characters')
	for (const name of ['members', 'tokens', 'invites', 'sessions'] as const)
		if (!Array.isArray(file[name])) fail(`${name} must be an array`)
	const members = file.members as Record<string, unknown>[]
	for (const member of members) {
		if (typeof member !== 'object' || member === null) fail('member entry is not an object')
		if (!isFullUuid(member.id)) fail('member id must be a full UUID')
		if (typeof member.nickname !== 'string' || !NICKNAME_PATTERN.test(member.nickname)) fail(`member nickname ${JSON.stringify(member.nickname)} is invalid`)
		if (!isMemberKind(member.kind)) fail('member kind is invalid')
		validateStoredKeys(member)
		if (!iso(member.createdAt)) fail('member createdAt is invalid')
		if (member.accountId !== undefined) {
			if (!isFullUuid(member.accountId)) fail(`member ${JSON.stringify(member.nickname)} has an accountId that is not a full UUID`)
			if (member.kind !== 'human') fail(`Agent member ${JSON.stringify(member.nickname)} is linked to a platform account; only human members are`)
		}
	}
	if (new Set(members.map(member => member.id)).size !== members.length) fail('a member id is duplicated')
	const linked = members.filter(member => member.accountId !== undefined).map(member => member.accountId)
	if (new Set(linked).size !== linked.length) fail('a platform account is linked to more than one member')
	for (const token of file.tokens as Record<string, unknown>[]) {
		if (typeof token !== 'object' || token === null) fail('token entry is not an object')
		refuseRetiredField('Token', token, 'lan')
		if (typeof token.id !== 'string' || !CREDENTIAL_ID_PATTERN.test(token.id) || !isFullUuid(token.memberId) || typeof token.label !== 'string' || !hash(token.hash) || !iso(token.createdAt) || !isoOrNull(token.expiresAt) || !isoOrNull(token.lastUsedAt) || !isoOrNull(token.revokedAt))
			fail('token entry is invalid')
	}
	for (const invite of file.invites as Record<string, unknown>[]) {
		if (typeof invite !== 'object' || invite === null) fail('invite entry is not an object')
		if (typeof invite.id !== 'string' || !CREDENTIAL_ID_PATTERN.test(invite.id) || !isFullUuid(invite.memberId) || !hash(invite.hash) || !iso(invite.createdAt) || !iso(invite.expiresAt) || !isoOrNull(invite.usedAt))
			fail('invite entry is invalid')
	}
	for (const session of file.sessions as Record<string, unknown>[]) {
		if (typeof session !== 'object' || session === null) fail('session entry is not an object')
		refuseRetiredField('session', session, 'listener')
		if (typeof session.id !== 'string' || !CREDENTIAL_ID_PATTERN.test(session.id) || !isFullUuid(session.memberId) || !hash(session.hash) || !originValid(session.origin) || typeof session.userAgent !== 'string' || !iso(session.createdAt) || !iso(session.lastSeenAt) || !iso(session.expiresAt))
			fail('session entry is invalid')
	}
	const nicknames = new Set<string>()
	for (const member of members) {
		const key = String(member.nickname).toLowerCase()
		if (nicknames.has(key)) fail(`nickname ${JSON.stringify(member.nickname)} is duplicated`)
		nicknames.add(key)
	}
	return value as AccessFile
}

export function assertNickname(nickname: string): string {
	if (!NICKNAME_PATTERN.test(nickname))
		throw new AccessError('access.invalid_nickname', `Nickname ${JSON.stringify(nickname)} must match ^[a-z0-9][a-z0-9._-]{0,31}$ (lowercase letters, digits, ".", "_" and "-", up to 32 characters).`)
	return nickname
}

/** Derives a valid nickname from an OS user name (first-run bootstrap), falling back to `owner`. */
export function sanitizeNickname(raw: string | undefined): string {
	const cleaned = (raw ?? '').toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[^a-z0-9]+/u, '').slice(0, 32)
	return NICKNAME_PATTERN.test(cleaned) ? cleaned : 'owner'
}

export function findMemberByNickname(file: AccessFile, nickname: string): StoredMember | undefined {
	const key = nickname.toLowerCase()
	return file.members.find(member => member.nickname.toLowerCase() === key)
}

export function requireMember(file: AccessFile, nickname: string): StoredMember {
	const member = findMemberByNickname(file, nickname)
	if (!member) throw new AccessError('access.member_not_found', `No member named ${JSON.stringify(nickname)} in this Workspace's roster.`)
	return member
}

const MANAGE_KEY: PermissionKey = 'members.manage'

function isHumanManager(member: StoredMember): boolean {
	return member.kind === 'human' && member.keys.includes(MANAGE_KEY)
}

/** Whether a human member holds `members.manage` (Rule 01a11485-eae3-7080-8f02-da27fc260e09). */
export function hasHumanManager(file: AccessFile): boolean {
	return file.members.some(isHumanManager)
}

const keyList = (keys: readonly string[]) => keys.map(key => `\`${key}\``).join(', ')

/**
 * An explicit key set: an array of permission key names (Clause
 * 01a11c09-a200-754a-ac85-48b52dfe7bdc), stored once each, catalog keys in catalog order and then
 * any key unknown to this version, which is kept (Rule 01a11c09-b7ec-786f-9723-eda32404d421).
 */
export function normalizeKeys(value: unknown): string[] {
	if (!Array.isArray(value)) throw new AccessError('access.invalid_keys', 'Keys must be an array of permission key names.')
	const invalid = value.filter(key => !isPermissionKeyName(key))
	if (invalid.length > 0)
		throw new AccessError('access.invalid_keys', `${invalid.map(key => JSON.stringify(key)).join(', ')} ${invalid.length > 1 ? 'are not permission key names' : 'is not a permission key name'}: a key is <domain>.<capability>, such as views.write.`)
	const unique = [...new Set(value as string[])]
	return [...inCatalogOrder(unique.filter(isCatalogKey)), ...unique.filter(key => !isCatalogKey(key))]
}

/**
 * Clause 01a11c09-a349-721b-bef5-ef7e63954bb6: a key set is stored only when it gives an Agent no
 * `humanOnly` key (`access.key_human_only`, Rule 01a11485-eac6-730b-b66b-309cc9efb169) and holds
 * every requirement of each key in it (`access.key_requires`, Rule
 * 01a11c09-b707-7138-91af-0542ea1b8b89); each refusal names the offending keys.
 */
export function assertStorableKeys(member: Readonly<{ nickname: string; kind: MemberKind; keys: readonly string[] }>): void {
	const humanOnly = member.kind === 'agent' ? member.keys.filter(isHumanOnlyKey) : []
	if (humanOnly.length > 0)
		throw new AccessError('access.key_human_only', `${member.nickname} is an Agent and cannot hold ${keyList(humanOnly)}: ${humanOnly.length > 1 ? 'these keys are' : 'this key is'} humanOnly, for human members on a Workbench session.`)
	const gaps = missingRequirements(member.keys)
	if (gaps.length > 0)
		throw new AccessError('access.key_requires', `The keys of ${member.nickname} lack requirements: ${gaps.map(gap => `\`${gap.key}\` requires ${keyList(gap.missing)}`).join('; ')}.`)
}

/**
 * Clause 01a128be-9a51-726b-b5d9-f73bace107c5: a key given to a member must be in the catalog
 * unless the member already holds it, so a key a newer specdesk stored is kept (Rule
 * 01a11c09-b7ec-786f-9723-eda32404d421) but never newly granted (Rule
 * 01a128be-99df-75ad-a1a1-6306d7c4cbc6; owner ruling 1 of 2026-10-11).
 */
export function assertKnownKeys(nickname: string, keys: readonly string[], held: readonly string[] = []): void {
	const unknown = keys.filter(key => !isCatalogKey(key) && !held.includes(key))
	if (unknown.length > 0)
		throw new AccessError('access.unknown_key', `${keyList(unknown)} ${unknown.length > 1 ? 'are not permission keys' : 'is not a permission key'} of this specdesk version, so ${nickname} cannot be given ${unknown.length > 1 ? 'them' : 'it'}.`)
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
	const set = new Set(left)
	return set.size === new Set(right).size && right.every(key => set.has(key))
}

/**
 * The invariants of a roster write, checked against the roster it replaces (`before`):
 * - an existing member keeps its kind (`access.kind_immutable`, Clause
 *   01a12928-6237-7c28-8652-0b129079329b), so no write turns an Agent into a human;
 * - each new member, and each member whose keys change, gets no key outside the catalog
 *   that it did not hold (`assertKnownKeys`) and has a storable key set (`assertStorableKeys`);
 *   an unchanged member keeps its keys, so a set written by hand that lacks a requirement stays
 *   as it is and grants only the keys it lists (Rule 01a11c09-b779-7f5f-ba47-170a584a09ce);
 * - the last human holder of `members.manage` is kept (`assertManagerKept`).
 */
export function assertRosterWrite(before: AccessFile | undefined, after: AccessFile): void {
	const previous = new Map((before?.members ?? []).map(member => [member.id, member]))
	for (const member of after.members) {
		const prior = previous.get(member.id)
		// Rule 01a11485-ea75-7964-bc21-29aa78049abf: whatever the mutation, an existing member keeps its kind.
		if (prior && prior.kind !== member.kind)
			throw new AccessError('access.kind_immutable', `${prior.nickname}'s kind is ${prior.kind}, fixed at creation; a roster write cannot change it.`)
		if (prior && sameKeys(prior.keys, member.keys)) continue
		assertKnownKeys(member.nickname, member.keys, prior?.keys)
		assertStorableKeys(member)
	}
	assertManagerKept(before, after)
}

/**
 * Rule 01a11485-eae3-7080-8f02-da27fc260e09 (owner ruling 2 of 2026-10-11): a write, including a
 * replacement by `specdesk access copy --replace`, that would leave no human member holding
 * `members.manage` where one held it before is refused with `access.last_manager` (Clause
 * 01a114ec-ea2d-7f54-97d1-f981d48795fb). A roster that has no such member yet (a new roster, or
 * one with Agents only) may still be written: `specdesk dev` bootstraps its manager (Rule
 * 01a11485-eb1a-77fb-a91e-b54c505344da).
 */
export function assertManagerKept(before: AccessFile | undefined, after: AccessFile): void {
	if (!before || hasHumanManager(after)) return
	const lost = before.members.filter(isHumanManager)
	if (lost.length === 0) return
	const names = lost.map(member => member.nickname).join(', ')
	throw new AccessError('access.last_manager', `${names} ${lost.length > 1 ? 'are the last human holders' : 'is the last human holder'} of \`members.manage\` in this roster; this change would leave none. Give another human member \`members.manage\` first.`)
}

/** The key set a member write asks for: explicit `keys`, giving no key outside the catalog that the member does not hold. */
function requestedKeys(nickname: string, input: MemberAccessInput, held: readonly string[] = []): string[] | undefined {
	if (input.keys === undefined) return undefined
	const keys = normalizeKeys(input.keys)
	assertKnownKeys(nickname, keys, held)
	return keys
}

export type Mutation<T> = Readonly<{ file: AccessFile; result: T }>

export type MemberAccessInput = Readonly<{ keys?: unknown }>

/**
 * 名冊成員和平台帳號的連結（P0-05 的過渡做法）：只有人類成員可以連結，一個帳號在同一份名冊最多連結
 * 一個成員。帳號是否存在由呼叫端先查平台資料庫（名冊不知道資料庫）。
 */
export function assertAccountLink(file: AccessFile, member: Readonly<{ id?: string; nickname: string; kind: MemberKind }>, accountId: string): void {
	if (!isFullUuid(accountId)) throw new AccessError('access.account_not_found', `${JSON.stringify(accountId)} is not a platform account id.`)
	if (member.kind !== 'human') throw new AccessError('access.account_human_only', `${member.nickname} is an Agent; only human members are linked to a platform account. Agents keep using tokens.`)
	const holder = file.members.find(item => item.accountId === accountId && item.id !== member.id)
	if (holder) throw new AccessError('access.account_linked', `That platform account is already linked to ${holder.nickname} in this roster; unlink it there first.`)
}

export function addMember(
	file: AccessFile,
	input: Readonly<{ nickname: string; kind?: unknown; accountId?: string } & MemberAccessInput>,
	now: Date = new Date(),
): Mutation<StoredMember> {
	const nickname = assertNickname(input.nickname)
	const kind = input.kind ?? 'human'
	if (!isMemberKind(kind)) throw new AccessError('access.invalid_kind', `Kind must be human or agent (received ${JSON.stringify(kind)}).`)
	const keys = requestedKeys(nickname, input)
	if (keys === undefined) throw new AccessError('access.invalid_keys', `A new member needs its keys (received none for ${nickname}).`)
	if (findMemberByNickname(file, nickname)) throw new AccessError('access.nickname_taken', `Nickname ${JSON.stringify(nickname)} is already used in this roster.`)
	if (input.accountId !== undefined) assertAccountLink(file, { nickname, kind }, input.accountId)
	const member: StoredMember = { id: randomUUID(), nickname, kind, keys, createdAt: now.toISOString(), ...(input.accountId !== undefined ? { accountId: input.accountId } : {}) }
	const next: AccessFile = { ...file, members: [...file.members, member] }
	assertRosterWrite(file, next)
	return { file: next, result: member }
}

/** Keys to grant and keys to revoke, the administration wire's key change. */
export type KeyChanges = Readonly<{ grant?: unknown; revoke?: unknown }>

/**
 * Keys to grant and to revoke, applied to the member's keys as the roster holds them now:
 * `(current ∪ grant) − revoke`, as `specdesk member set --grant/--revoke` does. The Members page sends
 * these instead of a whole key set, so a change made meanwhile through the CLI or by another manager
 * is not reverted (owner ruling 1 of 2026-10-11 on PR #191,
 * https://github.com/DevilTea/uiux/discussions/140#discussioncomment-18864075). Revoking a key the
 * member does not hold changes nothing; the result is stored anew, so it is checked like any key set.
 * Returns undefined when neither is given.
 */
function adjustedKeys(member: StoredMember, changes: KeyChanges & MemberAccessInput): string[] | undefined {
	if (changes.grant === undefined && changes.revoke === undefined) return undefined
	if (changes.keys !== undefined)
		throw new AccessError('access.invalid_keys', 'Give either a key set or keys to grant and revoke, not both.')
	const grant = changes.grant === undefined ? [] : normalizeKeys(changes.grant)
	const revoke = changes.revoke === undefined ? [] : normalizeKeys(changes.revoke)
	const revoked = new Set(revoke)
	const both = grant.filter(key => revoked.has(key))
	if (both.length > 0) throw new AccessError('access.invalid_keys', `${keyList(both)} ${both.length > 1 ? 'are' : 'is'} both granted and revoked.`)
	return normalizeKeys([...member.keys, ...grant].filter(key => !revoked.has(key)))
}

export function setMember(
	file: AccessFile,
	nickname: string,
	changes: Readonly<{ nickname?: string; kind?: unknown; accountId?: string | null } & MemberAccessInput & KeyChanges>,
): Mutation<StoredMember> {
	const member = requireMember(file, nickname)
	// Rule 01a11485-ea75-7964-bc21-29aa78049abf: the kind is fixed at creation.
	if (changes.kind !== undefined && changes.kind !== member.kind)
		throw new AccessError('access.kind_immutable', 'A member\'s kind is fixed at creation and cannot be changed.')
	let next: StoredMember = member
	const keys = adjustedKeys(member, changes) ?? requestedKeys(member.nickname, changes, member.keys)
	if (keys !== undefined) {
		// Writing a member's keys stores them anew, so they must be storable even when unchanged.
		assertStorableKeys({ nickname: member.nickname, kind: member.kind, keys })
		next = { ...next, keys }
	}
	if (changes.nickname !== undefined && changes.nickname !== member.nickname) {
		const renamed = assertNickname(changes.nickname)
		const clash = findMemberByNickname(file, renamed)
		if (clash && clash.id !== member.id) throw new AccessError('access.nickname_taken', `Nickname ${JSON.stringify(renamed)} is already used in this roster.`)
		next = { ...next, nickname: renamed }
	}
	// `null` 解除連結；字串連結到那個平台帳號（P0-05 的過渡做法）。
	if (changes.accountId !== undefined && changes.accountId !== (member.accountId ?? null)) {
		if (changes.accountId === null) {
			const { accountId: _unlinked, ...rest } = next
			void _unlinked
			next = rest
		}
		else {
			assertAccountLink(file, member, changes.accountId)
			next = { ...next, accountId: changes.accountId }
		}
	}
	// An edit that changes nothing (`{}`, or the current nickname or kind) leaves the roster unwritten.
	if (next === member) return { file, result: member }
	const written: AccessFile = { ...file, members: file.members.map(item => item.id === member.id ? next : item) }
	assertRosterWrite(file, written)
	return { file: written, result: next }
}

export function removeMember(file: AccessFile, nickname: string): Mutation<StoredMember> {
	const member = requireMember(file, nickname)
	const next: AccessFile = {
		...file,
		members: file.members.filter(item => item.id !== member.id),
		tokens: file.tokens.filter(item => item.memberId !== member.id),
		invites: file.invites.filter(item => item.memberId !== member.id),
		sessions: file.sessions.filter(item => item.memberId !== member.id),
	}
	assertRosterWrite(file, next)
	return { file: next, result: member }
}

/**
 * `specdesk access copy`: members only, a new hint and root (Clause 01a1144e-56bd-7988-8d2a-87b23954ca49)。P0-07：名冊不再有
 * token，舊名冊裡留下的 token、邀請和 session 一律不複製。
 */
export function copyRoster(source: AccessFile, target: Readonly<{ workspaceRoot: string; hint: string }>): AccessFile {
	return {
		version: ACCESS_FILE_VERSION,
		workspaceRoot: target.workspaceRoot,
		hint: target.hint,
		members: source.members.map(member => ({ ...member })),
		tokens: [],
		invites: [],
		sessions: [],
	}
}

/** A member as roster administration lists it; the administration wire adds its keys and label. */
export type MemberSummary = Readonly<{
	id: string
	nickname: string
	kind: MemberKind
	createdAt: string
	/** 連結的平台帳號 ID（P0-05）；沒有時為 null。 */
	accountId: string | null
}>

export function summarizeMembers(file: AccessFile): readonly MemberSummary[] {
	return file.members.map(member => ({
		id: member.id,
		nickname: member.nickname,
		kind: member.kind,
		createdAt: member.createdAt,
		accountId: member.accountId ?? null,
	}))
}
