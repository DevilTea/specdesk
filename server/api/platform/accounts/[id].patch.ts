import { defineEventHandler } from 'h3'
import { updateAccountForHttp } from '../../../../src/server/accounts-http'

export default defineEventHandler(event => updateAccountForHttp(event))
