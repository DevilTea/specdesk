import { defineEventHandler } from 'h3'

import { editReviewDecisionForHttp } from '../../../../../../src/server/reviews-http'

export default defineEventHandler(event => editReviewDecisionForHttp(event))
