import { defineEventHandler } from 'h3'
import { providersForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => providersForHttp(event))
