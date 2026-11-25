import { defineEventHandler } from 'h3'

import { listMyProjectsForHttp } from '../../src/server/projects-http'

export default defineEventHandler(event => listMyProjectsForHttp(event))
