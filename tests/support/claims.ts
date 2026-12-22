import { claimInSlice } from '../../src/platform/semantic/claim-job'
import { ClaimRunError, setClaimExecutor, type ClaimControl } from '../../src/platform/semantic/claim-runner'
import type { ClaimJob } from '../../src/platform/semantic/claim-slice'

/**
 * 由測試決定何時算完的假 worker（D499）：每個主張停在這裡，直到 {@link HeldClaims.release}；`dies` 答 true 的馬上死掉（沒有結果）。裝上時清空所有的結果。
 * 用完一定要 `useSlicedClaims()` 還原。
 */
export type HeldClaims = Readonly<{
	/** 停著等放行的主張，照開始的順序。 */
	waiting: () => readonly ClaimJob[]
	/** 開始算過的每一個（包括死掉和停掉的）。 */
	started: readonly ClaimJob[]
	/** 不再需要而停掉的。 */
	aborted: readonly ClaimJob[]
	/** 放行現在停著、符合條件的；預設全部。 */
	release: (which?: (job: ClaimJob) => boolean) => void
	/** 之後的也不再停。 */
	open: () => void
}>

export function holdClaims(options: Readonly<{ dies?: (job: ClaimJob) => boolean; open?: boolean; startsLater?: boolean }> = {}): HeldClaims {
	const held = new Map<ClaimJob, () => void>()
	const started: ClaimJob[] = []
	const aborted: ClaimJob[] = []
	let open = options.open === true
	setClaimExecutor((job: ClaimJob, control?: ClaimControl) => new Promise<unknown>((resolve, reject) => {
		started.push(job)
		if (options.startsLater !== true) control?.started()
		if (options.dies?.(job)) return reject(new ClaimRunError('the check worker stopped'))
		const compute = () => { void claimInSlice(job).then(resolve, reject) }
		if (open) return compute()
		held.set(job, compute)
		control?.signal.addEventListener('abort', () => {
			if (!held.delete(job)) return
			aborted.push(job)
			reject(new ClaimRunError('not needed any more'))
		})
	}))
	const release = (which: (job: ClaimJob) => boolean = () => true) => {
		for (const [job, compute] of [...held]) {
			if (!which(job)) continue
			held.delete(job)
			compute()
		}
	}
	return { waiting: () => [...held.keys()], started, aborted, release, open: () => { open = true; release() } }
}

/** 主張讀到的內容裡有 `text`（名稱、數值）。 */
export const reads = (text: string) => (job: ClaimJob) => JSON.stringify(job.resources).includes(text)
