import { defineEventHandler } from 'h3'

import { unarchiveProjectForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => unarchiveProjectForHttp(event))
