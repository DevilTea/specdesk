/**
 * Access presets 檔案（`access-presets.json`）用的名冊 key 目錄：key 的名稱語法、目錄順序、每個 key 需要的 key，以及
 * 內建的 preset。這是 uiux 名冊沿用下來的格式，只剩 Workspace 裡的 Access presets 檔案還在用（`schema.ts` 驗證它）；
 * 名冊、名冊 key 的授權和管理介面都已經拿掉，專案的權限是 `src/platform/projects/permissions.ts` 的 key（D122）。
 * 這份檔案跟著 Access presets 檔案一起移除，那是另外排定的工作項目，不在 P0-18。
 */

/** 名冊 key 的目錄，依目錄順序。 */
export const PERMISSION_KEYS = Object.freeze([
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
] as const)
export type PermissionKey = typeof PERMISSION_KEYS[number]

/** 每個 key 需要的 key：`workspace.read` 不需要別的；沒有列出的 key 需要 `workspace.read`。 */
const KEY_REQUIREMENTS: Readonly<Partial<Record<PermissionKey, readonly PermissionKey[]>>> = Object.freeze({
	'workspace.read': [],
	'reviews.submit': ['reviews.write'],
	'reviews.promote': ['reviews.write'],
	'reviews.resolve': ['reviews.write'],
	'product-kit.write': ['product-kit.source.read'],
	'product-kit.compose': ['product-kit.write'],
})

function keyRequirements(key: PermissionKey): readonly PermissionKey[] {
	return KEY_REQUIREMENTS[key] ?? ['workspace.read']
}

/** key 的名稱語法：`<domain>.<capability>`。 */
export const PERMISSION_KEY_NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*(\.[a-z][a-z0-9]*(-[a-z0-9]+)*)+$/u

export function isPermissionKeyName(value: unknown): value is string {
	return typeof value === 'string' && PERMISSION_KEY_NAME_PATTERN.test(value)
}

/** 這個版本的目錄裡有的 key。 */
export function isCatalogKey(key: unknown): key is PermissionKey {
	return typeof key === 'string' && (PERMISSION_KEYS as readonly string[]).includes(key)
}

/** 一組 key 缺少的需要的 key，`{ key, missing }`，依目錄順序；這個版本不認得的 key 沒有已知的需要。 */
export function missingRequirements(keys: Iterable<string>): readonly Readonly<{ key: PermissionKey; missing: readonly PermissionKey[] }>[] {
	const held = new Set(keys)
	const gaps: { key: PermissionKey; missing: PermissionKey[] }[] = []
	for (const key of PERMISSION_KEYS) {
		if (!held.has(key)) continue
		const missing = keyRequirements(key).filter(requirement => !held.has(requirement))
		if (missing.length > 0) gaps.push({ key, missing })
	}
	return gaps
}

/** 內建 preset 的 `id`。 */
export type BuiltInPresetId = 'viewer' | 'reviewer' | 'editor' | 'owner'

export type BuiltInAccessPreset = Readonly<{ id: BuiltInPresetId; name: string; keys: readonly PermissionKey[] }>

const VIEWER_KEYS: readonly PermissionKey[] = ['workspace.read', 'product-kit.source.read']
const REVIEWER_KEYS: readonly PermissionKey[] = [...VIEWER_KEYS, 'reviews.write', 'reviews.submit', 'reviews.promote', 'reviews.resolve']
const EDITOR_KEYS: readonly PermissionKey[] = [
	...REVIEWER_KEYS,
	'views.write',
	'flows.write',
	'locales.write',
	'assets.write',
	'settings.write',
	'product-kit.write',
	'product-kit.compose',
	'evidence.capture',
	'handoff.export',
]
const OWNER_KEYS: readonly PermissionKey[] = [...EDITOR_KEYS, 'decisions.decide', 'locks.force-release', 'presets.manage', 'members.manage']

/** 內建的 preset，依順序；key 依目錄順序。Access presets 檔案不存在時就是這幾個。 */
export const BUILT_IN_ACCESS_PRESETS: readonly BuiltInAccessPreset[] = Object.freeze([
	{ id: 'viewer', name: 'Viewer', keys: inCatalogOrder(VIEWER_KEYS) },
	{ id: 'reviewer', name: 'Reviewer', keys: inCatalogOrder(REVIEWER_KEYS) },
	{ id: 'editor', name: 'Editor', keys: inCatalogOrder(EDITOR_KEYS) },
	{ id: 'owner', name: 'Owner', keys: inCatalogOrder(OWNER_KEYS) },
].map(preset => Object.freeze({ ...preset, keys: Object.freeze(preset.keys) })) as BuiltInAccessPreset[])

/** 不重複、依目錄順序的 key。 */
export function inCatalogOrder(keys: Iterable<PermissionKey>): PermissionKey[] {
	const held = new Set(keys)
	return PERMISSION_KEYS.filter(key => held.has(key))
}
