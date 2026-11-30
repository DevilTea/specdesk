import { defineEventHandler } from 'h3'

import { mergeChangeSetForHttp } from '../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => mergeChangeSetForHttp(event))
