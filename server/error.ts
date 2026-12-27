import { sendPersistenceBusyError } from '../src/server/persistence-busy'
import { sendRuntimeClosedError } from '../src/server/runtime-closed'

/**
 * First Nitro error handler (registered in nuxt.config ahead of Nuxt's own): `persistence.busy`
 * becomes a retryable 503, and so does a read interrupted by the shutdown of the server
 * (`project.runtime_closed`, D544); any other error falls through to the next handler unchanged.
 */
export default defineNitroErrorHandler((error, event) => sendPersistenceBusyError(error, event) ?? sendRuntimeClosedError(error, event))
