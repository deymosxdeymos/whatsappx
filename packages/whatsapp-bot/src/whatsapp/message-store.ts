/**
 * WhatsApp message store - local cache for message history
 * 
 * WhatsApp has limited history access, so we cache messages locally.
 * 
 * SECURITY NOTE: Messages are stored in plaintext on disk.
 * Ensure appropriate filesystem permissions.
 */

import { WhatsAppMessage } from './types.js'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'

export class MessageStore {
  private messages = new Map<string, WhatsAppMessage[]>()  // chatId → messages
  private maxPerChat: number
  private persistPath: string
  private dirty = false
  private saveTimeout: NodeJS.Timeout | null = null

  constructor(maxPerChat: number, persistPath: string) {
    this.maxPerChat = maxPerChat
    this.persistPath = persistPath
    this.loadFromDisk()
  }

  add(message: WhatsAppMessage): void {
    const chatMessages = this.messages.get(message.chatId) || []
    
    // Check for duplicate
    if (chatMessages.some(m => m.id === message.id)) {
      return
    }
    
    chatMessages.push(message)

    // Sort by timestamp
    chatMessages.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())

    // Trim to max size
    if (chatMessages.length > this.maxPerChat) {
      chatMessages.splice(0, chatMessages.length - this.maxPerChat)
    }

    this.messages.set(message.chatId, chatMessages)
    this.scheduleSave()
  }

  getMessages(chatId: string, limit?: number): WhatsAppMessage[] {
    const msgs = this.messages.get(chatId) || []
    if (limit && msgs.length > limit) {
      return msgs.slice(-limit)
    }
    return [...msgs]  // Return copy
  }

  /**
   * Get all messages across all chats
   * Used for seeding bot message IDs on startup
   */
  getAllMessages(): Map<string, WhatsAppMessage[]> {
    return this.messages
  }

  getMessage(chatId: string, messageId: string): WhatsAppMessage | undefined {
    const msgs = this.messages.get(chatId) || []
    return msgs.find(m => m.id === messageId)
  }

  /**
   * Get raw message content for Baileys getMessage callback
   * Required for message decryption and poll updates
   */
  getRawMessage(chatId: string, messageId: string): unknown | undefined {
    const msg = this.getMessage(chatId, messageId)
    return msg?.rawMessage
  }

  deleteMessage(chatId: string, messageId: string): boolean {
    const msgs = this.messages.get(chatId)
    if (!msgs) return false
    
    const idx = msgs.findIndex(m => m.id === messageId)
    if (idx === -1) return false
    
    msgs.splice(idx, 1)
    this.scheduleSave()
    return true
  }

  private scheduleSave(): void {
    this.dirty = true
    if (this.saveTimeout) return
    
    // Debounce saves
    this.saveTimeout = setTimeout(() => {
      this.saveTimeout = null
      if (this.dirty) {
        this.persistToDisk()
        this.dirty = false
      }
    }, 1000)
  }

  private loadFromDisk(): void {
    const filePath = join(this.persistPath, 'messages.json')
    if (existsSync(filePath)) {
      try {
        const data = JSON.parse(readFileSync(filePath, 'utf-8'))
        for (const [chatId, messages] of Object.entries(data)) {
          // Convert date strings back to Date objects
          const converted = (messages as unknown[]).map(m => {
            const msg = m as Record<string, unknown>
            const rawMessage = msg.rawMessage ? this.restoreBuffers(msg.rawMessage) : undefined
            // Handle backward compatibility: senderPhone may not exist in old cache
            const sender = msg.sender as string || ''
            const senderPhone = msg.senderPhone as string || this.extractPhoneFromJid(sender)
            return {
              ...msg,
              rawMessage,
              senderPhone,
              timestamp: new Date(msg.timestamp as string)
            } as WhatsAppMessage
          })
          this.messages.set(chatId, converted)
        }
        console.log(`Loaded ${this.messages.size} chat histories from cache`)
      } catch (e) {
        console.warn('Failed to load message cache:', e)
        // Continue with empty cache
      }
    }
  }

  private extractPhoneFromJid(jid: string): string {
    // Extract phone number from JID like "1234567890@s.whatsapp.net" or "1234567890:1@s.whatsapp.net"
    const match = jid.match(/^(\d+)/)
    return match ? match[1] : ''
  }

  private persistToDisk(): void {
    const filePath = join(this.persistPath, 'messages.json')
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const data = Object.fromEntries(this.messages)
      writeFileSync(filePath, JSON.stringify(data, null, 2))
    } catch (e) {
      // Log but don't crash - cache loss is acceptable
      console.warn('Failed to persist message cache:', e)
    }
  }

  private restoreBuffers(value: unknown): unknown {
    if (Buffer.isBuffer(value)) {
      return value
    }

    if (Array.isArray(value)) {
      return value.map(item => this.restoreBuffers(item))
    }

    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>
      if (record.type === 'Buffer' && Array.isArray(record.data)) {
        return Buffer.from(record.data as number[])
      }

      const restored: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(record)) {
        restored[key] = this.restoreBuffers(child)
      }
      return restored
    }

    return value
  }

  flush(): void {
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout)
      this.saveTimeout = null
    }
    if (this.dirty) {
      this.persistToDisk()
      this.dirty = false
    }
  }
}
