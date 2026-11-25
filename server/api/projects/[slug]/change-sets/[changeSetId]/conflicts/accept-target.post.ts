import { defineEventHandler } from 'h3'

import { acceptTargetForHttp } from '../../../../../../../src/server/change-sets-http'

export default defineEventHandler(event => acceptTargetForHttp(event))
