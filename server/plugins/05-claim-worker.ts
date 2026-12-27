import code from '#claim-worker'
import { setClaimExecutor } from '../../src/platform/semantic/claim-runner'
import { createClaimPool } from '../../src/server/checks/claim-pool'
import { onServerShutdown, onServerStopping } from '../../src/server/shutdown'

/** 主張的證明和抽樣在 worker thread 算（D499，`src/server/checks/claim-pool.ts`）。關閉時停掉 worker，還沒算完的主張沒有結果。 */
export default defineNitroPlugin(() => {
	if (import.meta.prerender) return
	const pool = createClaimPool(code)
	setClaimExecutor(pool.execute)
	// 關閉之後不拿掉：拿掉的話，還在處理的請求會改在主執行緒上算證明，擋住關閉；留著的話，之後的主張都馬上是「沒有結果」。
	// 收到停止訊號就停：一個證明可能要算好幾秒，等它的請求會拖住關閉。
	onServerStopping('the check worker', () => { void pool.close() })
	onServerShutdown('the check worker', () => pool.close())
})
