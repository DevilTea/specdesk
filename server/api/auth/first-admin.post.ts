import { defineEventHandler } from 'h3'
import { createFirstAdminForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => createFirstAdminForHttp(event))
