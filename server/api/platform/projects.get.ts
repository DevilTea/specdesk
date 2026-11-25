import { defineEventHandler } from 'h3'

import { listPlatformProjectsForHttp } from '../../../src/server/projects-http'

export default defineEventHandler(event => listPlatformProjectsForHttp(event))
