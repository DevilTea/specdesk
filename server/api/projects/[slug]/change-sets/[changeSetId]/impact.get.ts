import { defineEventHandler } from 'h3'

import { getChangeSetImpactForHttp } from '../../../../../../src/server/semantic-http'

export default defineEventHandler(event => getChangeSetImpactForHttp(event))
