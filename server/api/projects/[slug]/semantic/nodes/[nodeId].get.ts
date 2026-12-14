import { defineEventHandler } from 'h3'

import { getSemanticViewNodeForHttp } from '../../../../../../src/server/semantic-views-http'

export default defineEventHandler(event => getSemanticViewNodeForHttp(event))
