import { defineEventHandler } from 'h3'

import { getHandoffNodeForHttp } from '../../../../../src/server/handoff-http'

export default defineEventHandler(event => getHandoffNodeForHttp(event))
