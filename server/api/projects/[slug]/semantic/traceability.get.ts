import { defineEventHandler } from 'h3'

import { getSemanticViewTraceabilityForHttp } from '../../../../../src/server/semantic-views-http'

export default defineEventHandler(event => getSemanticViewTraceabilityForHttp(event))
