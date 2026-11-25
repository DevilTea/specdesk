import { defineEventHandler } from 'h3'
import { setPasswordForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => setPasswordForHttp(event))
