import { defineEventHandler } from 'h3'

import { openReviewThreadForHttp } from '../../../../src/server/reviews-http'

export default defineEventHandler(event => openReviewThreadForHttp(event))
