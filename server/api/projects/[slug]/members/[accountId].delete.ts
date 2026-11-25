import { defineEventHandler } from 'h3'

import { removeMemberForHttp } from '../../../../../src/server/projects-http'

export default defineEventHandler(event => removeMemberForHttp(event))
