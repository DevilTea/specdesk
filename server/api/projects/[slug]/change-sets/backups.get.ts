import { defineEventHandler } from 'h3'

import { listChangeSetBackupsForHttp } from '../../../../../src/server/change-sets-http'

export default defineEventHandler(event => listChangeSetBackupsForHttp(event))
