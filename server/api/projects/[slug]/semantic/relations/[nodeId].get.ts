import { defineEventHandler } from 'h3'

import { getSemanticViewRelationsForHttp } from '../../../../../../src/server/semantic-views-http'

export default defineEventHandler(event => getSemanticViewRelationsForHttp(event))
