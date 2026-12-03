import { defineEventHandler } from 'h3'

import { getAssetForHttp } from '../../../../../../../src/server/assets-http'

export default defineEventHandler(event => getAssetForHttp(event))
