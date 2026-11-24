import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// Fail fast if a worker ever runs without the private SPECDESK_HOME from the global setup.
const configured = process.env.SPECDESK_HOME
if (!configured || resolve(configured) === resolve(join(homedir(), '.specdesk')))
	throw new Error('Tests must run with a temporary SPECDESK_HOME (see tests/support/global-setup.ts); refusing to touch ~/.specdesk.')
