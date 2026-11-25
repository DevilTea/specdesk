import { defineEventHandler } from 'h3'
import { createAccountForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => createAccountForHttp(event))
