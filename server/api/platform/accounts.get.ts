import { defineEventHandler } from 'h3'
import { listAccountsForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => listAccountsForHttp(event))
