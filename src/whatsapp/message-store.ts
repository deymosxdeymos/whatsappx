/**
 * WhatsApp message store - local cache for message history
 * 
 * WhatsApp has limited history access, so we cache messages locally.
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

  getMessage(chatId: string, messageId: string): WhatsAppMessage | undefined {
    const msgs = this.messages.get(chatId) || []
    return msgs.find(m => m.id === messageId)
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
          const converted = (messages as any[]).map(m => ({
            ...m,
            timestamp: new Date(m.timestamp)
          }))
          this.messages.set(chatId, converted)
        }
        console.log(`📦 Loaded ${this.messages.size} chat histories from cache`)
      } catch (e) {
        console.warn('Failed to load message cache:', e)
      }
    }
  }

  private persistToDisk(): void {
    const filePath = join(this.persistPath, 'messages.json')
    mkdirSync(dirname(filePath), { recursive: true })
    const data = Object.fromEntries(this.messages)
    writeFileSync(filePath, JSON.stringify(data, null, 2))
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
