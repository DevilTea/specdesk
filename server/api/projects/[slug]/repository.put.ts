import { defineEventHandler } from 'h3'

import { configureRepositoryForHttp } from '../../../../src/server/repository-http'

export default defineEventHandler(event => configureRepositoryForHttp(event))
