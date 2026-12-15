import type { MemberView, RoleView } from '../../src/platform/projects/service'

/**
 * 寫留言時挑要 mention 的對象（P1-27；27 §5，D150、D293）。這裡只有純粹的規則，畫面在 `components/change-sets/MentionPicker.vue`。
 *
 * - 對象是這個專案目前的成員（帳號 ID）或職責（職責 ID），送出時放在訊息旁的結構化欄位 `mentions: [{ accountId } | { roleId }]`，
 *   不解析內文（D293）。沒有挑任何對象時不送這個欄位，請求和沒有這個功能時一樣。
 * - 候選：啟用中的成員（停用的帳號不是成員，伺服器會整則拒絕）和這個專案的所有職責。
 * - 一則訊息最多 {@link MENTION_TARGET_MAX} 個不同的對象（去掉重複之後）；畫面在上限停下來，不讓伺服器拒絕。
 * - 伺服器才是權威：成員被移出、職責被刪掉時整則拒絕（`review.mention_not_found`），畫面重讀候選，用
 *   {@link pruneMentionSelection} 拿掉不再是候選的對象，並告訴使用者拿掉了哪些。
 */

/**
 * 一則訊息最多 mention 幾個不同的對象。和伺服器的 `REVIEW_MENTION_MAX`（`src/platform/reviews/mentions.ts`）相同：那個模組會帶進
 * 伺服器端的程式，所以這裡另外寫一份，由 `tests/workbench-mention-targets.test.ts` 確認兩個值一樣。
 */
export const MENTION_TARGET_MAX = 50

export type MentionCandidate = Readonly<
	| { kind: 'account'; id: string; name: string; username: string }
	| { kind: 'role'; id: string; name: string }
>

/** 送出的 `mentions` 的一項（27 §5、D293）。 */
export type MentionField = Readonly<{ accountId: string }> | Readonly<{ roleId: string }>

/** 候選和已選對象的識別：種類加 ID（成員和職責的 ID 不會撞在一起，但分開比較清楚）。 */
export function mentionCandidateKey(candidate: Pick<MentionCandidate, 'kind' | 'id'>): string {
	return `${candidate.kind}:${candidate.id}`
}

/** 候選：先列啟用中的成員，再列職責，各自照伺服器回傳的順序。 */
export function mentionCandidates(
	members: readonly Pick<MemberView, 'accountId' | 'username' | 'displayName' | 'active'>[],
	roles: readonly Pick<RoleView, 'id' | 'name'>[],
): readonly MentionCandidate[] {
	return [
		...members.filter(member => member.active).map((member): MentionCandidate => ({ kind: 'account', id: member.accountId, name: member.displayName, username: member.username })),
		...roles.map((role): MentionCandidate => ({ kind: 'role', id: role.id, name: role.name })),
	]
}

/** 已經挑滿了：還沒挑的對象不能再加。 */
export function mentionSelectionFull(selection: readonly MentionCandidate[]): boolean {
	return selection.length >= MENTION_TARGET_MAX
}

/** 加上或拿掉一個對象。已經挑滿時加不進去（回傳原本的選擇）；拿掉永遠可以。 */
export function toggleMention(selection: readonly MentionCandidate[], candidate: MentionCandidate): readonly MentionCandidate[] {
	const key = mentionCandidateKey(candidate)
	if (selection.some(item => mentionCandidateKey(item) === key)) return selection.filter(item => mentionCandidateKey(item) !== key)
	if (mentionSelectionFull(selection)) return selection
	return [...selection, candidate]
}

/**
 * 送出時放在請求裡的欄位：沒有挑任何對象時是空物件（不送 `mentions`），否則是去掉重複的 `mentions`。展開到請求內容裡用：
 * `{ body, ...mentionsField(selection) }`。
 */
export function mentionsField(selection: readonly MentionCandidate[]): Readonly<{ mentions?: readonly MentionField[] }> {
	const seen = new Set<string>()
	const mentions: MentionField[] = []
	for (const item of selection) {
		const key = mentionCandidateKey(item)
		if (seen.has(key)) continue
		seen.add(key)
		mentions.push(item.kind === 'account' ? { accountId: item.id } : { roleId: item.id })
	}
	return mentions.length ? { mentions } : {}
}

/**
 * 候選重讀之後：留下仍然是候選的對象（名稱換成新讀到的），拿掉不再是候選的（成員被移出或停用、職責被刪掉），讓畫面告訴使用者拿掉了
 * 哪些；不會悄悄送出使用者沒看到的對象。
 */
export function pruneMentionSelection(selection: readonly MentionCandidate[], candidates: readonly MentionCandidate[]): Readonly<{ kept: readonly MentionCandidate[]; dropped: readonly MentionCandidate[] }> {
	const current = new Map(candidates.map(candidate => [mentionCandidateKey(candidate), candidate]))
	const kept: MentionCandidate[] = []
	const dropped: MentionCandidate[] = []
	for (const item of selection) {
		const found = current.get(mentionCandidateKey(item))
		if (found) kept.push(found)
		else dropped.push(item)
	}
	return { kept, dropped }
}

/** 依名稱（成員另外比帳號名稱）篩選候選，不分大小寫；空白的查詢列出全部。 */
export function filterMentionCandidates(candidates: readonly MentionCandidate[], query: string): readonly MentionCandidate[] {
	const needle = query.trim().toLocaleLowerCase()
	if (!needle) return candidates
	return candidates.filter(candidate => candidate.name.toLocaleLowerCase().includes(needle) || (candidate.kind === 'account' && candidate.username.toLocaleLowerCase().includes(needle)))
}
