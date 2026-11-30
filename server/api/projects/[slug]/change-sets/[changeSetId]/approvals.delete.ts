import { defineEventHandler } from 'h3'

import { withdrawApprovalForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => withdrawApprovalForHttp(event))
