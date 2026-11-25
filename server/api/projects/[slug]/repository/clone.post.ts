import { defineEventHandler } from 'h3'

import { cloneRepositoryForHttp } from '../../../../../src/server/repository-http'

export default defineEventHandler(event => cloneRepositoryForHttp(event))
