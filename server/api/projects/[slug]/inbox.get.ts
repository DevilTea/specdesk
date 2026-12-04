import { defineEventHandler } from 'h3'

import { listInboxForHttp } from '../../../../src/server/inbox-http'

export default defineEventHandler(event => listInboxForHttp(event))
