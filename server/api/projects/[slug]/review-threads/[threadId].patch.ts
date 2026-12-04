import { defineEventHandler } from 'h3'

import { setReviewThreadBlockingForHttp } from '../../../../../src/server/reviews-http'

export default defineEventHandler(event => setReviewThreadBlockingForHttp(event))
