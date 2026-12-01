import { defineEventHandler } from 'h3'
import { readSessionForHttp } from '../../src/server/accounts-http'

export default defineEventHandler(event => readSessionForHttp(event))
