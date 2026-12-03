import { defineEventHandler } from 'h3'

import { listReviewThreadsForHttp } from '../../../../src/server/reviews-http'

export default defineEventHandler(event => listReviewThreadsForHttp(event))
