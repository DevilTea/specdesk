import code from '#claim-worker'
import { setClaimExecutor } from '../../src/platform/semantic/claim-runner'
import { createClaimPool } from '../../src/server/checks/claim-pool'
import { onServerShutdown } from '../../src/server/shutdown'

/** 主張的證明和抽樣在 worker thread 算（D499，`src/server/checks/claim-pool.ts`）。關閉時停掉 worker，還沒算完的主張沒有結果。 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	const pool = createClaimPool(code)
	setClaimExecutor(pool.execute)
	onServerShutdown('the check worker', async () => {
		setClaimExecutor(undefined)
		await pool.close()
	})
})
