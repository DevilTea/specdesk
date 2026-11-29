import { defineEventHandler } from 'h3'

import { changeSetConflictsForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => changeSetConflictsForHttp(event))
