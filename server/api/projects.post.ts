import { defineEventHandler } from 'h3'

import { createProjectForHttp } from '../../src/server/projects-http'

export default defineEventHandler(event => createProjectForHttp(event))
