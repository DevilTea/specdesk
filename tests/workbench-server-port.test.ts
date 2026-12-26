import { createServer } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { freePort, startWorkbenchServer } from './support/workbench-server'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

it('picks ports outside the ranges the system hands out by itself', async () => {
	for (let count = 0; count < 20; count++) {
		const port = await freePort()
		expect(port).toBeGreaterThanOrEqual(20_000)
		expect(port).toBeLessThan(32_768)
	}
})

it('says the port is taken when another server answers on it, instead of signing in there', async () => {
	// 別的伺服器：健康檢查會過，登入一律拒絕（並行的測試伺服器占到同一個 port 的樣子）。
	let signIns = 0
	const other = createServer((request, response) => {
		if (request.url === '/api/health') return void response.end('{"status":"ok"}')
		signIns += 1
		response.writeHead(401).end('{}')
	})
	const port = await freePort()
	await new Promise<void>(resolve => other.listen(port, '127.0.0.1', resolve))
	cleanup.push(() => new Promise(resolve => other.close(() => resolve())))
	await expect(startWorkbenchServer({ port })).rejects.toThrow(/exited before becoming ready[\s\S]*EADDRINUSE/u)
	expect(signIns).toBe(0)
}, 60_000)
