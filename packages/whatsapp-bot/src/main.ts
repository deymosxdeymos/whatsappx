/**
 * WhatsApp Bot - Standalone entry point
 * 
 * This is a minimal standalone WhatsApp bot that can be used independently
 * or integrated with the Chapter3 framework.
 */

import { EventQueue } from './event-queue.js'
import { WhatsAppConnector } from './connector.js'

async function main() {
  const configPath = process.env.CONFIG_PATH || './config'
  const queue = new EventQueue()
  const connector = new WhatsAppConnector(queue, configPath)

  console.log('Starting WhatsApp bot...')
  await connector.start()

  // Wait for connection
  let attempts = 0
  const maxAttempts = 120 // 2 minutes for QR scan
  
  while (!connector.getBotUserId() && attempts < maxAttempts) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    attempts++
  }

  const botUserId = connector.getBotUserId()
  if (!botUserId) {
    throw new Error('Failed to connect to WhatsApp - QR code not scanned in time')
  }

  console.log(`WhatsApp bot connected as +${botUserId}`)

  // Simple message loop
  const processMessages = async () => {
    while (true) {
      const batch = queue.pollBatch()
      
      for (const event of batch) {
        if (event.type === 'message') {
          const data = event.data as {
            content: string
            mentions?: Set<string>
          }
          
          // Check if bot is mentioned
          const mentionsBot = data.mentions?.has(botUserId)
          
          if (mentionsBot) {
            console.log(`Received mention in ${event.channelId}: ${data.content}`)
            
            // Echo back for testing
            await connector.sendMessage(
              event.channelId,
              `Received: ${data.content}`,
              (event.data as { id: string }).id
            )
          }
        }
      }
      
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }

  // Handle shutdown
  const shutdown = async (signal: string) => {
    console.log(`Shutting down (${signal})...`)
    await connector.close()
    process.exit(0)
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  await processMessages()
}

main().catch((error) => {
  console.error('Fatal error:', error)
  process.exit(1)
})
