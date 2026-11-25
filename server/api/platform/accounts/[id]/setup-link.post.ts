import { defineEventHandler } from 'h3'
import { regenerateSetupLinkForHttp } from '../../../../../src/server/accounts-http'

export default defineEventHandler(event => regenerateSetupLinkForHttp(event))
