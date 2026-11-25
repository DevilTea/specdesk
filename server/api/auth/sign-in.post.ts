import { defineEventHandler } from 'h3'
import { signInForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => signInForHttp(event))
