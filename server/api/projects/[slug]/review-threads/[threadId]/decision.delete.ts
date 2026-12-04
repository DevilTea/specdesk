import { defineEventHandler } from 'h3'

import { removeReviewDecisionForHttp } from '../../../../../../src/server/reviews-http'

export default defineEventHandler(event => removeReviewDecisionForHttp(event))
