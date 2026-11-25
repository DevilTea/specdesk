import { defineEventHandler } from 'h3'

import { setMemberForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => setMemberForHttp(event))
