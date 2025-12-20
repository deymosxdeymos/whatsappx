/**
 * WhatsApp Connector
 * 
 * Implements a connector interface compatible with AgentLoop.
 * Key differences from Discord:
 * - No thread/channel hierarchy
 * - Limited message history (relies on local cache)
 * - Different mention format (@phone vs @user_id)
 * - No webhooks
 */

import { WASocket, proto, MiscMessageGenerationOptions } from '@whiskeysockets/baileys'
import { EventQueue } from './event-queue.js'
import { Event } from './types.js'
import {
  WhatsAppConfig,
  WhatsAppMessage,
  WhatsAppDiscordMessage,
  WhatsAppContext,
} from './whatsapp/types.js'
import { createAuthenticatedSocket } from './whatsapp/auth.js'
import { MessageStore } from './whatsapp/message-store.js'
import { parseJid, sanitizeForWhatsApp, sanitizeChatIdForFilename, isGroupMessage } from './whatsapp/utils.js'
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { createHash } from 'crypto'

export interface FetchContextParams {
  channelId: string
  depth: number
  targetMessageId?: string
  firstMessageId?: string
  authorized_roles?: string[]
  pinnedConfigs?: string[]
}

export class WhatsAppConnector {
  private socket: WASocket | null = null
  private botJid: string | null = null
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
      const defaultConfig: WhatsAppConfig = {
        session: {
          path: './cache/whatsapp-session'
        },
        messageCache: {
          maxMessagesPerChat: 500,
          persistPath: './cache/whatsapp-messages'
        },
        chatWhitelist: [],
        rateLimiting: {
          minDelayMs: 500,
          typingDurationMs: 5000
        }
      }
      mkdirSync(this.configPath, { recursive: true })
      writeFileSync(configFile, stringifyYaml(defaultConfig))
      console.log(`Created default WhatsApp config at ${configFile}`)
      return defaultConfig
    }
    return parseYaml(readFileSync(configFile, 'utf-8'))
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  async start(): Promise<void> {
    console.log('Starting WhatsApp connector...')
    await this.connect()
  }

  private async connect(): Promise<void> {
    if (this.socket) {
      try {
        this.socket.ev.removeAllListeners('connection.update')
        this.socket.ev.removeAllListeners('creds.update')
        this.socket.ev.removeAllListeners('messages.upsert')
        this.socket.ev.removeAllListeners('messages.update')
        this.socket.ev.removeAllListeners('messaging-history.set')
        this.socket.end(new Error('Reconnecting'))
      } catch {
        // Ignore cleanup errors
      }
      this.socket = null
    }

    this.socket = await createAuthenticatedSocket(
      this.config.session.path,
      {
        onConnected: (botJid) => {
          this.botJid = botJid
          this.reconnectAttempts = 0
          const phone = parseJid(botJid).phone
          console.log(`WhatsApp connected as +${phone}`)
        },
        onDisconnected: async (reason, shouldReconnect) => {
          console.warn(`WhatsApp disconnected: ${reason}`)
          if (shouldReconnect && this.reconnectAttempts < this.maxReconnectAttempts) {
            this.reconnectAttempts++
            const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000)
            console.log(`Reconnecting in ${delay / 1000}s (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})...`)
            await this.delay(delay)
            await this.connect()
          }
        },
        onQRCode: () => {
          console.log('\nScan the QR code above with WhatsApp\n')
        }
      },
      {
        syncFullHistory: true,
        getMessage: async (key) => {
          if (!key.remoteJid || !key.id) return undefined
          const raw = this.messageStore.getRawMessage(key.remoteJid, key.id)
          return raw as proto.IMessage | undefined
        }
      }
    )

    this.setupEventHandlers()
  }

  async close(): Promise<void> {
    console.log('Stopping WhatsApp connector...')
    this.messageStore.flush()
    if (this.socket) {
      try {
        this.socket.ev.removeAllListeners('connection.update')
        this.socket.ev.removeAllListeners('creds.update')
        this.socket.ev.removeAllListeners('messages.upsert')
        this.socket.ev.removeAllListeners('messages.update')
        this.socket.ev.removeAllListeners('messaging-history.set')
        this.socket.end(new Error('Shutting down'))
      } catch {
        // Ignore cleanup errors
      }
      this.socket = null
    }
  }

  // ============================================================================
  // Identity
  // ============================================================================

  getBotUserId(): string | undefined {
    if (!this.botJid) return undefined
    return parseJid(this.botJid).phone
  }

  getBotUsername(): string | undefined {
    return this.getBotUserId()
  }

  private getBotJid(): string {
    return this.botJid || 'unknown@s.whatsapp.net'
  }

  // ============================================================================
  // Event Handlers
  // ============================================================================

  private setupEventHandlers(): void {
    if (!this.socket) return

    this.socket.ev.on('messaging-history.set', ({ messages, chats, isLatest, progress, syncType }) => {
      const syncTypeName = syncType !== undefined ? (proto.HistorySync.HistorySyncType[syncType] || String(syncType)) : 'unknown'
      console.log(`History sync: ${messages.length} msgs, ${chats.length} chats (${progress ?? 0}% complete, type: ${syncTypeName}, isLatest: ${isLatest})`)
      
      let stored = 0
      for (const msg of messages) {
        try {
          const waMessage = this.convertHistoryMessage(msg)
          if (waMessage) {
            this.messageStore.add(waMessage)
            stored++
          }
        } catch {
          // Skip malformed messages
        }
      }
      
      if (stored > 0) {
        console.log(`   Stored ${stored} messages in cache`)
      }
    })

    this.socket.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return

      for (const msg of messages) {
        try {
          await this.handleIncomingMessage(msg)
        } catch (e) {
          console.warn('Error handling incoming message:', e)
        }
      }
    })

    this.socket.ev.on('messages.update', async (updates) => {
      for (const update of updates) {
        if (update.update.reactions) {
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

  private convertHistoryMessage(msg: proto.IWebMessageInfo): WhatsAppMessage | null {
    if (!msg.key?.remoteJid || !msg.key?.id) return null
    
    const chatId = msg.key.remoteJid
    if (chatId === 'status@broadcast') return null
    
    const content = this.extractTextContent(msg.message || {})
    const senderJid = msg.key.participant || msg.key.remoteJid
    const isFromMe = msg.key.fromMe || false
    
    return {
      id: msg.key.id,
      chatId,
      sender: senderJid,
      senderName: msg.pushName || parseJid(senderJid).phone,
      content: content || '',
      timestamp: this.parseTimestamp(msg.messageTimestamp),
      isFromMe,
      quotedMessageId: msg.message?.extendedTextMessage?.contextInfo?.stanzaId ?? undefined,
      rawMessage: msg.message,
    }
  }

  private parseTimestamp(timestamp: proto.IWebMessageInfo['messageTimestamp']): Date {
    if (!timestamp) return new Date()
    
    if (typeof timestamp === 'object' && 'toNumber' in timestamp) {
      return new Date(timestamp.toNumber() * 1000)
    }
    
    const num = Number(timestamp)
    if (isNaN(num)) return new Date()
    
    return new Date(num * 1000)
  }

  private async handleIncomingMessage(msg: proto.IWebMessageInfo): Promise<void> {
    if (!msg.key.remoteJid || !msg.message) return

    const chatId = msg.key.remoteJid
    if (chatId === 'status@broadcast') return

    if (this.config.chatWhitelist && this.config.chatWhitelist.length > 0) {
      if (!this.config.chatWhitelist.includes(chatId)) {
        return
      }
    }

    const content = this.extractTextContent(msg.message)
    const senderJid = msg.key.participant || msg.key.remoteJid!
    const isFromMe = msg.key.fromMe || false

    const waMessage: WhatsAppMessage = {
      id: msg.key.id!,
      chatId,
      sender: senderJid,
      senderName: msg.pushName || parseJid(senderJid).phone,
      content: content || '',
      timestamp: this.parseTimestamp(msg.messageTimestamp),
      isFromMe,
      quotedMessageId: msg.message?.extendedTextMessage?.contextInfo?.stanzaId ?? undefined,
      rawMessage: msg.message,
    }

    this.messageStore.add(waMessage)

    if (isFromMe) return
    if (!content) return

    // Extract mentions from content
    const mentionedPhones = this.extractMentions(content)
    const botPhone = this.getBotUserId()
    
    // Check if bot is mentioned
    const mentionsBot = botPhone && mentionedPhones.includes(botPhone + '@s.whatsapp.net')
    
    // Check if this is a reply to our message
    const quotedMsg = waMessage.quotedMessageId 
      ? this.messageStore.getMessage(chatId, waMessage.quotedMessageId)
      : undefined
    const isReplyToBot = quotedMsg?.isFromMe || false

    // Create a Discord-compatible message object for event.data
    // This allows AgentLoop to use its standard activation checks
    const discordCompatMessage = {
      id: msg.key.id,
      content,
      author: {
        id: senderJid,
        username: parseJid(senderJid).phone,
        displayName: waMessage.senderName,
        bot: false,
      },
      // Discord-compatible mentions Set
      mentions: mentionsBot ? new Set([botPhone]) : new Set<string>(),
      // Discord-compatible reference
      reference: waMessage.quotedMessageId && isReplyToBot
        ? { messageId: waMessage.quotedMessageId }
        : undefined,
    }

    const event: Event = {
      type: 'message',
      channelId: chatId,
      guildId: chatId,
      data: discordCompatMessage,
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

    const discordMessages: WhatsAppDiscordMessage[] = messages.map(m => ({
      id: m.id,
      channelId: m.chatId,
      guildId: m.chatId,
      author: {
        id: m.sender,
        username: parseJid(m.sender).phone,
        displayName: m.senderName,
        bot: m.isFromMe,
      },
      content: m.content,
      timestamp: m.timestamp,
      attachments: [],
      reactions: [],
      mentions: this.extractMentions(m.content),
      referencedMessage: m.quotedMessageId,
    }))

    const configs = await this.fetchPinnedConfigs(params.channelId)

    return {
      messages: discordMessages,
      pinnedConfigs: params.pinnedConfigs || configs,
      images: [],
      documents: [],
      guildId: params.channelId,
    }
  }

  private chatIdToFilename(chatId: string): string {
    const hash = createHash('sha256').update(chatId).digest('hex').slice(0, 16)
    const safe = chatId.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 32)
    return `${safe}_${hash}`
  }

  async fetchPinnedConfigs(channelId: string): Promise<string[]> {
    const legacySafeChatId = sanitizeChatIdForFilename(channelId)
    const legacyConfigFile = join(this.configPath, 'chats', `${legacySafeChatId}.yaml`)
    const hashedConfigFile = join(this.configPath, 'chats', `${this.chatIdToFilename(channelId)}.yaml`)

    try {
      if (existsSync(legacyConfigFile)) {
        return [readFileSync(legacyConfigFile, 'utf-8')]
      }
      if (existsSync(hashedConfigFile)) {
        return [readFileSync(hashedConfigFile, 'utf-8')]
      }
    } catch (e) {
      console.warn('Failed to read chat config:', e)
    }

    return []
  }

  private extractMentions(content: string): string[] {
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

    await this.delay(this.config.rateLimiting.minDelayMs)

    const sanitized = sanitizeForWhatsApp(content)
    const chunks = this.splitMessage(sanitized, 4000)
    const messageIds: string[] = []

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!
      
      try {
        const result = await this.socket.sendMessage(channelId, {
          text: chunk,
          ...(replyToMessageId && i === 0 && {
            quoted: await this.getQuotedMessage(channelId, replyToMessageId)
          })
        })

        if (result?.key?.id) {
          messageIds.push(result.key.id)
          
          const waMessage: WhatsAppMessage = {
            id: result.key.id,
            chatId: channelId,
            sender: this.getBotJid(),
            senderName: 'Bot',
            content: chunk,
            timestamp: new Date(),
            isFromMe: true,
          }
          this.messageStore.add(waMessage)
        }

        if (chunks.length > 1 && i < chunks.length - 1) {
          await this.delay(300)
        }
      } catch (e) {
        console.error('Failed to send message chunk:', e)
      }
    }

    return messageIds
  }

  /**
   * Send a message with a text file attachment
   * FIXED: Matches Discord connector signature { name: string; content: string }
   */
  async sendMessageWithAttachment(
    channelId: string,
    content: string,
    attachment: { name: string; content: string },
    replyToMessageId?: string
  ): Promise<string[]> {
    if (!this.socket) throw new Error('WhatsApp not connected')

    await this.delay(this.config.rateLimiting.minDelayMs)

    try {
      const quoted = replyToMessageId 
        ? await this.getQuotedMessage(channelId, replyToMessageId)
        : undefined
      const options: MiscMessageGenerationOptions | undefined = quoted ? { quoted } : undefined

      // Send as document with text content converted to Buffer
      const result = await this.socket.sendMessage(channelId, {
        document: Buffer.from(attachment.content, 'utf-8'),
        fileName: attachment.name,
        mimetype: 'text/plain',
        caption: content || undefined,
      }, options)

      if (result?.key?.id) {
        const waMessage: WhatsAppMessage = {
          id: result.key.id,
          chatId: channelId,
          sender: this.getBotJid(),
          senderName: 'Bot',
          content: `[${attachment.name}] ${content}`,
          timestamp: new Date(),
          isFromMe: true,
        }
        this.messageStore.add(waMessage)
      }

      return result?.key?.id ? [result.key.id] : []
    } catch (e) {
      console.error('Failed to send attachment:', e)
      return []
    }
  }

  /**
   * Send binary attachment (images, videos, etc.)
   * Additional method for WhatsApp-specific media
   */
  async sendBinaryAttachment(
    channelId: string,
    content: string,
    attachment: { data: Buffer; filename: string; contentType: string },
    replyToMessageId?: string
  ): Promise<string[]> {
    if (!this.socket) throw new Error('WhatsApp not connected')

    await this.delay(this.config.rateLimiting.minDelayMs)

    const isImage = attachment.contentType.startsWith('image/')
    const isVideo = attachment.contentType.startsWith('video/')
    const isAudio = attachment.contentType.startsWith('audio/')

    try {
      const quoted = replyToMessageId 
        ? await this.getQuotedMessage(channelId, replyToMessageId)
        : undefined
      const options: MiscMessageGenerationOptions | undefined = quoted ? { quoted } : undefined

      let result
      if (isImage) {
        result = await this.socket.sendMessage(channelId, {
          image: attachment.data,
          caption: content || undefined,
        }, options)
      } else if (isVideo) {
        result = await this.socket.sendMessage(channelId, {
          video: attachment.data,
          caption: content || undefined,
        }, options)
      } else if (isAudio) {
        result = await this.socket.sendMessage(channelId, {
          audio: attachment.data,
        }, options)
      } else {
        result = await this.socket.sendMessage(channelId, {
          document: attachment.data,
          fileName: attachment.filename,
          mimetype: attachment.contentType,
          caption: content || undefined,
        }, options)
      }

      return result?.key?.id ? [result.key.id] : []
    } catch (e) {
      console.error('Failed to send binary attachment:', e)
      return []
    }
  }

  async sendWebhook(channelId: string, content: string, username: string): Promise<void> {
    await this.sendMessage(channelId, `*${username}*: ${content}`)
  }

  private async getQuotedMessage(chatId: string, messageId: string): Promise<proto.IWebMessageInfo | undefined> {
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
    } catch {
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
      } catch {
        // Ignore
      }
    }
  }

  // ============================================================================
  // Message Actions
  // ============================================================================

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    if (!this.socket) return

    // NOTE: WhatsApp only allows deleting own messages
    // Attempting to delete user's .m commands will fail silently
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
      console.warn('Failed to delete message (may not be own message):', e)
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

  async pinMessage(channelId: string, messageId: string): Promise<void> {
    void channelId
    void messageId
    console.warn('pinMessage not supported on WhatsApp')
  }

  // ============================================================================
  // Channel Info
  // ============================================================================

  async getChannelName(channelId: string): Promise<string | undefined> {
    if (isGroupMessage(channelId) && this.socket) {
      try {
        const metadata = await this.socket.groupMetadata(channelId)
        return metadata.subject
      } catch {
        // Fall through
      }
    }
    return parseJid(channelId).phone
  }

  async getParentChannelId(channelId: string): Promise<string | undefined> {
    void channelId
    return undefined
  }

  /**
   * FIXED: Actually trace the reply chain from the given message
   */
  async getBotReplyChainDepth(channelId: string, message: unknown): Promise<number> {
    const msg = message as { reference?: { messageId?: string } }
    
    // If message has no reference, it's not a reply - depth is 0
    if (!msg?.reference?.messageId) {
      return 0
    }

    const messages = this.messageStore.getMessages(channelId, 100)
    const messageMap = new Map(messages.map(m => [m.id, m]))

    let depth = 0
    let currentId: string | undefined = msg.reference.messageId

    // Walk up the reply chain counting bot messages
    while (currentId) {
      const current = messageMap.get(currentId)
      if (!current) break
      
      if (current.isFromMe) {
        depth++
        // Follow to the message this one replied to
        currentId = current.quotedMessageId
      } else {
        // Hit a non-bot message, stop counting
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
