import { defineEventHandler } from 'h3'

import { searchSemanticNodesForHttp } from '../../../../../../../src/server/semantic-http'

export default defineEventHandler(event => searchSemanticNodesForHttp(event))
