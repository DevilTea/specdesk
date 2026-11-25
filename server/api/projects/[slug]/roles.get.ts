import { defineEventHandler } from 'h3'

import { listRolesForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => listRolesForHttp(event))
