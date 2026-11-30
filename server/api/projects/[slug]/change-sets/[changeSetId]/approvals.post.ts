import { defineEventHandler } from 'h3'

import { approveChangeSetForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => approveChangeSetForHttp(event))
