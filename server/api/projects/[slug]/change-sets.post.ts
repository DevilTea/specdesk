import { defineEventHandler } from 'h3'

import { openChangeSetForHttp } from '../../../../src/server/change-sets-http'

export default defineEventHandler(event => openChangeSetForHttp(event))
