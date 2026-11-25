import { defineEventHandler } from 'h3'

import { addMemberForHttp } from '../../../../src/server/projects-http'

export default defineEventHandler(event => addMemberForHttp(event))
