import { defineEventHandler } from 'h3'

import { restoreAssetForHttp } from '../../../../../../../../src/server/assets-http'

export default defineEventHandler(event => restoreAssetForHttp(event))
