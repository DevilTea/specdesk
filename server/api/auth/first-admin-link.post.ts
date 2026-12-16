import { defineEventHandler } from 'h3'
import { inspectFirstAdminLinkForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => inspectFirstAdminLinkForHttp(event))
