import { defineEventHandler } from 'h3'

import { confirmHostKeysForHttp } from '../../../../../../src/server/repository-http'

export default defineEventHandler(event => confirmHostKeysForHttp(event))
