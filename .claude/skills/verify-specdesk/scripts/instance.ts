import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

import { createAccountWithCli, startAcceptanceServer } from '../../../../tests/support/acceptance-server'
import { createTestDatabase } from '../../../../tests/support/database'
import isolateEnvironment from '../../../../tests/support/global-setup'

export type InstanceAccount = Readonly<{ id: string; username: string; password: string }>
export type InstanceState = Readonly<{ origin: string; dataDirectory: string; accounts: Readonly<{ admin: InstanceAccount; reviewer: InstanceAccount }> }>

const [stateDirectory, evidenceDirectory] = process.argv.slice(2) as [string, string]

const removeEnvironment = isolateEnvironment()
const database = await createTestDatabase('sqlite')
const server = await startAcceptanceServer(database)

let stopping = false
async function stop(): Promise<void> {
	if (stopping) return
	stopping = true
	await server.close()
	writeFileSync(join(evidenceDirectory, 'server.log'), server.output())
	await database.dispose()
	removeEnvironment()
	process.exit(0)
}
process.on('SIGTERM', () => void stop())
process.on('SIGINT', () => void stop())

async function account(username: string, admin: boolean): Promise<InstanceAccount> {
	const created = await createAccountWithCli(server, username, { admin })
	return { id: created.id, username, password: `${username} acceptance passphrase` }
}

const state: InstanceState = {
	origin: server.origin,
	dataDirectory: server.dataDirectory,
	accounts: { admin: await account('verify-admin', true), reviewer: await account('verify-reviewer', false) },
}
writeFileSync(join(stateDirectory, 'instance.json'), JSON.stringify(state, null, '\t'), { mode: 0o600 })
setInterval(() => {}, 60_000)
