import { defineEventHandler } from 'h3'

import { verifyRepositoryForHttp } from '../../../../../src/server/repository-http'

export default defineEventHandler(event => verifyRepositoryForHttp(event))
