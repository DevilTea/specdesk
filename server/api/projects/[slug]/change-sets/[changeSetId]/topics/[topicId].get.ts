import { defineEventHandler } from 'h3'

import { getTopicForHttp } from '../../../../../../../src/server/topics-http'

export default defineEventHandler(event => getTopicForHttp(event))
