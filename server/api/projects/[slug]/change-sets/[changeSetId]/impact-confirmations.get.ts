import { defineEventHandler } from 'h3'

import { getImpactConfirmationsForHttp } from '../../../../../../src/server/reviews-http'

export default defineEventHandler(event => getImpactConfirmationsForHttp(event))
