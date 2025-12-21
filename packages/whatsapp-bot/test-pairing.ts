import { makeWASocket, useMultiFileAuthState, Browsers, fetchLatestBaileysVersion, DisconnectReason } from '@whiskeysockets/baileys'
import { Boom } from '@hapi/boom'
import P from 'pino'

const phoneNumber = process.env.WHATSAPP_PHONE_NUMBER

async function main() {
  const { state, saveCreds } = await useMultiFileAuthState('./cache/whatsapp-session')
  const { version } = await fetchLatestBaileysVersion()
  
  console.log('Version:', version)
  console.log('Phone:', phoneNumber)
  console.log('Registered:', state.creds.registered)
  
  const logger = P({ level: 'trace' })
  
  const sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.macOS('Chrome'),
    logger: logger as any,
    connectTimeoutMs: 120000,
  })
  
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update
    console.log('Update:', connection, 'qr:', !!qr)
    
    if (connection === 'close') {
      const err = lastDisconnect?.error as Boom
      console.log('Close reason:', err?.output?.statusCode, err?.message)
    }
    
    if (qr && phoneNumber && !state.creds.registered) {
      console.log('Requesting pairing code...')
      try {
        const code = await sock.requestPairingCode(phoneNumber)
        console.log('\n========================================')
        console.log('PAIRING CODE:', code)
        console.log('========================================\n')
      } catch(e: any) {
        console.error('Pairing error:', e.message)
      }
    }
    
    if (connection === 'open') {
      console.log('Connected as:', sock.user?.id)
    }
  })
  
  sock.ev.on('creds.update', saveCreds)
}

main()
