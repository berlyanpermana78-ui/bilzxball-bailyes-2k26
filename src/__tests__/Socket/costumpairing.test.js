import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import {
	createCostumPairing,
	validatePairingAlias,
	validatePairingPhoneNumber,
	withCostumPairing
} from '../../Socket/costumpairing.js'

const mockWsSend = jest.fn((_data, cb) => {
	if (typeof cb === 'function') {
		cb()
	}
})

jest.unstable_mockModule('../../Socket/Client/websocket', () => {
	class MockWebSocketClient extends EventEmitter {
		constructor() {
			super()
			this.isOpen = true
			this.isClosing = false
			this.isClosed = false
			this.isConnecting = false
			this.connect = jest.fn(async () => undefined)
			this.close = jest.fn(async () => {
				this.isOpen = false
				this.isClosed = true
			})
			this.send = mockWsSend
		}
	}

	return { WebSocketClient: MockWebSocketClient }
})

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

const CROCKFORD_8_CHAR_REGEX = /^[123456789ABCDEFGHJKLMNPQRSTVWXYZ]{8}$/

describe('costumpairing API', () => {
	beforeEach(() => {
		mockWsSend.mockClear()
	})

	describe('validatePairingPhoneNumber', () => {
		it('accepts valid international digits-only phone numbers', () => {
			expect(validatePairingPhoneNumber('6281234567890')).toBe('6281234567890')
			expect(validatePairingPhoneNumber('14155552671')).toBe('14155552671')
			expect(validatePairingPhoneNumber('  628987654321  ')).toBe('628987654321')
		})

		it('rejects non-string, empty, or malformed phone numbers', () => {
			expect(() => validatePairingPhoneNumber('')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('   ')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber(/** @type {any} */ (null))).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber(/** @type {any} */ (undefined))).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber(/** @type {any} */ (6281234567890))).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('+6281234567890')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('628-1234-5678')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('628 1234 5678')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('081234567890')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('628xxxxxxxxxx')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('6281234567890@s.whatsapp.net')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('628123')).toThrow(/phoneNumber/i)
			expect(() => validatePairingPhoneNumber('6281234567890123')).toThrow(/phoneNumber/i)
		})
	})

	describe('validatePairingAlias', () => {
		it('accepts valid developer alias labels and trims outer whitespace', () => {
			expect(validatePairingAlias('BOT1-233Y')).toBe('BOT1-233Y')
			expect(validatePairingAlias('  BOT_MAIN:01  ')).toBe('BOT_MAIN:01')
			expect(validatePairingAlias('Customer Support #2')).toBe('Customer Support #2')
		})

		it('rejects missing, non-string, empty, control-char, or overly long aliases', () => {
			expect(() => validatePairingAlias('')).toThrow(/alias/i)
			expect(() => validatePairingAlias('   ')).toThrow(/alias/i)
			expect(() => validatePairingAlias(/** @type {any} */ (undefined))).toThrow(/alias/i)
			expect(() => validatePairingAlias(/** @type {any} */ (null))).toThrow(/alias/i)
			expect(() => validatePairingAlias(/** @type {any} */ (12345))).toThrow(/alias/i)
			expect(() => validatePairingAlias('---')).toThrow(/alias/i)
			expect(() => validatePairingAlias('BOT1\n233Y')).toThrow(/alias/i)
			expect(() => validatePairingAlias('BOT1\x00233Y')).toThrow(/alias/i)
			expect(() => validatePairingAlias('A'.repeat(65))).toThrow(/alias/i)
		})
	})

	describe('createCostumPairing & withCostumPairing wrapper', () => {
		it('delegates strictly to upstream requestPairingCode(phoneNumber) without passing alias as pairing code', async () => {
			const requestPairingCode = jest.fn(async () => 'ABCD1234')
			const debug = jest.fn()
			const mockSock = withCostumPairing({
				requestPairingCode,
				authState: { creds: { registered: false } },
				logger: { debug }
			})

			const result = await mockSock.costumpairing('6281234567890', 'BOT1-233Y')

			expect(requestPairingCode).toHaveBeenCalledTimes(1)
			expect(requestPairingCode).toHaveBeenCalledWith('6281234567890')
			expect(requestPairingCode.mock.calls[0]?.length).toBe(1)
			expect(result).toEqual({
				code: 'ABCD1234',
				alias: 'BOT1-233Y',
				phoneNumber: '6281234567890'
			})
			expect(result.code).not.toBe(result.alias)
			expect(debug).toHaveBeenCalledWith(
				{ alias: 'BOT1-233Y', phoneNumber: '6281234567890' },
				'generated official pairing code with custom developer alias'
			)
		})

		it('blocks pairing request when session is already registered', async () => {
			const requestPairingCode = jest.fn(async () => 'ABCD1234')
			const costumpairing = createCostumPairing({
				requestPairingCode,
				authState: { creds: { registered: true } }
			})

			await expect(costumpairing('6281234567890', 'BOT1-233Y')).rejects.toThrow(/already registered/i)
			expect(requestPairingCode).not.toHaveBeenCalled()
		})

		it('fails fast on invalid inputs before invoking upstream requestPairingCode', async () => {
			const requestPairingCode = jest.fn(async () => 'ABCD1234')
			const costumpairing = createCostumPairing({
				requestPairingCode,
				authState: { creds: { registered: false } }
			})

			await expect(costumpairing('+6281234567890', 'BOT1-233Y')).rejects.toThrow(/phoneNumber/i)
			await expect(costumpairing('6281234567890', '')).rejects.toThrow(/alias/i)
			expect(requestPairingCode).not.toHaveBeenCalled()
		})

		it('throws if socket does not expose requestPairingCode', () => {
			expect(() => createCostumPairing(/** @type {any} */ ({}))).toThrow(/requestPairingCode/i)
		})
	})

	describe('makeWASocket end-to-end integration', () => {
		it('generates an official 8-char Crockford pairing code while preserving QR, auth, and connection lifecycle', async () => {
			const { state, clear } = await makeSession()

			const sock = makeWASocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state
			})

			expect(typeof sock.costumpairing).toBe('function')
			expect(typeof sock.requestPairingCode).toBe('function')

			const credsUpdateListener = jest.fn()
			const connectionUpdateListener = jest.fn()
			sock.ev.on('creds.update', credsUpdateListener)
			sock.ev.on('connection.update', connectionUpdateListener)

			// Verify QR connection updates remain completely unaffected
			sock.ev.emit('connection.update', { qr: 'mock-qr-string' })
			await new Promise(resolve => setTimeout(resolve, 20))
			expect(connectionUpdateListener).toHaveBeenCalledWith(expect.objectContaining({ qr: 'mock-qr-string' }))

			// Request official pairing code with developer alias
			const result = await sock.costumpairing('6281234567890', 'BOT1-233Y')

			expect(result.phoneNumber).toBe('6281234567890')
			expect(result.alias).toBe('BOT1-233Y')
			expect(result.code).toMatch(CROCKFORD_8_CHAR_REGEX)
			expect(result.code).not.toBe(result.alias)

			// Auth state stores official WhatsApp pairing code, never the custom alias
			expect(sock.authState.creds.pairingCode).toBe(result.code)
			expect(sock.authState.creds.me?.id).toBe('6281234567890@s.whatsapp.net')
			expect(credsUpdateListener).toHaveBeenCalled()
			expect(mockWsSend).toHaveBeenCalled()

			await sock.end(new Error('Test completed'))
			await clear()
		})
	})
})
