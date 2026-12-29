import { jest } from '@jest/globals'
import { DEFAULT_CONNECTION_CONFIG } from '../../Defaults'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { makeMessagesSocket } from '../../Socket/messages-send'
import type { AuthenticationState, GroupMetadata, SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { makeEventBuffer } from '../../Utils/event-buffer'
import logger from '../../Utils/logger'
import { makeMutex } from '../../Utils/make-mutex'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren } from '../../WABinary'
import type { USyncQuery } from '../../WAUSync'

const userJid = '10000000002:1@s.whatsapp.net'
const contactJid = '10000000001@s.whatsapp.net'
const groupJid = '120363000000000001@g.us'
const newsletterJid = '120363000000000002@newsletter'
const silentLogger = logger.child({ test: 'dispatch' }, { level: 'silent' })

/** Keeps each key as text, so that nothing the socket changes in memory reaches the store unless it is written. */
const createKeyStore = () => {
	const rows = new Map<string, string>()
	const store: SignalKeyStore = {
		get: async (type, ids) =>
			Object.fromEntries(
				ids.flatMap(id => {
					const row = rows.get(`${type}.${id}`)
					return row === undefined ? [] : [[id, JSON.parse(row, reviveBytes)]]
				})
			),
		set: async (data: SignalDataSet) => {
			for (const [type, values] of Object.entries(data)) {
				for (const [id, value] of Object.entries(values ?? {})) {
					if (value === null) rows.delete(`${type}.${id}`)
					else rows.set(`${type}.${id}`, JSON.stringify(value))
				}
			}
		}
	}
	return { rows, store }
}

const reviveBytes = (_key: string, value: unknown) =>
	typeof value === 'object' && value !== null && 'type' in value && value.type === 'Buffer' && 'data' in value
		? Buffer.from(value.data as number[])
		: value

const createSocketStub = () => {
	const { rows, store } = createKeyStore()
	const keys = addTransactionCapability(store, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const authState: AuthenticationState = { creds: initAuthCreds(), keys }
	authState.creds.me = { id: userJid, name: 'Test sender' }
	const signalRepository = makeLibSignalRepository(authState, silentLogger)
	jest.spyOn(signalRepository.lidMapping, 'getLIDForPN').mockResolvedValue(null)
	jest.spyOn(signalRepository, 'validateSession').mockResolvedValue({ exists: true })
	// Like the real cipher, an encryption advances the session of the device it is for.
	jest.spyOn(signalRepository, 'encryptMessage').mockImplementation(async ({ jid, data }) => {
		const { [jid]: session } = await keys.get('session', [jid])
		await keys.set({ session: { [jid]: Buffer.from([(session?.[0] ?? 0) + 1]) } })
		return { type: 'msg', ciphertext: data }
	})
	return {
		rows,
		authState,
		signalRepository,
		ev: makeEventBuffer(silentLogger),
		user: authState.creds.me,
		messageMutex: makeMutex(),
		sendNode: jest.fn<(node: BinaryNode) => Promise<void>>(async () => {}),
		query: jest.fn<(node: BinaryNode) => Promise<BinaryNode>>(async () => {
			throw new Error('Unexpected query')
		}),
		upsertMessage: jest.fn(async () => {}),
		fetchPrivacySettings: async () => ({}),
		groupMetadata: jest.fn<(jid: string) => Promise<GroupMetadata>>(async jid => ({
			id: jid,
			owner: undefined,
			subject: 'Fixture',
			addressingMode: undefined,
			participants: [{ id: contactJid }]
		})),
		groupToggleEphemeral: jest.fn(),
		registerSocketEndHandler: jest.fn<(handler: () => void) => void>(),
		serverProps: { privacyTokenOn1to1: false, lidTrustedTokenIssueToLid: false },
		executeUSyncQuery: jest.fn(async (query: USyncQuery) => ({
			list: query.users.map(user => ({ id: user.id!, devices: { deviceList: [{ id: 0 }] } }))
		}))
	}
}

let stub: ReturnType<typeof createSocketStub>
await jest.unstable_mockModule('../../Socket/newsletter', () => ({ makeNewsletterSocket: () => stub }))
const { makeMessagesSocket: createMessagesSocket } = await import('../../Socket/messages-send')
let socket: ReturnType<typeof makeMessagesSocket>

beforeEach(() => {
	stub = createSocketStub()
	socket = createMessagesSocket({
		...DEFAULT_CONNECTION_CONFIG,
		auth: stub.authState,
		logger: silentLogger,
		enableRecentMessageCache: false,
		emitOwnEvents: false
	})
})

afterEach(() => {
	for (const [handler] of stub.registerSocketEndHandler.mock.calls) handler()
	stub.signalRepository.close?.()
	jest.restoreAllMocks()
})

describe.each([
	['private', contactJid],
	['group', groupJid]
])('onDispatch in a %s chat', (_chat, jid) => {
	it('is called once, right before the only write', async () => {
		const steps: string[] = []
		stub.sendNode.mockImplementation(async () => {
			steps.push('write')
		})
		await socket.sendMessage(
			jid,
			{ text: 'Hello' },
			{
				onDispatch: () => {
					steps.push('dispatch')
					void Promise.resolve().then(() => steps.push('next tick'))
				}
			}
		)
		expect(steps).toEqual(['dispatch', 'write', 'next tick'])
	})

	it('is not called when a device lookup fails', async () => {
		const failure = new Error('Device lookup failed')
		stub.executeUSyncQuery.mockRejectedValueOnce(failure)
		const onDispatch = jest.fn()
		await expect(socket.sendMessage(jid, { text: 'Hello' }, { onDispatch })).rejects.toBe(failure)
		expect(onDispatch).not.toHaveBeenCalled()
		expect(stub.sendNode).not.toHaveBeenCalled()
	})

	it('is not called when a session lookup fails', async () => {
		const failure = new Error('Session lookup failed')
		jest.mocked(stub.signalRepository.validateSession).mockResolvedValue({ exists: false })
		jest.spyOn(stub.signalRepository.lidMapping, 'getLIDsForPNs').mockResolvedValue([])
		stub.query.mockRejectedValueOnce(failure)
		const onDispatch = jest.fn()
		await expect(socket.sendMessage(jid, { text: 'Hello' }, { onDispatch })).rejects.toBe(failure)
		expect(onDispatch).not.toHaveBeenCalled()
		expect(stub.sendNode).not.toHaveBeenCalled()
	})

	it('is not called when the encryption fails', async () => {
		jest.mocked(stub.signalRepository.encryptMessage).mockRejectedValue(new Error('Encryption failed'))
		const onDispatch = jest.fn()
		await expect(socket.sendMessage(jid, { text: 'Hello' }, { onDispatch })).rejects.toThrow('All encryptions failed')
		expect(onDispatch).not.toHaveBeenCalled()
		expect(stub.sendNode).not.toHaveBeenCalled()
	})

	it('was already called when the write fails', async () => {
		const failure = new Error('Write failed')
		stub.sendNode.mockRejectedValueOnce(failure)
		const onDispatch = jest.fn()
		await expect(socket.sendMessage(jid, { text: 'Hello' }, { onDispatch })).rejects.toBe(failure)
		expect(onDispatch).toHaveBeenCalledTimes(1)
		expect(stub.sendNode).toHaveBeenCalledTimes(1)
	})

	it('stops the send when it throws, keeps no key change of it, and the next send goes out as a first one', async () => {
		const cancelled = new Error('Cancelled')
		const before = new Map(stub.rows)
		await expect(
			socket.sendMessage(
				jid,
				{ text: 'Never sent' },
				{
					onDispatch: () => {
						throw cancelled
					}
				}
			)
		).rejects.toBe(cancelled)
		expect(stub.signalRepository.encryptMessage).toHaveBeenCalled()
		expect(stub.sendNode).not.toHaveBeenCalled()
		expect(stub.rows).toEqual(before)

		await socket.sendMessage(jid, { text: 'Sent' })
		expect(stub.sendNode).toHaveBeenCalledTimes(1)
		const participants = getBinaryNodeChild(stub.sendNode.mock.calls[0]![0], 'participants')
		// In a group this is the sender key, which the recipients still need: they never got the cancelled one.
		expect(getBinaryNodeChildren(participants, 'to').length).toBeGreaterThan(0)
		const sessions = [...stub.rows].filter(([key]) => key.startsWith('session.'))
		expect(sessions.length).toBeGreaterThan(0)
		for (const [, session] of sessions) expect(JSON.parse(session, reviveBytes)).toEqual(Buffer.from([1]))
	})

	it('sends as before without it', async () => {
		await socket.sendMessage(jid, { text: 'Hello' })
		expect(stub.sendNode).toHaveBeenCalledTimes(1)
	})
})

it('calls onDispatch before a newsletter message too', async () => {
	const cancelled = new Error('Cancelled')
	const onDispatch = jest.fn(() => {
		throw cancelled
	})
	await expect(socket.relayMessage(newsletterJid, { conversation: 'Hello' }, { onDispatch })).rejects.toBe(cancelled)
	expect(onDispatch).toHaveBeenCalledTimes(1)
	expect(stub.sendNode).not.toHaveBeenCalled()
})
