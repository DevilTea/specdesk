import { defineEventHandler } from 'h3'

import { cancelMergeWaitForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => cancelMergeWaitForHttp(event))
