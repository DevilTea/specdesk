import { defineEventHandler } from 'h3'

import { listTokensForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => listTokensForHttp(event))
