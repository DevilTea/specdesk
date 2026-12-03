import { defineEventHandler } from 'h3'

import { getSemanticNodeForHttp } from '../../../../../../../../src/server/semantic-http'

export default defineEventHandler(event => getSemanticNodeForHttp(event))
