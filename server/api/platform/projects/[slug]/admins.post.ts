import { defineEventHandler } from 'h3'

import { assignProjectAdminForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => assignProjectAdminForHttp(event))
