/**
 * WhatsApp Connector
 * 
 * Implements the same interface as DiscordConnector so it can be used
 * with AgentLoop.
 */

import { WASocket, proto } from '@whiskeysockets/baileys'
import { EventQueue } from '../agent/event-queue.js'
import { Event } from '../types.js'
import {
  WhatsAppConfig,
  WhatsAppMessage,
  WhatsAppDiscordMessage,
  WhatsAppContext,
} from './types.js'
import { createAuthenticatedSocket } from './auth.js'
import { MessageStore } from './message-store.js'
import { parseJid, sanitizeForWhatsApp, sanitizeChatIdForFilename, isGroupMessage } from './utils.js'
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { parse as parseYaml } from 'yaml'

export interface FetchContextParams {
  channelId: string  // chatId
  depth: number
  targetMessageId?: string
  firstMessageId?: string
  authorized_roles?: string[]
  pinnedConfigs?: string[]
}

export class WhatsAppConnector {
  private socket: WASocket | null = null
  private phoneNumber: string | null = null
  private messageStore: MessageStore
  private typingTimers = new Map<string, NodeJS.Timeout>()
  private config: WhatsAppConfig
  private configPath: string
  private reconnectAttempts = 0
  private maxReconnectAttempts = 5

  constructor(
    private queue: EventQueue,
    configPath: string
  ) {
    this.configPath = configPath
    this.config = this.loadConfig()
    this.messageStore = new MessageStore(
      this.config.messageCache.maxMessagesPerChat,
      this.config.messageCache.persistPath
    )
  }

  private loadConfig(): WhatsAppConfig {
    const configFile = join(this.configPath, 'whatsapp.yaml')
    if (!existsSync(configFile)) {
      // Create default config
      const defaultConfig: WhatsAppConfig = {
        session: {
          path: './cache/whatsapp-session'
        },
        messageCache: {
          maxMessagesPerChat: 100,
          persistPath: './cache/whatsapp-messages'
        },
        chatWhitelist: [],
        rateLimiting: {
          minDelayMs: 500,
          typingDurationMs: 5000
        }
      }
      mkdirSync(this.configPath, { recursive: true })
      writeFileSync(configFile, parseYaml(JSON.stringify(defaultConfig)))
      console.log(`📝 Created default WhatsApp config at ${configFile}`)
      return defaultConfig
    }
    return parseYaml(readFileSync(configFile, 'utf-8'))
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  async start(): Promise<void> {
    console.log('🟢 Starting WhatsApp connector...')
    await this.connect()
  }

  private async connect(): Promise<void> {
    this.socket = await createAuthenticatedSocket(
      this.config.session.path,
      {
        onConnected: (phone) => {
          this.phoneNumber = phone
          this.reconnectAttempts = 0
          console.log(`✅ WhatsApp connected as +${phone}`)
        },
        onDisconnected: async (reason, shouldReconnect) => {
          console.warn(`⚠️ WhatsApp disconnected: ${reason}`)
          if (shouldReconnect && this.reconnectAttempts < this.maxReconnectAttempts) {
            this.reconnectAttempts++
            const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000)
            console.log(`🔄 Reconnecting in ${delay / 1000}s (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})...`)
            await this.delay(delay)
            await this.connect()
          }
        },
        onQRCode: (_qr) => {
          console.log('\n📱 Scan the QR code above with WhatsApp\n')
        }
      }
    )

    this.setupEventHandlers()
  }

  async close(): Promise<void> {
    console.log('🔴 Stopping WhatsApp connector...')
    this.messageStore.flush()
    if (this.socket) {
      this.socket.end(undefined)
      this.socket = null
    }
  }

  // ============================================================================
  // Identity
  // ============================================================================

  getBotUserId(): string | undefined {
    return this.phoneNumber ?? undefined
  }

  getBotUsername(): string | undefined {
    return this.phoneNumber ?? undefined
  }

  // ============================================================================
  // Event Handlers
  // ============================================================================

  private setupEventHandlers(): void {
    if (!this.socket) return

    // Handle incoming messages
    this.socket.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return

      for (const msg of messages) {
        await this.handleIncomingMessage(msg)
      }
    })

    // Handle message updates (edits, reactions)
    this.socket.ev.on('messages.update', async (updates) => {
      for (const update of updates) {
        if (update.update.reactions) {
          // Handle reaction update
          const chatId = update.key.remoteJid
          if (!chatId) continue
          
          const event: Event = {
            type: 'reaction',
            channelId: chatId,
            guildId: chatId,
            data: {
              messageId: update.key.id,
              reactions: update.update.reactions
            },
            timestamp: new Date()
          }
          this.queue.push(event)
        }
      }
    })
  }

  private async handleIncomingMessage(msg: proto.IWebMessageInfo): Promise<void> {
    if (!msg.key.remoteJid || !msg.message) return

    const chatId = msg.key.remoteJid

    // Skip status broadcasts
    if (chatId === 'status@broadcast') return

    // Check whitelist
    if (this.config.chatWhitelist?.length) {
      if (!this.config.chatWhitelist.includes(chatId)) {
        return
      }
    }

    // Extract text content
    const content = this.extractTextContent(msg.message)
    
    // Get sender info
    const senderJid = msg.key.participant || msg.key.remoteJid!
    const isFromMe = msg.key.fromMe || false

    // Convert to our message format
    const waMessage: WhatsAppMessage = {
      id: msg.key.id!,
      chatId,
      sender: senderJid,
      senderName: msg.pushName || parseJid(senderJid).phone,
      content: content || '',
      timestamp: new Date((msg.messageTimestamp as number) * 1000),
      isFromMe,
      quotedMessageId: msg.message?.extendedTextMessage?.contextInfo?.stanzaId ?? undefined,
    }

    // Store message (including our own for context)
    this.messageStore.add(waMessage)

    // Don't push events for our own messages
    if (isFromMe) return

    // Skip empty messages
    if (!content) return

    // Push event to queue
    const event: Event = {
      type: 'message',
      channelId: chatId,
      guildId: chatId,
      data: {
        messageId: msg.key.id,
        content,
        author: waMessage.sender,
        authorName: waMessage.senderName,
      },
      timestamp: waMessage.timestamp,
    }

    this.queue.push(event)
  }

  private extractTextContent(message: proto.IMessage): string | null {
    return (
      message.conversation ||
      message.extendedTextMessage?.text ||
      message.imageMessage?.caption ||
      message.videoMessage?.caption ||
      null
    )
  }

  // ============================================================================
  // Context Fetching
  // ============================================================================

  async fetchContext(params: FetchContextParams): Promise<WhatsAppContext> {
    const messages = this.messageStore.getMessages(params.channelId, params.depth)

    // Convert to Discord-compatible format
    const discordMessages: WhatsAppDiscordMessage[] = messages.map(m => ({
      id: m.id,
      channelId: m.chatId,
      guildId: m.chatId,
      author: {
        id: m.sender,
        username: parseJid(m.sender).phone,
        displayName: m.senderName,
        bot: m.isFromMe,  // Treat our own messages as "bot"
      },
      content: m.content,
      timestamp: m.timestamp,
      attachments: [],  // TODO: Handle media
      reactions: [],
      mentions: this.extractMentions(m.content),
      referencedMessage: m.quotedMessageId,
    }))

    // Load file-based config
    const configs = await this.fetchPinnedConfigs(params.channelId)

    return {
      messages: discordMessages,
      pinnedConfigs: params.pinnedConfigs || configs,
      images: [],  // TODO: Implement image caching
      documents: [],
      guildId: params.channelId,
    }
  }

  async fetchPinnedConfigs(channelId: string): Promise<string[]> {
    // WhatsApp: Load from file instead of pinned messages
    const safeChatId = sanitizeChatIdForFilename(channelId)
    const configFile = join(this.configPath, 'chats', `${safeChatId}.yaml`)

    if (existsSync(configFile)) {
      return [readFileSync(configFile, 'utf-8')]
    }

    return []
  }

  private extractMentions(content: string): string[] {
    // WhatsApp mentions are @phone_number
    const matches = content.match(/@(\d+)/g) || []
    return matches.map(m => m.slice(1) + '@s.whatsapp.net')
  }

  // ============================================================================
  // Messaging
  // ============================================================================

  async sendMessage(
    channelId: string,
    content: string,
    replyToMessageId?: string
  ): Promise<string[]> {
    if (!this.socket) throw new Error('WhatsApp not connected')

    // Rate limiting
    await this.delay(this.config.rateLimiting.minDelayMs)

    // Sanitize content
    const sanitized = sanitizeForWhatsApp(content)

    // Split long messages
    const chunks = this.splitMessage(sanitized, 4000)
    const messageIds: string[] = []

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!
      
      const result = await this.socket.sendMessage(channelId, {
        text: chunk,
        ...(replyToMessageId && i === 0 && {
          quoted: await this.getQuotedMessage(channelId, replyToMessageId)
        })
      })

      if (result?.key?.id) {
        messageIds.push(result.key.id)
        
        // Store our own message
        const waMessage: WhatsAppMessage = {
          id: result.key.id,
          chatId: channelId,
          sender: (this.phoneNumber || 'unknown') + '@s.whatsapp.net',
          senderName: 'Bot',
          content: chunk,
          timestamp: new Date(),
          isFromMe: true,
        }
        this.messageStore.add(waMessage)
      }

      // Small delay between chunks
      if (chunks.length > 1 && i < chunks.length - 1) {
        await this.delay(300)
      }
    }

    return messageIds
  }

  async sendMessageWithAttachment(
    channelId: string,
    content: string,
    attachment: { data: Buffer; filename: string; contentType: string },
    replyToMessageId?: string
  ): Promise<string[]> {
    if (!this.socket) throw new Error('WhatsApp not connected')

    await this.delay(this.config.rateLimiting.minDelayMs)

    // Determine media type
    const isImage = attachment.contentType.startsWith('image/')
    const isVideo = attachment.contentType.startsWith('video/')
    const isAudio = attachment.contentType.startsWith('audio/')

    let messageContent: any = {
      caption: content || undefined,
    }

    if (isImage) {
      messageContent.image = attachment.data
    } else if (isVideo) {
      messageContent.video = attachment.data
    } else if (isAudio) {
      messageContent.audio = attachment.data
    } else {
      messageContent.document = attachment.data
      messageContent.fileName = attachment.filename
      messageContent.mimetype = attachment.contentType
    }

    if (replyToMessageId) {
      messageContent.quoted = await this.getQuotedMessage(channelId, replyToMessageId)
    }

    const result = await this.socket.sendMessage(channelId, messageContent)
    return result?.key?.id ? [result.key.id] : []
  }

  async sendWebhook(channelId: string, content: string, username: string): Promise<void> {
    // WhatsApp doesn't have webhooks, just send as regular message with prefix
    await this.sendMessage(channelId, `*${username}*: ${content}`)
  }

  private async getQuotedMessage(chatId: string, messageId: string): Promise<any> {
    const msg = this.messageStore.getMessage(chatId, messageId)
    if (!msg) return undefined

    return {
      key: {
        remoteJid: chatId,
        id: messageId,
        fromMe: msg.isFromMe,
      },
      message: {
        conversation: msg.content
      }
    }
  }

  private splitMessage(content: string, maxLength: number): string[] {
    if (content.length <= maxLength) return [content]

    const chunks: string[] = []
    let remaining = content

    while (remaining.length > 0) {
      if (remaining.length <= maxLength) {
        chunks.push(remaining)
        break
      }

      // Find good split point
      let splitAt = remaining.lastIndexOf('\n', maxLength)
      if (splitAt < maxLength / 2) {
        splitAt = remaining.lastIndexOf(' ', maxLength)
      }
      if (splitAt < maxLength / 2) {
        splitAt = maxLength
      }

      chunks.push(remaining.slice(0, splitAt))
      remaining = remaining.slice(splitAt).trimStart()
    }

    return chunks
  }

  // ============================================================================
  // Typing Indicators
  // ============================================================================

  async startTyping(channelId: string): Promise<void> {
    if (!this.socket) return

    this.stopTyping(channelId)

    try {
      await this.socket.sendPresenceUpdate('composing', channelId)

      const timer = setTimeout(() => {
        this.stopTyping(channelId)
      }, this.config.rateLimiting.typingDurationMs)

      this.typingTimers.set(channelId, timer)
    } catch (e) {
      // Ignore typing errors
    }
  }

  async stopTyping(channelId: string): Promise<void> {
    const timer = this.typingTimers.get(channelId)
    if (timer) {
      clearTimeout(timer)
      this.typingTimers.delete(channelId)
    }

    if (this.socket) {
      try {
        await this.socket.sendPresenceUpdate('paused', channelId)
      } catch (e) {
        // Ignore
      }
    }
  }

  // ============================================================================
  // Message Actions
  // ============================================================================

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    if (!this.socket) return

    try {
      await this.socket.sendMessage(channelId, {
        delete: {
          remoteJid: channelId,
          id: messageId,
          fromMe: true
        }
      })
      this.messageStore.deleteMessage(channelId, messageId)
    } catch (e) {
      console.warn('Failed to delete message:', e)
    }
  }

  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    if (!this.socket) return

    try {
      await this.socket.sendMessage(channelId, {
        react: {
          text: emoji,
          key: {
            remoteJid: channelId,
            id: messageId,
          }
        }
      })
    } catch (e) {
      console.warn('Failed to add reaction:', e)
    }
  }

  async pinMessage(_channelId: string, _messageId: string): Promise<void> {
    // WhatsApp doesn't support pinning via API
    console.warn('pinMessage not supported on WhatsApp')
  }

  // ============================================================================
  // Channel Info (WhatsApp equivalents)
  // ============================================================================

  async getChannelName(channelId: string): Promise<string | undefined> {
    // For groups, try to get group name
    if (isGroupMessage(channelId) && this.socket) {
      try {
        const metadata = await this.socket.groupMetadata(channelId)
        return metadata.subject
      } catch (_e) {
        // Fall through
      }
    }
    // For individual chats, return phone number
    return parseJid(channelId).phone
  }

  async getParentChannelId(_channelId: string): Promise<string | undefined> {
    // WhatsApp has no thread/channel hierarchy
    return undefined
  }

  async getBotReplyChainDepth(channelId: string, _message: unknown): Promise<number> {
    // Check how many consecutive bot messages lead up to this message
    const messages = this.messageStore.getMessages(channelId, 50)
    let depth = 0
    
    // Start from the end and count consecutive bot messages
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg && msg.isFromMe) {
        depth++
      } else {
        break
      }
    }
    
    return depth
  }

  // ============================================================================
  // Utilities
  // ============================================================================

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  }
}
