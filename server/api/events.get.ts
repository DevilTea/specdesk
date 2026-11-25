import { defineEventHandler } from 'h3'

import { denyUnlessProjectAllows } from '../../src/server/access/http'
import { transitionalProject } from '../../src/server/runtime'

/** The change-event stream (Clause 01a114ec-e839-7b11-957c-41c88b692e12); see `src/server/event-stream.ts`. */
export default defineEventHandler(async (event) => {
	// 專案不存在或已刪除時（P0-06）端點消失，不開 runtime。
	const stateRefused = denyUnlessProjectAllows(event, 'subscribeEvents')
	if (stateRefused) return stateRefused
	return (await transitionalProject()).eventStreams.serve(event)
})
