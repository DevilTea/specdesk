import { defineEventHandler } from 'h3'

import { retargetChangeSetForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => retargetChangeSetForHttp(event))
