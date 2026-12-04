import { defineEventHandler } from 'h3'

import { markInboxForHttp } from '../../../../../src/server/inbox-http'

export default defineEventHandler(event => markInboxForHttp(event))
