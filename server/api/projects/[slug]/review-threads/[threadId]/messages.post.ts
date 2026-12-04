import { defineEventHandler } from 'h3'

import { replyReviewThreadForHttp } from '../../../../../../src/server/reviews-http'

export default defineEventHandler(event => replyReviewThreadForHttp(event))
