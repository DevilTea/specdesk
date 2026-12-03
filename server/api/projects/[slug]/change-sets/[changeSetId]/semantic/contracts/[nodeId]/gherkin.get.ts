import { defineEventHandler } from 'h3'

import { exportGherkinForHttp } from '../../../../../../../../../src/server/semantic-http'

export default defineEventHandler(event => exportGherkinForHttp(event, 'contract'))
