import { defineEventHandler } from 'h3'

import { openImpactThreadForHttp } from '../../../../../../src/server/reviews-http'

export default defineEventHandler(event => openImpactThreadForHttp(event))
