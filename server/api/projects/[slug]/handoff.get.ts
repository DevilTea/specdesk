import { defineEventHandler } from 'h3'

import { getHandoffForHttp } from '../../../../src/server/handoff-http'

export default defineEventHandler(event => getHandoffForHttp(event))
