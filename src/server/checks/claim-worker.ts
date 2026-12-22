import { parentPort } from 'node:worker_threads'

import { executeClaim, holdsContent } from '../../platform/semantic/claim-job'
import type { ClaimReply, ClaimRequest } from './claim-pool'

/**
 * 執行主張的 worker thread 的進入點（D499）。建置時由 esbuild 打包成一段程式（`bundle-claim-worker.mjs`），`claim-pool.ts` 用它開 worker。一次算一個主張，
 * 只用訊息裡的內容（同樣的內容剛傳過時不再傳，用留著的），不讀檔案、資料庫和環境變數。
 */
const port = parentPort
if (!port) throw new Error('The claim worker runs in a worker thread.')
port.on('message', async ({ id, job }: ClaimRequest) => {
	let reply: ClaimReply
	try { reply = job.resources === undefined && !holdsContent(job.content) ? { id, missing: true } : { id, value: await executeClaim({ ...job, resources: job.resources ?? [] }) } }
	catch (error) { reply = { id, error: error instanceof Error ? error.message : String(error) } }
	port.postMessage(reply)
})
