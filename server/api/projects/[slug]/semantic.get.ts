import { defineEventHandler } from 'h3'

import { getSemanticViewOutlineForHttp } from '../../../../src/server/semantic-views-http'

export default defineEventHandler(event => getSemanticViewOutlineForHttp(event))
