/**
 * 專案的權限 key 和職責範本（22 §1.1、D122、D130、D169、D180；範本依 D131、D139、D146、D168 修訂）。
 *
 * - 內容權限是「分類 × 動作」，key 寫成 `<分類 ID>.<動作>`（D130）。分類 ID 和動作都是持久的識別名稱，會出現在
 *   trailer、核准規則和權限 key 裡，不能改名。
 * - 流程類和專案管理的 key（D169，`branch.create` 是 D180 加的）一樣是持久的識別名稱。
 * - 所有成員的基本能力（讀取專案的全部內容、留言、resolve 自己開的留言串，D122、D125）不是權限 key：
 *   成員關係本身就帶有，不能拿掉。
 * - 職責是一組權限 key，成員可以同時擁有多個職責，實際權限是聯集（{@link unionOfPermissions}）。
 *
 * 這裡的 key 和 uiux 沿用的名冊 key（`src/application/access/keys.ts`，例如 `workspace.read`）是兩套：
 * 名冊 key 只剩過渡期的路由使用，P0-07（token）和 P0-17（MCP）依這裡的 key 重建之後移除。
 */

/** 內容分類的 ID（D130），依 22 §1.1 表格的順序。 */
export const CONTENT_CATEGORIES = Object.freeze([
	'topic',
	'semantic',
	'sketch',
	'ui',
	'design-system',
	'dictionary',
	'api',
	'test',
	'fixture',
	'config',
] as const)
export type ContentCategory = typeof CONTENT_CATEGORIES[number]

/** 內容分類的三個動作（22 §1.1）：撰寫、核准、定案。 */
export const CONTENT_ACTIONS = Object.freeze(['write', 'approve', 'finalize'] as const)
export type ContentAction = typeof CONTENT_ACTIONS[number]

export type ContentPermissionKey = `${ContentCategory}.${ContentAction}`

/** 流程類和專案管理的權限 key（D169、D180），依 22 §1.1 表格的順序。 */
export const PROCESS_PERMISSION_KEYS = Object.freeze([
	'changeset.merge',
	'branch.merge',
	'branch.create',
	'release.tag',
	'handoff.deliver',
	'project.admin',
] as const)
export type ProcessPermissionKey = typeof PROCESS_PERMISSION_KEYS[number]

export type ProjectPermissionKey = ContentPermissionKey | ProcessPermissionKey

/** 專案管理的 key：管理成員和職責、專案的 G0、專案設定、封存專案；不包含任何內容權限（22 §1.1）。 */
export const PROJECT_ADMIN_KEY = 'project.admin' satisfies ProjectPermissionKey

/** 全部的權限 key，依目錄順序：先是各分類的撰寫、核准、定案，再是流程類和專案管理。 */
export const PROJECT_PERMISSION_KEYS: readonly ProjectPermissionKey[] = Object.freeze([
	...CONTENT_CATEGORIES.flatMap(category => CONTENT_ACTIONS.map(action => `${category}.${action}` as const)),
	...PROCESS_PERMISSION_KEYS,
])

const KEY_ORDER = new Map<string, number>(PROJECT_PERMISSION_KEYS.map((key, index) => [key, index]))

export function isProjectPermissionKey(value: unknown): value is ProjectPermissionKey {
	return typeof value === 'string' && KEY_ORDER.has(value)
}

/** 不重複、依目錄順序排列的 key；不認得的 key 丟掉。 */
export function inPermissionOrder(keys: Iterable<string>): ProjectPermissionKey[] {
	const held = new Set(keys)
	return PROJECT_PERMISSION_KEYS.filter(key => held.has(key))
}

/** 多個職責的實際權限：聯集（22 §1.1、D122），依目錄順序。 */
export function unionOfPermissions(roles: Iterable<Readonly<{ permissions: readonly string[] }>>): ProjectPermissionKey[] {
	const held = new Set<string>()
	for (const role of roles) for (const key of role.permissions) held.add(key)
	return inPermissionOrder(held)
}

/**
 * 不能授予 Agent token 的權限（22 §1.1、§1.2，D85、D123），給 P0-07 使用：各分類的核准和定案、merge 變更集、
 * 分支合併、建立長期分支、建立 release tag、專案管理。正式交付和各分類的撰寫可以。
 *
 * 22 §1.2 的清單沒有列「建立長期分支」（`branch.create` 是之後 D180 加的），但 22 §1.1 明確寫「merge 變更集、
 * 分支合併、建立長期分支、建立 release tag，都不能給 Agent token」，這裡照 §1.1 列入。
 */
export const AGENT_TOKEN_UNGRANTABLE_KEYS: readonly ProjectPermissionKey[] = Object.freeze(inPermissionOrder([
	...CONTENT_CATEGORIES.flatMap(category => [`${category}.approve`, `${category}.finalize`]),
	'changeset.merge',
	'branch.merge',
	'branch.create',
	'release.tag',
	PROJECT_ADMIN_KEY,
]))

/** 範本的內部 ID：不是持久的對外識別名稱，只記在由範本建立的職責上（`project_roles.template`）。 */
export const ROLE_TEMPLATE_IDS = Object.freeze(['pm', 'ux', 'frontend', 'backend', 'qa', 'release', 'project-settings', 'project-admin'] as const)
export type RoleTemplateId = typeof ROLE_TEMPLATE_IDS[number]

export type RoleTemplate = Readonly<{
	id: RoleTemplateId
	/** 範本的名稱，照 22 §1.1 的寫法；建立職責時複製成職責的名稱，之後各專案可以改。 */
	name: string
	permissions: readonly ProjectPermissionKey[]
}>

const all = (category: ContentCategory): ContentPermissionKey[] => CONTENT_ACTIONS.map(action => `${category}.${action}` as const)

/**
 * 平台提供的職責範本（22 §1.1；D122，D131、D139、D146、D168、D180 修訂），只是起點，各專案可以修改。建立專案時
 * 每個範本複製成一個職責，之後和專案自訂的職責沒有差別，不再跟著範本變動。
 */
export const ROLE_TEMPLATES: readonly RoleTemplate[] = Object.freeze([
	{ id: 'pm', name: 'PM', permissions: [...all('topic'), ...all('semantic'), 'handoff.deliver'] },
	{ id: 'ux', name: 'UX', permissions: [...all('sketch'), ...all('ui'), ...all('dictionary'), ...all('design-system'), 'semantic.write'] },
	{ id: 'frontend', name: '前端', permissions: ['ui.approve', 'ui.finalize', 'dictionary.approve', 'dictionary.finalize', ...all('api'), 'fixture.write'] },
	{ id: 'backend', name: '後端', permissions: [...all('api'), ...all('fixture'), 'semantic.write'] },
	{ id: 'qa', name: 'QA', permissions: [...all('test'), ...all('fixture'), 'semantic.write'] },
	{ id: 'release', name: 'Release 負責人', permissions: ['changeset.merge', 'branch.merge', 'branch.create', 'release.tag', 'handoff.deliver'] },
	{ id: 'project-settings', name: '專案設定', permissions: [...all('config'), 'changeset.merge'] },
	{ id: 'project-admin', name: '專案管理', permissions: [PROJECT_ADMIN_KEY] },
].map(template => Object.freeze({ ...template, permissions: Object.freeze(inPermissionOrder(template.permissions)) })) as RoleTemplate[])

export function roleTemplate(id: string): RoleTemplate | undefined {
	return ROLE_TEMPLATES.find(template => template.id === id)
}

/** 建立專案時建立者預設得到的兩個職責（D131）：「專案管理」和「專案設定」。 */
export const CREATOR_DEFAULT_TEMPLATES: readonly RoleTemplateId[] = Object.freeze(['project-admin', 'project-settings'])
