import { defineEventHandler } from 'h3'

import { projectAuditForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => projectAuditForHttp(event))
