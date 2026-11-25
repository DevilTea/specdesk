import { defineEventHandler } from 'h3'

import { createRoleForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => createRoleForHttp(event))
