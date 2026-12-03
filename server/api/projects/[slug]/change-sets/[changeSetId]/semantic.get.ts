import { defineEventHandler } from 'h3'

import { getSemanticOutlineForHttp } from '../../../../../../src/server/semantic-http'

export default defineEventHandler(event => getSemanticOutlineForHttp(event))
