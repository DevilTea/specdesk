import { defineEventHandler } from 'h3'

import { listAssetsForHttp } from '../../../../../../src/server/assets-http'

export default defineEventHandler(event => listAssetsForHttp(event))
