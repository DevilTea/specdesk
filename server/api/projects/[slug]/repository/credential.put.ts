import { defineEventHandler } from 'h3'

import { setRepositoryCredentialForHttp } from '../../../../../src/server/repository-http'

export default defineEventHandler(event => setRepositoryCredentialForHttp(event))
