import { defineEventHandler } from 'h3'

import { startMergeWaitForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => startMergeWaitForHttp(event))
