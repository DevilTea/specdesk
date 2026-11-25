import { defineEventHandler } from 'h3'

import { renameChangeSetForHttp } from '../../../../../src/server/change-sets-http'

export default defineEventHandler(event => renameChangeSetForHttp(event))
