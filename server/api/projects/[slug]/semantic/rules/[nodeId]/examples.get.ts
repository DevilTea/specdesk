import { defineEventHandler } from 'h3'

import { getSemanticViewRuleExamplesForHttp } from '../../../../../../../src/server/semantic-views-http'

export default defineEventHandler(event => getSemanticViewRuleExamplesForHttp(event))
