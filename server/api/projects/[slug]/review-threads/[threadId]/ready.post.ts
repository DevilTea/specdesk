import { defineEventHandler } from 'h3'

import { transitionReviewThreadForHttp } from '../../../../../../src/server/reviews-http'

const handle = transitionReviewThreadForHttp('ready')

export default defineEventHandler(event => handle(event))
