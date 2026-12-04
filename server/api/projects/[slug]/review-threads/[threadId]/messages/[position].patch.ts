import { defineEventHandler } from 'h3'

import { editReviewMessageForHttp } from '../../../../../../../src/server/reviews-http'

export default defineEventHandler(event => editReviewMessageForHttp(event))
