import { defineEventHandler } from 'h3'

import { getProjectForHttp } from '../../../src/server/projects-http'

export default defineEventHandler(event => getProjectForHttp(event))
