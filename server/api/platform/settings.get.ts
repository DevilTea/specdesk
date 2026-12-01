import { defineEventHandler } from 'h3'
import { platformSettingsForHttp } from '../../../src/server/accounts-http'

export default defineEventHandler(event => platformSettingsForHttp(event))
