import { defineEventHandler } from 'h3'

import { dismissMergeClaimForHttp } from '../../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => dismissMergeClaimForHttp(event))
