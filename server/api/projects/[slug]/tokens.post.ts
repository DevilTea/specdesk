import { defineEventHandler } from 'h3'

import { createTokenForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => createTokenForHttp(event))
