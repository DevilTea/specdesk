import { defineEventHandler } from 'h3'
import { inspectSetupLinkForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => inspectSetupLinkForHttp(event))
