import { defineEventHandler } from 'h3'

import { getRepositoryForHttp } from '../../../../src/server/repository-http'

export default defineEventHandler(event => getRepositoryForHttp(event))
