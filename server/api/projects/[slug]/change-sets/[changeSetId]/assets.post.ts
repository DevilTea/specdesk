import { defineEventHandler } from 'h3'

import { uploadAssetForHttp } from '../../../../../../src/server/assets-http'

export default defineEventHandler(event => uploadAssetForHttp(event))
