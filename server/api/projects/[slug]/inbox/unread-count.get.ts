import { defineEventHandler } from 'h3'

import { inboxUnreadCountForHttp } from '../../../../../src/server/inbox-http'

export default defineEventHandler(event => inboxUnreadCountForHttp(event))
