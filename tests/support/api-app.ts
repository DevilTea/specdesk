import { readdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, type EventHandler, toNodeListener } from 'h3'

import { createAccessGuardHandler } from '../../src/server/access/http'
import { createLoopbackGuardHandler } from '../../src/server/loopback-guard'

const SERVER = join(import.meta.dirname, '..', '..', 'server')
const listed = (directory: string) => readdirSync(join(SERVER, directory), { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts')).map(file => `${directory}/${file}`)

/** `server/api/projects/**` 和 `server/routes/**` 的全部路由，掛在同一個行程的伺服器上（路徑和方法照檔名，和 Nitro 相同），加上登入。產品的程式要用 `vi.mock` 換掉時用它，不用打包後的伺服器。 */
export async function startApiApp(): Promise<Readonly<{ origin: string; close: () => Promise<void> }>> {
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	// 沒有參數的先掛，`backups` 才不會被當成一個 ID。
	const files = [...listed('api/projects'), 'api/projects.get.ts', 'api/projects.post.ts', 'api/auth/sign-in.post.ts', ...listed('routes/projects')]
	for (const file of files.sort((left, right) => left.split('[').length - right.split('[').length)) {
		const [, path, method] = /^(?:routes\/)?(.*?)(?:\.(get|post|put|patch|delete|head))?\.ts$/u.exec(file)!
		const at = `/${path!.replace(/\/index$/u, '').replace(/\[([^\]]+)\]/gu, ':$1')}`
		const { default: handler } = await import(join(SERVER, file)) as { default: EventHandler }
		if (method) router[method as 'get'](at, handler)
		else router.use(at, handler)
	}
	app.use(router)
	const server: Server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((resolve) => { server.close(() => resolve()) }) }
}
