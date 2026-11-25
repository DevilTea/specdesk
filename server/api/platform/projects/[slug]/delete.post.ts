import { defineEventHandler } from 'h3'

import { deleteProjectForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => deleteProjectForHttp(event))
