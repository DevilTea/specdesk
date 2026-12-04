import { defineEventHandler } from 'h3'

import { removeReviewMessageForHttp } from '../../../../../../../src/server/reviews-http'

export default defineEventHandler(event => removeReviewMessageForHttp(event))
