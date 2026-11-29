import { defineEventHandler } from 'h3'

import { listChangeSetsForHttp } from '../../../../src/server/change-sets-http'

export default defineEventHandler(event => listChangeSetsForHttp(event))
