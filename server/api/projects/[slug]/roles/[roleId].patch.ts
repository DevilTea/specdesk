import { defineEventHandler } from 'h3'

import { updateRoleForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => updateRoleForHttp(event))
