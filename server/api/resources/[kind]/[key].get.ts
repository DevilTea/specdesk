import { defineEventHandler, getRouterParam, setResponseStatus } from 'h3'

import { denyUnlessAllowed } from '../../../../src/server/access/http'
import { requestSession } from '../../../../src/server/request-session'
import { readPointResourceForHttp } from '../../../../src/server/point-resource'

export default defineEventHandler(async (event) => {
	// 沒有 workspace.read 的登入者（例如還不是名冊成員的平台帳號，P0-05）得到 403 auth.scope_denied，不是 500。
	const denied = denyUnlessAllowed(event, 'readPointResource')
	if (denied) return denied
	const kind = getRouterParam(event, 'kind', { decode: true }) ?? ''
	const key = getRouterParam(event, 'key', { decode: true }) ?? ''
	const result = await readPointResourceForHttp(await requestSession(event), kind, key)
	setResponseStatus(event, result.status)
	return result.body
})
