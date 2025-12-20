/**
 * WhatsApp authentication handler
 */

import {
  makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  WASocket,
  ConnectionState,
  Browsers,
  WAMessageContent,
  WAMessageKey,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import P from 'pino'

export interface AuthCallbacks {
  onConnected: (botJid: string) => void  // Full JID like 12345@s.whatsapp.net
  onDisconnected: (reason: string, shouldReconnect: boolean) => void
  onQRCode: (qr: string) => void
}

export interface AuthOptions {
  /** Callback to retrieve stored messages for decryption */
  getMessage?: (key: WAMessageKey) => Promise<WAMessageContent | undefined>
  /** Enable full history sync (requires desktop browser emulation) */
  syncFullHistory?: boolean
}

export async function createAuthenticatedSocket(
  sessionPath: string,
  callbacks: AuthCallbacks,
  options: AuthOptions = {}
): Promise<WASocket> {
  let state, saveCreds
  try {
    const authResult = await useMultiFileAuthState(sessionPath)
    state = authResult.state
    saveCreds = authResult.saveCreds
  } catch (e) {
    throw new Error(`Failed to load WhatsApp session from ${sessionPath}: ${e}`)
  }

  let version: [number, number, number]
  try {
    const versionResult = await fetchLatestBaileysVersion()
    version = versionResult.version
  } catch (e) {
    console.warn('Failed to fetch latest Baileys version, using default:', e)
    version = [2, 3000, 1015901307]  // Fallback version
  }

  // Create a silent logger for baileys internals
  const logger = P({ level: 'silent' }) as unknown as Parameters<typeof makeWASocket>[0]['logger']

  const socket = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger!),
    },
    logger,
    printQRInTerminal: true,
    // Desktop browser emulation for full history sync
    browser: options.syncFullHistory ? Browsers.macOS('Desktop') : Browsers.ubuntu('Chrome'),
    // Enable full history sync
    syncFullHistory: options.syncFullHistory ?? true,
    // Required for message decryption and poll updates
    getMessage: options.getMessage,
    // Connection stability
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: undefined,
    keepAliveIntervalMs: 30_000,
    // Don't mark as online immediately (preserves phone notifications)
    markOnlineOnConnect: false,
  })

  // Handle connection updates
  socket.ev.on('connection.update', (update: Partial<ConnectionState>) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      callbacks.onQRCode(qr)
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut

      if (statusCode === DisconnectReason.loggedOut) {
        callbacks.onDisconnected('Logged out. Delete session folder and restart to re-scan QR.', false)
      } else {
        const reason = (lastDisconnect?.error as Error)?.message || 'Unknown error'
        callbacks.onDisconnected(`Connection closed: ${reason}`, shouldReconnect)
      }
    }

    if (connection === 'open') {
      // Extract proper JID - socket.user.id format varies:
      // - "12345:67@s.whatsapp.net" (with device suffix)
      // - "12345@s.whatsapp.net" (without device suffix)
      const rawId = socket.user?.id || 'unknown@s.whatsapp.net'
      
      // Normalize to phone@s.whatsapp.net format
      let botJid: string
      if (rawId.includes(':')) {
        // Has device suffix like "12345:67@s.whatsapp.net" -> "12345@s.whatsapp.net"
        const phone = rawId.split(':')[0]
        botJid = `${phone}@s.whatsapp.net`
      } else if (rawId.includes('@')) {
        // Already proper format
        botJid = rawId
      } else {
        // Just phone number
        botJid = `${rawId}@s.whatsapp.net`
      }
      
      callbacks.onConnected(botJid)
    }
  })

  // Save credentials on update
  socket.ev.on('creds.update', saveCreds)

  return socket
}
