import { defineEventHandler } from 'h3'

import { restoreChangeSetBackupForHttp } from '../../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => restoreChangeSetBackupForHttp(event))
