import { defineEventHandler } from 'h3'

import { listMemberTokensForHttp } from '../../../../../../src/server/projects-http'

export default defineEventHandler(event => listMemberTokensForHttp(event))
