import { defineEventHandler } from 'h3'

import { getAssetContentForHttp } from '../../../../../../../../src/server/assets-http'

export default defineEventHandler(event => getAssetContentForHttp(event))
