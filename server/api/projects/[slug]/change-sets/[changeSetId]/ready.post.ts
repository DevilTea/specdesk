import { defineEventHandler } from 'h3'

import { markChangeSetReadyForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => markChangeSetReadyForHttp(event))
