import { defineEventHandler } from 'h3'
import { accountDeactivationImpactForHttp } from '../../../../../src/server/accounts-http'

export default defineEventHandler(event => accountDeactivationImpactForHttp(event))
