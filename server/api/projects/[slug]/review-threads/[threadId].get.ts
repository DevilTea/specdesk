import { defineEventHandler } from 'h3'

import { getReviewThreadForHttp } from '../../../../../src/server/reviews-http'

export default defineEventHandler(event => getReviewThreadForHttp(event))
