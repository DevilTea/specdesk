import { defineEventHandler } from 'h3'

import { listMembersForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => listMembersForHttp(event))
