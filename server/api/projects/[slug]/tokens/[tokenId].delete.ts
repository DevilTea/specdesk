import { defineEventHandler } from 'h3'

import { revokeTokenForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => revokeTokenForHttp(event))
