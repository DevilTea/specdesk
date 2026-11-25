import { defineEventHandler } from 'h3'

import { syncChangeSetForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => syncChangeSetForHttp(event))
