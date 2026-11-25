import { defineEventHandler, readBody, setResponseStatus } from 'h3'

import { denyUnlessProjectAllows } from '../../../src/server/access/http'
import { updateAccessPresetsForHttp } from '../../../src/server/access-presets-http'
import { requestSession } from '../../../src/server/request-session'

export default defineEventHandler(async (event) => {
	// 專案的狀態（P0-06，29 §8）先擋：例如封存中的專案是唯讀的。
	const stateRefused = denyUnlessProjectAllows(event, 'updateAccessPresets')
	if (stateRefused) return stateRefused
	const body = await readBody(event)
	const result = await updateAccessPresetsForHttp(await requestSession(event), body)
	setResponseStatus(event, result.status)
	return result.body
})
