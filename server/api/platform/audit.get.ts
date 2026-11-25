import { defineEventHandler } from 'h3'
import { listAuditForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => listAuditForHttp(event))
