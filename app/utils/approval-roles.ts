/**
 * 核准時代表哪些職責（D177）：預設勾我擁有、而且能核准變更集改到的某個分類（有那個分類的 `<分類>.approve`）的職責。其他我擁有
 * 的職責也列出來、可以自己勾；伺服器會拒絕不能核准任何改到的分類的職責（`approval.role_not_applicable`）。
 *
 * 規則不允許核准自己的修改時（D23、D178），我寫過的分類不算：只能核准我寫過的分類的職責不預設勾（伺服器會拒絕，
 * `approval.self_approval`）。
 */
export type RoleChoice = Readonly<{ id: string; name: string; applicable: boolean }>

export function approvalRoleChoices(
	heldRoleIds: readonly string[],
	roles: readonly Readonly<{ id: string; name: string; permissions: readonly string[] }>[],
	changedCategories: readonly string[],
	selfRestriction?: Readonly<{ selfApproval: 'allow' | 'deny'; authoredCategories: readonly string[] }>,
): readonly RoleChoice[] {
	const authored = new Set(selfRestriction?.selfApproval === 'deny' ? selfRestriction.authoredCategories : [])
	// 從備份還原的寫入者不知道寫過哪些分類（`*`），當成寫過全部。
	const approvable = authored.has('*') ? [] : changedCategories.filter(category => !authored.has(category))
	const approveKeys = new Set(approvable.map(category => `${category}.approve`))
	return roles
		.filter(role => heldRoleIds.includes(role.id))
		.map(role => ({ id: role.id, name: role.name, applicable: role.permissions.some(key => approveKeys.has(key)) }))
}

export function defaultApprovalRoles(choices: readonly RoleChoice[]): string[] {
	return choices.filter(choice => choice.applicable).map(choice => choice.id)
}
