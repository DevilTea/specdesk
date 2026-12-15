import { defineEventHandler } from 'h3'

import { getFixtureForHttp } from '../../../../../../../src/server/fixtures-http'

export default defineEventHandler(event => getFixtureForHttp(event))
