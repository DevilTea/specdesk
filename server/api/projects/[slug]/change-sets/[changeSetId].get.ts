import { defineEventHandler } from 'h3'

import { getChangeSetForHttp } from '../../../../../src/server/change-sets-http'

export default defineEventHandler(event => getChangeSetForHttp(event))
