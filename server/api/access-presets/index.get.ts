import { defineEventHandler, setResponseStatus } from 'h3'

import { denyUnlessProjectAllows } from '../../../src/server/access/http'
import { readAccessPresetsForHttp } from '../../../src/server/access-presets-http'
import { requestSession } from '../../../src/server/request-session'

export default defineEventHandler(async (event) => {
	const stateRefused = denyUnlessProjectAllows(event, 'readAccessPresets')
	if (stateRefused) return stateRefused
	const result = await readAccessPresetsForHttp(await requestSession(event))
	setResponseStatus(event, result.status)
	return result.body
})
