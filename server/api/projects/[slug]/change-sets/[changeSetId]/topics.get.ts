import { defineEventHandler } from 'h3'

import { listTopicsForHttp } from '../../../../../../src/server/topics-http'

export default defineEventHandler(event => listTopicsForHttp(event))
