/**
 * WhatsApp authentication handler
 */

import baileys from '@whiskeysockets/baileys'
const { makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } = baileys
import type { WASocket } from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'

export interface AuthCallbacks {
  onConnected: (phoneNumber: string) => void
  onDisconnected: (reason: string, shouldReconnect: boolean) => void
  onQRCode: (qr: string) => void
}

export async function createAuthenticatedSocket(
  sessionPath: string,
  callbacks: AuthCallbacks
): Promise<WASocket> {
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath)
  const { version } = await fetchLatestBaileysVersion()

  const socket = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: true,  // Show QR in terminal
    // Improve connection stability
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: undefined,
    keepAliveIntervalMs: 30_000,
  })

  // Handle connection updates
  socket.ev.on('connection.update', (update) => {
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
      const phoneNumber = socket.user?.id?.split(':')[0] || 'unknown'
      callbacks.onConnected(phoneNumber)
    }
  })

  // Save credentials on update
  socket.ev.on('creds.update', saveCreds)

  return socket
}
