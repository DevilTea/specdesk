import type { ChangeSetRecord } from '../../platform/change-sets/store'
import type { HandoffSource } from '../../platform/handoff/pinned'
import { claimGate, claimMark, type ClaimGate, type OpenClaim } from '../../platform/semantic/claim-plan'
import { claimsSettled, releaseClaims, requestClaims } from '../../platform/semantic/claim-runner'

/**
 * 要主張全部有結果才有意義的讀取（交接、記錄豁免，D499）：先用現在有的結果算，少了就在背景要那幾個、等它們算完再算一次，最多等 {@link CLAIM_WAIT_MS}。少一個就不給答案，由呼叫端
 * 說清楚為什麼，不能把不完整的結果當成答案。
 *
 * - 內容在呼叫之前讀好，等的時候不佔任何鎖。
 * - 算過沒有結果的，這次呼叫再算一次；還是沒有就不等了。
 * - 時間到了還沒算完的留在背景繼續算（`owner`），所以再要一次會接著等，不是從頭來。
 */
export const CLAIM_WAIT_MS = 40_000

export type ClaimWait<T> =
	/** `waited`：等過，等的期間權限和來源可能變了。 */
	| Readonly<{ state: 'complete'; value: T; waited: boolean }>
	/** 還剩幾個沒算完。 */
	| Readonly<{ state: 'pending'; remaining: number }>
	/** 算過沒有結果的。 */
	| Readonly<{ state: 'unavailable'; claims: readonly OpenClaim[] }>

/**
 * `compute` 用給的閘門算一次；`gate.open` 不是空的時候結果丟掉。`optional` 是等得到就用、算不出來也不擋的（交接的 base）。
 */
export async function whenChecked<T>(owner: string, compute: (gate: ClaimGate, optional: ClaimGate) => Promise<T>, waitMs = CLAIM_WAIT_MS): Promise<ClaimWait<T>> {
	let timer: NodeJS.Timeout | undefined
	let expired = false
	const limit = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			expired = true
			resolve()
		}, waitMs)
	})
	try {
		for (let first = true; ; first = false) {
			const [gate, optional] = [claimGate('now'), claimGate('now')]
			const value = await compute(gate, optional)
			// 第一次時，算過沒有結果的也再要一次。
			const waits = (claim: OpenClaim) => first || claim.status.state !== 'unavailable'
			const pending = unique([...gate.open, ...optional.open].filter(waits))
			if (pending.length === 0) {
				if (gate.open.length > 0) return { state: 'unavailable', claims: unique(gate.open) }
				releaseClaims(owner)
				return { state: 'complete', value, waited: !first }
			}
			if (expired) return { state: 'pending', remaining: pending.length }
			await claimsSettled(await requestClaims(owner, pending, { retry: first }), limit)
		}
	}
	finally { clearTimeout(timer) }
}

/** 同一個主張只留一個（兩個閘門都看到時）；內容相同的別的主張分開列，才看得到每一個的位置。 */
function unique(claims: readonly OpenClaim[]): readonly OpenClaim[] {
	return [...new Map(claims.map(claim => [claimMark(claim), claim])).values()]
}

/**
 * 讀取之後在背景要還沒有結果的主張（`gate.open`），不等：下一次讀就有。算過沒有結果的也再算一次。讀的途中變更集又寫入或關閉了，那時已經放掉的不能因為這裡晚一步才要而留在背景。
 */
export async function requestOpen(owner: string, claims: readonly OpenClaim[], current: () => Promise<boolean>): Promise<void> {
	if (claims.length === 0) return
	await requestClaims(owner, claims, { retry: true })
	if (!await current()) releaseClaims(owner)
}

/** 這個來源的這個 commit 還是現在要看的：長期分支一律是；變更集要開著、而且沒有再寫入。查不到時當成不是，只是少算一次。 */
export async function isCurrent(changeSets: () => Promise<Readonly<{ get: (projectId: string, id: string) => Promise<Pick<ChangeSetRecord, 'state' | 'headCommit'> | undefined> }>>, projectId: string, source: HandoffSource, commit: string): Promise<boolean> {
	if (!('changeSetId' in source)) return true
	try {
		const record = await (await changeSets()).get(projectId, source.changeSetId)
		return record?.state === 'open' && record.headCommit === commit
	}
	catch { return false }
}
