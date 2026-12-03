import { defineEventHandler } from 'h3'

import { transitionReviewThreadForHttp } from '../../../../../../src/server/reviews-http'

const handle = transitionReviewThreadForHttp('resolve')

export default defineEventHandler(event => handle(event))
