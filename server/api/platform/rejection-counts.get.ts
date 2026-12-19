import { defineEventHandler } from 'h3'
import { rejectionCountsForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => rejectionCountsForHttp(event))
