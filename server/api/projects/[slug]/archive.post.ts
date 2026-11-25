import { defineEventHandler } from 'h3'

import { archiveProjectForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => archiveProjectForHttp(event))
