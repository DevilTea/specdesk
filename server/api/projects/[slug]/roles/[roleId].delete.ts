import { defineEventHandler } from 'h3'

import { deleteRoleForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => deleteRoleForHttp(event))
