import { defineEventHandler } from 'h3'

import { scanHostKeysForHttp } from '../../../../../../src/server/repository-http'

export default defineEventHandler(event => scanHostKeysForHttp(event))
