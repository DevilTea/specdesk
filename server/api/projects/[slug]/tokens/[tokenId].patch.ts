import { defineEventHandler } from 'h3'

import { updateTokenForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => updateTokenForHttp(event))
