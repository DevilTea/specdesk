import { defineEventHandler } from 'h3'

import { changeSetApprovalsForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => changeSetApprovalsForHttp(event))
