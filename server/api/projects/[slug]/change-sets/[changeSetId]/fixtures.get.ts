import { defineEventHandler } from 'h3'

import { listFixturesForHttp } from '../../../../../../src/server/fixtures-http'

export default defineEventHandler(event => listFixturesForHttp(event))
