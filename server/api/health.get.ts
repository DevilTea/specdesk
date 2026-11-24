import { defineEventHandler, setResponseHeader, setResponseStatus } from 'h3'

import { platformDatabaseReadiness } from '../../src/platform/database/runtime'
import { healthReport } from '../../src/server/health'

export default defineEventHandler((event) => {
	const report = healthReport(platformDatabaseReadiness())
	setResponseStatus(event, report.statusCode)
	if (report.statusCode === 503) setResponseHeader(event, 'retry-after', 1)
	return report.body
})
