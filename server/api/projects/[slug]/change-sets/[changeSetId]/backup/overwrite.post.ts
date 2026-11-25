import { defineEventHandler } from 'h3'

import { rebackupChangeSetForHttp } from '../../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => rebackupChangeSetForHttp(event))
