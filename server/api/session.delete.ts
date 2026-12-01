import { defineEventHandler } from 'h3'
import { signOutForHttp } from '../../src/server/accounts-http'

export default defineEventHandler(event => signOutForHttp(event))
