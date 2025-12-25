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

import { WASocket, proto, MiscMessageGenerationOptions, downloadContentFromMessage, extractMessageContent, toBuffer } from '@whiskeysockets/baileys'
import { EventQueue } from './event-queue.js'
import { Event } from './types.js'
import { retryWhatsApp } from './utils/retry.js'
import {
  WhatsAppConfig,
  WhatsAppMessage,
  WhatsAppDiscordMessage,
  WhatsAppContext,
  CachedImage,
  CachedDocument,
  CachedSticker,
  WhatsAppAttachment,
} from './whatsapp/types.js'
import { createAuthenticatedSocket } from './whatsapp/auth.js'
import { MessageStore } from './whatsapp/message-store.js'
import { parseJid, sanitizeForWhatsApp, sanitizeChatIdForFilename, isGroupMessage } from './whatsapp/utils.js'
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs'
import { dirname, isAbsolute, join, resolve } from 'path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { createHash } from 'crypto'

const MAX_TEXT_ATTACHMENT_BYTES = 200_000

interface MediaCacheEntry {
  filename: string
  mediaType: string
  width?: number
  height?: number
  tokenEstimate?: number
}

interface StickerIndexEntry {
  hash: string
  filepath: string
  sender: string
  senderName: string
  chatId: string
  timestamp: string
  isAnimated: boolean
  context?: string
  description?: string  // AI-generated description of the sticker
}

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
  private botLid: string | null = null  // Bot's LID for group mentions
  private messageStore: MessageStore
  private typingTimers = new Map<string, NodeJS.Timeout>()
  private config: WhatsAppConfig
  private configPath: string
  private reconnectAttempts = 0
  private maxReconnectAttempts = 5
  private imageCache = new Map<string, CachedImage>()
  private documentCache = new Map<string, CachedDocument>()
  private mediaIndex = new Map<string, MediaCacheEntry>()
  private mediaIndexDirty = false
  private documentIndexDirty = false
  private mediaCacheDir: string
  private mediaIndexPath: string
  private documentIndexPath: string
  
  // Sticker cache
  private stickerIndex = new Map<string, StickerIndexEntry>()
  private stickerIndexDirty = false
  private stickerCacheDir: string
  private stickerIndexPath: string
  
  // Name cache: phone/JID → display name (from pushName or group metadata)
  private nameCache = new Map<string, string>()
  private nameCachePath: string
  private nameCacheDirty = false
  private fetchedGroupNames = new Set<string>()  // Track groups we've already fetched metadata for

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
    this.mediaCacheDir = join(this.config.messageCache.persistPath, 'media')
    this.mediaIndexPath = join(this.config.messageCache.persistPath, 'media-index.json')
    this.documentIndexPath = join(this.config.messageCache.persistPath, 'document-index.json')
    this.nameCachePath = join(this.config.messageCache.persistPath, 'name-cache.json')
    this.stickerCacheDir = join(this.config.messageCache.persistPath, 'stickers')
    this.stickerIndexPath = join(this.config.messageCache.persistPath, 'sticker-index.json')
    this.loadMediaIndex()
    this.loadDocumentIndex()
    this.loadNameCache()
    this.loadStickerIndex()
  }

  private loadConfig(): WhatsAppConfig {
    const baseDir = dirname(this.configPath)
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
      if (!isAbsolute(defaultConfig.session.path)) {
        defaultConfig.session.path = resolve(baseDir, defaultConfig.session.path)
      }
      if (!isAbsolute(defaultConfig.messageCache.persistPath)) {
        defaultConfig.messageCache.persistPath = resolve(baseDir, defaultConfig.messageCache.persistPath)
      }
      return defaultConfig
    }
    const parsed = parseYaml(readFileSync(configFile, 'utf-8')) as WhatsAppConfig
    if (!isAbsolute(parsed.session.path)) {
      parsed.session.path = resolve(baseDir, parsed.session.path)
    }
    if (!isAbsolute(parsed.messageCache.persistPath)) {
      parsed.messageCache.persistPath = resolve(baseDir, parsed.messageCache.persistPath)
    }
    return parsed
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
        onConnected: async (botJid) => {
          this.botJid = botJid
          this.reconnectAttempts = 0
          const phone = parseJid(botJid).phone
          console.log(`WhatsApp connected as +${phone}`)
          
          // Try to load bot's LID from creds file
          try {
            const { readFile } = await import('fs/promises')
            const credsPath = `${this.config.session.path}/creds.json`
            const creds = JSON.parse(await readFile(credsPath, 'utf-8'))
            if (creds.me?.lid) {
              // Extract just the number part from LID (e.g., "65168327319577:1@lid" -> "65168327319577")
              this.botLid = creds.me.lid.split(':')[0]
              console.log(`Bot LID loaded: ${this.botLid}`)
            }
          } catch (e) {
            console.warn('Could not load bot LID from creds:', e)
          }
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
        onQRCode: (qr) => {
          console.log('\nWhatsApp QR code string:\n' + qr + '\n')
        }
      },
      {
        syncFullHistory: true,
        phoneNumber: process.env.WHATSAPP_PHONE_NUMBER,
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
    if (this.mediaIndexDirty) {
      this.saveMediaIndex()
      this.mediaIndexDirty = false
    }
    if (this.documentIndexDirty) {
      this.saveDocumentIndex()
      this.documentIndexDirty = false
    }
    if (this.nameCacheDirty) {
      this.saveNameCache()
      this.nameCacheDirty = false
    }
    if (this.stickerIndexDirty) {
      this.saveStickerIndex()
      this.stickerIndexDirty = false
    }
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

  /**
   * Get all bot message IDs from the message store
   * Used to seed AgentLoop's botMessageIds for reply detection after restart
   */
  getBotMessageIds(): string[] {
    const allMessages = this.messageStore.getAllMessages()
    const botMessageIds: string[] = []
    for (const messages of allMessages.values()) {
      for (const msg of messages) {
        if (msg.isFromMe) {
          botMessageIds.push(msg.id)
        }
      }
    }
    return botMessageIds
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
      
      // Save name cache after processing history (may have learned new names from pushName)
      if (this.nameCacheDirty) {
        this.saveNameCache()
        this.nameCacheDirty = false
        console.log(`   Updated name cache (${this.nameCache.size} entries)`)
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
    const isFromMe = msg.key.fromMe || false
    
    // For group messages, participant must be set to know the actual sender
    // If missing, we can't attribute the message properly - skip it unless it's from us
    let senderJid: string
    if (isGroupMessage(chatId)) {
      if (msg.key.participant) {
        senderJid = msg.key.participant
      } else if (isFromMe && this.botJid) {
        senderJid = this.botJid
      } else {
        // Can't determine sender in group - skip this message
        return null
      }
    } else {
      // DM - sender is the chat JID (the other person) or bot if fromMe
      senderJid = isFromMe ? (this.botJid || chatId) : chatId
    }
    
    const phone = parseJid(senderJid).phone
    
    // Update name cache if pushName is available
    if (msg.pushName) {
      this.updateNameCache(senderJid, msg.pushName)
    }
    
    return {
      id: msg.key.id,
      chatId,
      sender: senderJid,
      senderName: this.getDisplayName(senderJid, msg.pushName ?? undefined),
      senderPhone: phone,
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
    const isFromMe = msg.key.fromMe || false
    
    // Determine sender JID properly for groups vs DMs
    let senderJid: string
    if (isGroupMessage(chatId)) {
      if (msg.key.participant) {
        senderJid = msg.key.participant
      } else if (isFromMe && this.botJid) {
        senderJid = this.botJid
      } else {
        // Can't determine sender in group - skip
        console.warn(`Skipping group message without participant: ${msg.key.id}`)
        return
      }
    } else {
      senderJid = isFromMe ? (this.botJid || chatId) : chatId
    }
    
    const phone = parseJid(senderJid).phone

    // Update name cache with pushName (this is the best source of display names)
    if (msg.pushName) {
      this.updateNameCache(senderJid, msg.pushName)
    }

    // Fetch group participant names on first message from a group
    if (isGroupMessage(chatId) && !this.fetchedGroupNames.has(chatId)) {
      this.fetchedGroupNames.add(chatId)
      // Fire and forget - don't block message processing
      this.fetchGroupParticipantNames(chatId).catch(() => {})
    }

    const waMessage: WhatsAppMessage = {
      id: msg.key.id!,
      chatId,
      sender: senderJid,
      senderName: this.getDisplayName(senderJid, msg.pushName ?? undefined),
      senderPhone: phone,
      content: content || '',
      timestamp: this.parseTimestamp(msg.messageTimestamp),
      isFromMe,
      quotedMessageId: msg.message?.extendedTextMessage?.contextInfo?.stanzaId ?? undefined,
      rawMessage: msg.message,
    }

    this.messageStore.add(waMessage)

    // Cache stickers from incoming messages (async, non-blocking)
    const normalized = extractMessageContent(msg.message) || msg.message
    if (normalized.stickerMessage && !isFromMe) {
      this.cacheSticker(msg, waMessage).catch((e) => {
        console.warn('Failed to cache sticker:', e)
      })
    }

    if (isFromMe) return
    if (!content) return
    const mentionCandidates = [
      normalized.extendedTextMessage?.contextInfo?.mentionedJid,
      normalized.imageMessage?.contextInfo?.mentionedJid,
      normalized.videoMessage?.contextInfo?.mentionedJid,
      normalized.documentMessage?.contextInfo?.mentionedJid,
    ]
    const rawMentionedJids = mentionCandidates.find(
      (jids) => Array.isArray(jids) && jids.length > 0,
    )
    const mentionedJids = rawMentionedJids ?? []
    const fallbackMentionedJids = this.extractMentionsFromText(content)
    const effectiveMentionedJids =
      mentionedJids.length > 0 ? mentionedJids : fallbackMentionedJids
    const botPhone = this.getBotUserId()
    
    const mentionsBot =
      !isGroupMessage(chatId) ||
      (botPhone || this.botLid
        ? effectiveMentionedJids.some((jid) => {
            const parsed = parseJid(jid)
            // Check phone number match
            if (botPhone && parsed.phone === botPhone) return true
            // Check LID match (for group mentions)
            if (this.botLid && jid.includes('@lid')) {
              const lidNumber = jid.split(':')[0].split('@')[0]
              if (lidNumber === this.botLid) return true
            }
            return false
          })
        : false)
    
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
    const normalized = extractMessageContent(message) || message
    return (
      normalized.conversation ||
      normalized.extendedTextMessage?.text ||
      normalized.imageMessage?.caption ||
      normalized.videoMessage?.caption ||
      normalized.documentMessage?.caption ||
      null
    )
  }

  // ============================================================================
  // Context Fetching
  // ============================================================================

  async fetchContext(params: FetchContextParams): Promise<WhatsAppContext> {
    const allMessages = this.messageStore.getMessages(params.channelId)
    let endIndex = allMessages.length - 1

    if (params.targetMessageId) {
      const targetIndex = allMessages.findIndex(m => m.id === params.targetMessageId)
      if (targetIndex >= 0) {
        endIndex = targetIndex
      }
    }

    if (endIndex < 0) {
      const configs = params.pinnedConfigs || await this.fetchPinnedConfigs(params.channelId)
      return {
        messages: [],
        pinnedConfigs: configs,
        images: [],
        documents: [],
        guildId: params.channelId,
      }
    }

    let startIndex = Math.max(0, endIndex - params.depth + 1)
    if (params.firstMessageId) {
      const firstIndex = allMessages.findIndex(m => m.id === params.firstMessageId)
      if (firstIndex >= 0 && firstIndex < startIndex) {
        startIndex = firstIndex
      }
    }

    let window = allMessages.slice(startIndex, endIndex + 1)
    const historyResult = this.applyHistoryCommand(window, allMessages, params.depth)
    window = historyResult.messages

    const discordMessages: WhatsAppDiscordMessage[] = []
    const images: CachedImage[] = []
    const documents: CachedDocument[] = []
    const addedImages = new Set<string>()
    const addedDocuments = new Set<string>()

    // Build message map for reply lookup (like Discord does)
    const messageMap = new Map<string, WhatsAppMessage>()
    for (const message of window) {
      messageMap.set(message.id, message)
    }

    for (const message of window) {
      // Skip messages with invalid senders (group JID used as sender)
      // This can happen with old cached messages before the fix
      if (isGroupMessage(message.chatId) && message.sender === message.chatId) {
        continue
      }
      
      const { attachments, imageResults, documentResults } = await this.collectAttachments(message)

      for (const image of imageResults) {
        if (!addedImages.has(image.url)) {
          images.push(image)
          addedImages.add(image.url)
        }
      }

      for (const document of documentResults) {
        const documentKey = `${document.messageId}:${document.filename}`
        if (!addedDocuments.has(documentKey)) {
          documents.push(document)
          addedDocuments.add(documentKey)
        }
      }

      // Add <reply:@username> prefix like Discord does
      // This helps the LLM understand conversation threading
      // Use display names instead of phone numbers for better LLM understanding
      let content = message.content
      if (message.quotedMessageId && !message.isFromMe) {
        const quotedMsg = messageMap.get(message.quotedMessageId)
          || this.messageStore.getMessage(message.chatId, message.quotedMessageId)
        if (quotedMsg) {
          // Use display name from cache, fallback to stored senderName, then phone
          const replyToName = this.getDisplayName(quotedMsg.sender, quotedMsg.senderName)
          content = `<reply:@${replyToName}> ${content}`
        } else {
          content = `<reply:@someone> ${content}`
        }
      }

      // Use name cache to get best display name (may have been updated since message was stored)
      const displayName = this.getDisplayName(message.sender, message.senderName)
      
      discordMessages.push({
        id: message.id,
        channelId: message.chatId,
        guildId: message.chatId,
        author: {
          id: message.sender,
          username: parseJid(message.sender).phone,
          displayName,
          bot: message.isFromMe,
        },
        content,
        timestamp: message.timestamp,
        attachments,
        reactions: [],
        mentions: this.extractMentionsFromText(message.content),
        referencedMessage: message.quotedMessageId,
      })
    }

    const configs = params.pinnedConfigs || await this.fetchPinnedConfigs(params.channelId)

    if (this.mediaIndexDirty) {
      this.saveMediaIndex()
      this.mediaIndexDirty = false
    }

    if (this.documentIndexDirty) {
      this.saveDocumentIndex()
      this.documentIndexDirty = false
    }

    const inheritanceInfo = historyResult.used
      ? { historyOriginChannelId: params.channelId }
      : undefined

    return {
      messages: discordMessages,
      pinnedConfigs: configs,
      images,
      documents,
      guildId: params.channelId,
      inheritanceInfo,
    }
  }

  private applyHistoryCommand(
    window: WhatsAppMessage[],
    allMessages: WhatsAppMessage[],
    maxMessages: number
  ): { messages: WhatsAppMessage[]; used: boolean } {
    for (let i = window.length - 1; i >= 0; i--) {
      const message = window[i]
      if (!message) continue

      const content = message.content.trim()
      if (!content.startsWith('.history')) {
        continue
      }

      const historyRange = this.parseHistoryCommand(content)
      if (historyRange === false) {
        continue
      }

      if (historyRange === null) {
        return {
          messages: window.slice(i + 1),
          used: true,
        }
      }

      const afterHistory = window.slice(i + 1)
      if (afterHistory.length >= maxMessages) {
        return {
          messages: afterHistory.slice(-maxMessages),
          used: true,
        }
      }

      const resolvedLast = this.resolveHistoryMarker(historyRange.last, message)
      if (!resolvedLast) {
        return {
          messages: afterHistory,
          used: true,
        }
      }

      const lastIndex = allMessages.findIndex(m => m.id === resolvedLast)
      if (lastIndex < 0) {
        return {
          messages: afterHistory,
          used: true,
        }
      }

      const resolvedFirst = this.resolveHistoryMarker(historyRange.first, message)
      const firstIndex = resolvedFirst
        ? allMessages.findIndex(m => m.id === resolvedFirst)
        : -1

      const remaining = maxMessages - afterHistory.length
      const startIndex = firstIndex >= 0 && firstIndex <= lastIndex
        ? firstIndex
        : Math.max(0, lastIndex - remaining + 1)
      let historySlice = allMessages.slice(startIndex, lastIndex + 1)

      if (historySlice.length > remaining) {
        historySlice = historySlice.slice(-remaining)
      }

      return {
        messages: [...historySlice, ...afterHistory],
        used: true,
      }
    }

    return { messages: window, used: false }
  }

  private parseHistoryCommand(content: string): { first?: string; last: string } | null | false {
    const lines = content.split('\n')
    if (lines.length < 2 || lines[1] !== '---') {
      return false
    }

    let first: string | undefined
    let last: string | undefined

    for (let i = 2; i < lines.length; i++) {
      const line = lines[i]?.trim()
      if (!line) continue

      if (line.startsWith('first:')) {
        first = line.substring(6).trim()
      } else if (line.startsWith('last:')) {
        last = line.substring(5).trim()
      }
    }

    if (!last) {
      return null
    }

    return { first, last }
  }

  private resolveHistoryMarker(value: string | undefined, message: WhatsAppMessage): string | undefined {
    if (!value) return undefined
    const normalized = value.toLowerCase()

    if (normalized === 'reply' || normalized === 'quoted' || normalized === 'quote') {
      return message.quotedMessageId
    }

    if (normalized === 'this' || normalized === 'here') {
      return message.id
    }

    return value
  }

  private async collectAttachments(
    message: WhatsAppMessage
  ): Promise<{ attachments: WhatsAppAttachment[]; imageResults: CachedImage[]; documentResults: CachedDocument[] }> {
    const rawMessage = message.rawMessage as proto.IMessage | undefined
    const normalized = rawMessage ? (extractMessageContent(rawMessage) || rawMessage) : undefined
    const attachments: WhatsAppAttachment[] = []
    const imageResults: CachedImage[] = []
    const documentResults: CachedDocument[] = []

    if (normalized?.imageMessage) {
      const imageMessage = normalized.imageMessage
      const attachmentKey = this.buildAttachmentKey(message.chatId, message.id, 'image')
      const contentType = imageMessage.mimetype || 'image/jpeg'
      const width = this.asNumber(imageMessage.width)
      const height = this.asNumber(imageMessage.height)
      const size = this.asNumber(imageMessage.fileLength) || 0

      attachments.push({
        id: message.id,
        url: attachmentKey,
        filename: `image-${message.id}.jpg`,
        contentType,
        size,
        width,
        height,
      })

      const cached = await this.cacheImage(attachmentKey, imageMessage, contentType, width, height)
      if (cached) {
        imageResults.push(cached)
      }
    }

    if (normalized?.documentMessage) {
      const documentMessage = normalized.documentMessage
      const attachmentKey = this.buildAttachmentKey(message.chatId, message.id, 'document')
      const contentType = documentMessage.mimetype || 'application/octet-stream'
      const size = this.asNumber(documentMessage.fileLength) || 0
      const filename = documentMessage.fileName || `document-${message.id}`

      attachments.push({
        id: message.id,
        url: attachmentKey,
        filename,
        contentType,
        size,
      })

      if (this.isTextDocument(contentType, filename)) {
        const cached = await this.cacheDocument(attachmentKey, message.id, documentMessage, contentType, size, filename)
        if (cached) {
          documentResults.push(cached)
        }
      }
    }

    return { attachments, imageResults, documentResults }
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

  private buildAttachmentKey(chatId: string, messageId: string, kind: 'image' | 'document'): string {
    return `whatsapp://${chatId}/${messageId}/${kind}`
  }

  private extractMentionsFromText(content: string): string[] {
    const matches = content.match(/@(\d+)/g) || []
    return matches.map((mention) => `${mention.slice(1)}@s.whatsapp.net`)
  }

  /**
   * Resolve mentions in outgoing messages.
   * Converts @username or @displayName to @phone format and returns JIDs for WhatsApp API.
   * Also handles malformed/hallucinated phone mentions from Claude.
   */
  private resolveMentionsForOutgoing(content: string, channelId: string): { text: string; mentions: string[] } {
    const mentions: string[] = []
    
    // Build maps of display names / usernames / phones to JIDs from recent messages
    const nameToJid = new Map<string, string>()
    const phoneToJid = new Map<string, string>()
    const messages = this.messageStore.getMessages(channelId, 100)
    
    for (const msg of messages) {
      if (msg.sender) {
        const phone = parseJid(msg.sender).phone
        // Map display name to JID
        if (msg.senderName) {
          nameToJid.set(msg.senderName.toLowerCase(), msg.sender)
        }
        // Map phone to JID
        if (phone) {
          phoneToJid.set(phone, msg.sender)
          nameToJid.set(phone, msg.sender)
        }
      }
    }

    let result = content

    // Pattern 1: Malformed phone mentions like @+855 73899305445 or @+51 097360146468
    // Claude sometimes hallucinates these - we need to either fix or remove them
    const malformedPhonePattern = /@\+[\d\s]+/g
    result = result.replace(malformedPhonePattern, (match) => {
      // Extract just the digits
      const digits = match.replace(/\D/g, '')
      if (digits.length >= 10 && digits.length <= 15) {
        // Check if this phone exists in our chat
        const jid = phoneToJid.get(digits)
        if (jid) {
          if (!mentions.includes(jid)) {
            mentions.push(jid)
          }
          return `@${digits}`
        }
      }
      // Phone not found in chat - likely hallucinated, remove the mention
      return match.replace('@', '')
    })

    // Pattern 2: Clean @phone (already numeric) - extract for mentions array
    const phonePattern = /@(\d{10,15})/g
    let match
    
    while ((match = phonePattern.exec(result)) !== null) {
      const phone = match[1]
      if (!phone) continue
      const jid = phoneToJid.get(phone)
      if (jid && !mentions.includes(jid)) {
        mentions.push(jid)
      }
    }

    // Pattern 3: @Name or @"Name with spaces" - resolve to phone and add to mentions
    // Match @word or @"quoted string"
    const namePattern = /@([a-zA-Z][a-zA-Z0-9_]*|"[^"]+")/g
    
    while ((match = namePattern.exec(result)) !== null) {
      let name = match[1]
      if (!name) continue
      
      // Remove quotes if present
      if (name.startsWith('"') && name.endsWith('"')) {
        name = name.slice(1, -1)
      }
      
      const jid = nameToJid.get(name.toLowerCase())
      if (jid) {
        const phone = parseJid(jid).phone
        if (phone) {
          // Replace @Name with @phone in text
          result = result.replace(match[0], `@${phone}`)
          if (!mentions.includes(jid)) {
            mentions.push(jid)
          }
        }
      }
    }

    return { text: result, mentions }
  }

  private asNumber(value: unknown): number | undefined {
    if (value === null || value === undefined) return undefined
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value === 'string') {
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : undefined
    }
    if (typeof value === 'object' && value && 'toNumber' in value) {
      const num = (value as { toNumber: () => number }).toNumber()
      return Number.isFinite(num) ? num : undefined
    }
    return undefined
  }

  private detectImageType(buffer: Buffer): string | null {
    if (buffer.length < 4) return null

    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
      return 'image/png'
    }

    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
      return 'image/jpeg'
    }

    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
      return 'image/gif'
    }

    if (buffer.length >= 12 &&
        buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
        buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
      return 'image/webp'
    }

    return null
  }

  private isTextDocument(contentType: string | undefined, filename: string | undefined): boolean {
    const textMimeTypes = [
      'text/',
      'application/json',
      'application/xml',
      'application/javascript',
      'application/typescript',
      'application/x-yaml',
      'application/yaml',
      'application/x-sh',
      'application/x-python',
    ]

    if (contentType) {
      for (const mime of textMimeTypes) {
        if (contentType.startsWith(mime)) {
          return true
        }
      }
    }

    const textExtensions = [
      '.txt', '.md', '.markdown', '.rst',
      '.py', '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs',
      '.json', '.yaml', '.yml', '.toml', '.xml',
      '.html', '.htm', '.css', '.scss', '.sass', '.less',
      '.sh', '.bash', '.zsh', '.fish',
      '.c', '.cpp', '.h', '.hpp', '.cc', '.cxx',
      '.java', '.rs', '.go', '.rb', '.php',
      '.sql', '.graphql', '.gql',
      '.lua', '.perl', '.pl', '.r',
      '.swift', '.kt', '.kts', '.scala',
      '.vim', '.el', '.lisp', '.clj', '.cljs',
      '.ini', '.cfg', '.conf', '.config',
      '.log', '.csv', '.tsv',
    ]

    const name = filename?.toLowerCase() || ''
    return textExtensions.some(ext => name.endsWith(ext))
  }

  private loadMediaIndex(): void {
    if (!existsSync(this.mediaIndexPath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.mediaIndexPath, 'utf-8')) as Record<string, MediaCacheEntry>
      for (const [key, value] of Object.entries(parsed)) {
        if (value && typeof value.filename === 'string' && typeof value.mediaType === 'string') {
          this.mediaIndex.set(key, value)
        }
      }
    } catch (error) {
      console.warn('Failed to load WhatsApp media cache index:', error)
    }
  }

  private saveMediaIndex(): void {
    try {
      mkdirSync(dirname(this.mediaIndexPath), { recursive: true })
      const data = Object.fromEntries(this.mediaIndex)
      writeFileSync(this.mediaIndexPath, JSON.stringify(data, null, 2))
    } catch (error) {
      console.warn('Failed to save WhatsApp media cache index:', error)
    }
  }

  private loadDocumentIndex(): void {
    if (!existsSync(this.documentIndexPath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.documentIndexPath, 'utf-8')) as Record<string, CachedDocument>
      for (const [key, value] of Object.entries(parsed)) {
        if (value && typeof value.messageId === 'string') {
          this.documentCache.set(key, value)
        }
      }
    } catch (error) {
      console.warn('Failed to load WhatsApp document cache:', error)
    }
  }

  private saveDocumentIndex(): void {
    try {
      mkdirSync(dirname(this.documentIndexPath), { recursive: true })
      const data = Object.fromEntries(this.documentCache)
      writeFileSync(this.documentIndexPath, JSON.stringify(data, null, 2))
    } catch (error) {
      console.warn('Failed to save WhatsApp document cache:', error)
    }
  }

  // ============================================================================
  // Sticker Cache - Collects stickers from group chats for the agent to use
  // ============================================================================

  private loadStickerIndex(): void {
    if (!existsSync(this.stickerIndexPath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.stickerIndexPath, 'utf-8')) as Record<string, StickerIndexEntry>
      for (const [key, value] of Object.entries(parsed)) {
        if (value && typeof value.hash === 'string') {
          this.stickerIndex.set(key, value)
        }
      }
      console.log(`Loaded ${this.stickerIndex.size} cached stickers`)
    } catch (error) {
      console.warn('Failed to load sticker index:', error)
    }
  }

  private saveStickerIndex(): void {
    try {
      mkdirSync(dirname(this.stickerIndexPath), { recursive: true })
      const data = Object.fromEntries(this.stickerIndex)
      writeFileSync(this.stickerIndexPath, JSON.stringify(data, null, 2))
    } catch (error) {
      console.warn('Failed to save sticker index:', error)
    }
  }

  /**
   * Cache a sticker from an incoming message
   */
  private async cacheSticker(msg: proto.IWebMessageInfo, waMessage: WhatsAppMessage): Promise<void> {
    const normalized = extractMessageContent(msg.message || {}) || msg.message
    const stickerMessage = normalized?.stickerMessage
    if (!stickerMessage) return

    try {
      const stream = await downloadContentFromMessage(stickerMessage, 'sticker')
      const buffer = await toBuffer(stream)
      
      const hash = createHash('sha256').update(buffer).digest('hex')
      
      // Check if already cached
      if (this.stickerIndex.has(hash)) {
        return
      }
      
      const isAnimated = stickerMessage.isAnimated || false
      const filename = `${hash}.webp`
      const filepath = join(this.stickerCacheDir, filename)
      
      mkdirSync(this.stickerCacheDir, { recursive: true })
      if (!existsSync(filepath)) {
        writeFileSync(filepath, buffer)
      }
      
      // Build context from surrounding messages
      const context = this.buildStickerContext(waMessage.chatId, waMessage.id)
      
      const entry: StickerIndexEntry = {
        hash,
        filepath: filename,
        sender: waMessage.sender,
        senderName: waMessage.senderName,
        chatId: waMessage.chatId,
        timestamp: waMessage.timestamp.toISOString(),
        isAnimated,
        context,
      }
      
      this.stickerIndex.set(hash, entry)
      this.stickerIndexDirty = true
      
      console.log(`Cached sticker ${hash.slice(0, 8)}... from ${waMessage.senderName} (${isAnimated ? 'animated' : 'static'})`)
    } catch (error) {
      console.warn('Failed to cache sticker:', error)
    }
  }

  /**
   * Build context string for a sticker (surrounding messages)
   */
  private buildStickerContext(chatId: string, stickerMessageId: string): string {
    const messages = this.messageStore.getMessages(chatId, 50)
    const idx = messages.findIndex(m => m.id === stickerMessageId)
    if (idx < 0) return ''
    
    // Get 3 messages before and 1 after
    const start = Math.max(0, idx - 3)
    const end = Math.min(messages.length, idx + 2)
    const contextMessages = messages.slice(start, end)
    
    return contextMessages
      .filter(m => m.id !== stickerMessageId && m.content)
      .map(m => `${m.senderName}: ${m.content.slice(0, 100)}`)
      .join('\n')
  }

  /**
   * Get all cached stickers with metadata
   */
  getStickers(): CachedSticker[] {
    const stickers: CachedSticker[] = []
    for (const entry of this.stickerIndex.values()) {
      stickers.push({
        hash: entry.hash,
        filepath: join(this.stickerCacheDir, entry.filepath),
        sender: entry.sender,
        senderName: entry.senderName,
        chatId: entry.chatId,
        timestamp: new Date(entry.timestamp),
        isAnimated: entry.isAnimated,
        context: entry.context,
        description: entry.description,
      })
    }
    // Sort by timestamp, newest first
    return stickers.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
  }

  /**
   * Get a sticker by hash
   */
  getSticker(hash: string): CachedSticker | undefined {
    const entry = this.stickerIndex.get(hash)
    if (!entry) return undefined
    
    return {
      hash: entry.hash,
      filepath: join(this.stickerCacheDir, entry.filepath),
      sender: entry.sender,
      senderName: entry.senderName,
      chatId: entry.chatId,
      timestamp: new Date(entry.timestamp),
      isAnimated: entry.isAnimated,
      context: entry.context,
      description: entry.description,
    }
  }

  /**
   * Update a sticker's description
   */
  setStickerDescription(hash: string, description: string): boolean {
    const entry = this.stickerIndex.get(hash)
    if (!entry) return false
    
    entry.description = description
    this.stickerIndexDirty = true
    this.saveStickerIndex()
    return true
  }

  /**
   * Get stickers that need descriptions
   */
  getStickersNeedingDescription(): CachedSticker[] {
    return this.getStickers().filter(s => !s.description)
  }

  /**
   * Send a sticker by hash
   */
  async sendSticker(
    channelId: string,
    stickerHash: string,
    replyToMessageId?: string
  ): Promise<string[]> {
    if (!this.socket) throw new Error('WhatsApp not connected')
    
    const sticker = this.getSticker(stickerHash)
    if (!sticker) {
      throw new Error(`Sticker not found: ${stickerHash}`)
    }
    
    if (!existsSync(sticker.filepath)) {
      throw new Error(`Sticker file not found: ${sticker.filepath}`)
    }
    
    await this.delay(this.config.rateLimiting.minDelayMs)
    
    const buffer = readFileSync(sticker.filepath)
    
    const quoted = replyToMessageId 
      ? await this.getQuotedMessage(channelId, replyToMessageId)
      : undefined
    
    const result = await retryWhatsApp(async () => {
      return this.socket!.sendMessage(channelId, {
        sticker: buffer,
        isAnimated: sticker.isAnimated,
      }, quoted ? { quoted } : undefined)
    })
    
    if (result?.key?.id) {
      const botPhone = this.getBotUserId() || ''
      const waMessage: WhatsAppMessage = {
        id: result.key.id,
        chatId: channelId,
        sender: this.getBotJid(),
        senderName: botPhone || 'Assistant',
        senderPhone: botPhone,
        content: `[Sticker: ${stickerHash.slice(0, 8)}...]`,
        timestamp: new Date(),
        isFromMe: true,
      }
      this.messageStore.add(waMessage)
    }
    
    return result?.key?.id ? [result.key.id] : []
  }

  /**
   * Send a sticker from a file path or buffer
   */
  async sendStickerFromFile(
    channelId: string,
    source: string | Buffer,
    replyToMessageId?: string
  ): Promise<string[]> {
    if (!this.socket) throw new Error('WhatsApp not connected')
    
    await this.delay(this.config.rateLimiting.minDelayMs)
    
    const buffer = typeof source === 'string' ? readFileSync(source) : source
    
    const quoted = replyToMessageId 
      ? await this.getQuotedMessage(channelId, replyToMessageId)
      : undefined
    
    const result = await retryWhatsApp(async () => {
      return this.socket!.sendMessage(channelId, {
        sticker: buffer,
      }, quoted ? { quoted } : undefined)
    })
    
    return result?.key?.id ? [result.key.id] : []
  }

  // ============================================================================
  // Name Cache - Maps phone/JID to display names for better LLM context
  // ============================================================================

  private loadNameCache(): void {
    if (!existsSync(this.nameCachePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.nameCachePath, 'utf-8')) as Record<string, string>
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string' && value.trim()) {
          this.nameCache.set(key, value)
        }
      }
      console.log(`Loaded ${this.nameCache.size} cached display names`)
    } catch (error) {
      console.warn('Failed to load name cache:', error)
    }
  }

  private saveNameCache(): void {
    try {
      mkdirSync(dirname(this.nameCachePath), { recursive: true })
      const data = Object.fromEntries(this.nameCache)
      writeFileSync(this.nameCachePath, JSON.stringify(data, null, 2))
    } catch (error) {
      console.warn('Failed to save name cache:', error)
    }
  }

  /**
   * Update name cache with a new mapping
   * Only updates if the new name is "better" (non-phone, non-empty)
   */
  private updateNameCache(jidOrPhone: string, name: string): void {
    if (!name || !name.trim()) return
    
    // Extract phone from JID for consistent key
    const phone = jidOrPhone.includes('@') ? parseJid(jidOrPhone).phone : jidOrPhone
    if (!phone) return
    
    // Don't cache if name looks like a phone number
    if (/^\+?\d[\d\s-]{8,}$/.test(name.trim())) return
    
    const existing = this.nameCache.get(phone)
    if (!existing || existing !== name) {
      this.nameCache.set(phone, name.trim())
      this.nameCacheDirty = true
    }
  }

  /**
   * Get display name for a JID/phone, falling back to phone number
   */
  private getDisplayName(jidOrPhone: string, fallbackName?: string): string {
    const phone = jidOrPhone.includes('@') ? parseJid(jidOrPhone).phone : jidOrPhone
    
    // Try cache first
    const cached = phone ? this.nameCache.get(phone) : undefined
    if (cached) return cached
    
    // Use fallback if it's not a phone number
    if (fallbackName && !/^\+?\d[\d\s-]{8,}$/.test(fallbackName.trim())) {
      return fallbackName.trim()
    }
    
    // Last resort: use phone number
    return phone || jidOrPhone
  }

  /**
   * Fetch and cache participant names from a group
   */
  private async fetchGroupParticipantNames(chatId: string): Promise<void> {
    if (!this.socket || !isGroupMessage(chatId)) return
    
    try {
      const metadata = await this.socket.groupMetadata(chatId)
      for (const participant of metadata.participants) {
        // participant.id is the JID, participant.name is optional
        if (participant.name) {
          this.updateNameCache(participant.id, participant.name)
        }
      }
      if (this.nameCacheDirty) {
        this.saveNameCache()
        this.nameCacheDirty = false
      }
    } catch (e) {
      // Group metadata fetch can fail for various reasons
      console.warn(`Failed to fetch group metadata for ${chatId}:`, e)
    }
  }

  private async cacheImage(
    attachmentKey: string,
    imageMessage: proto.Message.IImageMessage,
    fallbackContentType: string,
    width?: number,
    height?: number
  ): Promise<CachedImage | null> {
    if (this.imageCache.has(attachmentKey)) {
      return this.imageCache.get(attachmentKey)!
    }

    const cachedEntry = this.mediaIndex.get(attachmentKey)
    if (cachedEntry) {
      const filepath = join(this.mediaCacheDir, cachedEntry.filename)
      if (existsSync(filepath)) {
        try {
          const buffer = readFileSync(filepath)
          const cached: CachedImage = {
            url: attachmentKey,
            data: buffer,
            mediaType: cachedEntry.mediaType,
            hash: cachedEntry.filename.split('.')[0] || '',
            width: cachedEntry.width,
            height: cachedEntry.height,
            tokenEstimate: cachedEntry.tokenEstimate,
          }
          this.imageCache.set(attachmentKey, cached)
          return cached
        } catch (error) {
          console.warn('Failed to read cached WhatsApp image:', error)
        }
      }
    }

    try {
      const stream = await downloadContentFromMessage(imageMessage, 'image')
      const buffer = await toBuffer(stream)
      const detectedType = this.detectImageType(buffer)
      const mediaType = detectedType || imageMessage.mimetype || fallbackContentType

      const hash = createHash('sha256').update(buffer).digest('hex')
      const ext = mediaType.split('/')[1] || 'jpg'
      const filename = `${hash}.${ext}`
      const filepath = join(this.mediaCacheDir, filename)

      mkdirSync(this.mediaCacheDir, { recursive: true })
      if (!existsSync(filepath)) {
        writeFileSync(filepath, buffer)
      }

      const safeWidth = width && width > 0 ? width : 1024
      const safeHeight = height && height > 0 ? height : 1024
      const maxDim = 1568
      const scale = Math.min(1, maxDim / Math.max(safeWidth, safeHeight))
      const scaledWidth = Math.floor(safeWidth * scale)
      const scaledHeight = Math.floor(safeHeight * scale)
      const tokenEstimate = Math.ceil((scaledWidth * scaledHeight) / 750)

      const cached: CachedImage = {
        url: attachmentKey,
        data: buffer,
        mediaType,
        hash,
        width: scaledWidth,
        height: scaledHeight,
        tokenEstimate,
      }

      this.imageCache.set(attachmentKey, cached)
      this.mediaIndex.set(attachmentKey, {
        filename,
        mediaType,
        width: scaledWidth,
        height: scaledHeight,
        tokenEstimate,
      })
      this.mediaIndexDirty = true

      return cached
    } catch (error) {
      console.warn('Failed to cache WhatsApp image:', error)
      return null
    }
  }

  private async cacheDocument(
    attachmentKey: string,
    messageId: string,
    documentMessage: proto.Message.IDocumentMessage,
    contentType: string,
    size: number,
    filename: string
  ): Promise<CachedDocument | null> {
    const cached = this.documentCache.get(attachmentKey)
    if (cached) {
      return cached
    }

    if (size > MAX_TEXT_ATTACHMENT_BYTES * 4) {
      return null
    }

    try {
      const stream = await downloadContentFromMessage(documentMessage, 'document')
      let buffer = await toBuffer(stream)
      let truncated = false

      if (buffer.length > MAX_TEXT_ATTACHMENT_BYTES) {
        buffer = buffer.slice(0, MAX_TEXT_ATTACHMENT_BYTES)
        truncated = true
      }

      const text = buffer.toString('utf-8')
      const document: CachedDocument = {
        messageId,
        url: attachmentKey,
        filename,
        contentType,
        size,
        text,
        truncated,
      }

      this.documentCache.set(attachmentKey, document)
      this.documentIndexDirty = true
      return document
    } catch (error) {
      console.warn('Failed to cache WhatsApp document:', error)
      return null
    }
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
    // Resolve @mentions before splitting to preserve mention context
    const { text: resolvedContent, mentions } = this.resolveMentionsForOutgoing(sanitized, channelId)
    const chunks = this.splitMessage(resolvedContent, 4000)
    const messageIds: string[] = []

    console.log(`[sendMessage] Sending to ${channelId}, replyTo=${replyToMessageId}, chunks=${chunks.length}, mentions=${mentions.length}`)

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!
      
      // Only include mentions that appear in this chunk
      const chunkMentions = mentions.filter(jid => {
        const phone = parseJid(jid).phone
        return phone && chunk.includes(`@${phone}`)
      })
      
      const quoted = (replyToMessageId && i === 0) 
        ? await this.getQuotedMessage(channelId, replyToMessageId)
        : undefined
      
      console.log(`[sendMessage] Chunk ${i}, quoted=${!!quoted}, chunkMentions=${chunkMentions.length}`)
      
      const result = await retryWhatsApp(async () => {
        return this.socket!.sendMessage(
          channelId,
          {
            text: chunk,
            mentions: chunkMentions.length > 0 ? chunkMentions : undefined,
          },
          quoted ? { quoted } : undefined
        )
      })

      if (result?.key?.id) {
        messageIds.push(result.key.id)
        
        // Use phone number as sender name to avoid stop sequence conflicts
        // The bot's configured name (e.g., "Ujang Lifestyle") is used in the LLM context via config.innerName
        const botPhone = this.getBotUserId() || ''
        const waMessage: WhatsAppMessage = {
          id: result.key.id,
          chatId: channelId,
          sender: this.getBotJid(),
          senderName: botPhone || 'Assistant',
          senderPhone: botPhone,
          content: chunk,
          timestamp: new Date(),
          isFromMe: true,
        }
        this.messageStore.add(waMessage)
      }

      if (chunks.length > 1 && i < chunks.length - 1) {
        await this.delay(300)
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

    // Resolve mentions in caption
    const { text: resolvedCaption, mentions } = this.resolveMentionsForOutgoing(content, channelId)

    const quoted = replyToMessageId 
      ? await this.getQuotedMessage(channelId, replyToMessageId)
      : undefined
    const options: MiscMessageGenerationOptions | undefined = quoted ? { quoted } : undefined

    // Send as document with text content converted to Buffer
    const result = await retryWhatsApp(async () => {
      return this.socket!.sendMessage(channelId, {
        document: Buffer.from(attachment.content, 'utf-8'),
        fileName: attachment.name,
        mimetype: 'text/plain',
        caption: resolvedCaption || undefined,
        mentions: mentions.length > 0 ? mentions : undefined,
      }, options)
    })

    if (result?.key?.id) {
      const botPhone = this.getBotUserId() || ''
      const waMessage: WhatsAppMessage = {
        id: result.key.id,
        chatId: channelId,
        sender: this.getBotJid(),
        senderName: botPhone || 'Assistant',
        senderPhone: botPhone,
        content: `[${attachment.name}] ${content}`,
        timestamp: new Date(),
        isFromMe: true,
      }
      this.messageStore.add(waMessage)
    }

    return result?.key?.id ? [result.key.id] : []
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

    const quoted = replyToMessageId 
      ? await this.getQuotedMessage(channelId, replyToMessageId)
      : undefined
    const options: MiscMessageGenerationOptions | undefined = quoted ? { quoted } : undefined

    const result = await retryWhatsApp(async () => {
      if (isImage) {
        return this.socket!.sendMessage(channelId, {
          image: attachment.data,
          caption: content || undefined,
        }, options)
      } else if (isVideo) {
        return this.socket!.sendMessage(channelId, {
          video: attachment.data,
          caption: content || undefined,
        }, options)
      } else if (isAudio) {
        return this.socket!.sendMessage(channelId, {
          audio: attachment.data,
        }, options)
      } else {
        return this.socket!.sendMessage(channelId, {
          document: attachment.data,
          fileName: attachment.filename,
          mimetype: attachment.contentType,
          caption: content || undefined,
        }, options)
      }
    })

    return result?.key?.id ? [result.key.id] : []
  }

  async sendWebhook(channelId: string, content: string, username: string): Promise<void> {
    await this.sendMessage(channelId, `*${username}*: ${content}`)
  }

  private async getQuotedMessage(chatId: string, messageId: string): Promise<proto.IWebMessageInfo | undefined> {
    const msg = this.messageStore.getMessage(chatId, messageId)
    if (!msg) {
      console.log(`[getQuotedMessage] Message not found in store: chatId=${chatId}, messageId=${messageId}`)
      return undefined
    }

    console.log(`[getQuotedMessage] Found message to quote: ${messageId}, content: ${msg.content?.substring(0, 50)}, hasRaw: ${!!msg.rawMessage}`)
    
    // Use the raw message if available for proper quoting
    const messageContent = msg.rawMessage as proto.IMessage | undefined
    
    return {
      key: {
        remoteJid: chatId,
        id: messageId,
        fromMe: msg.isFromMe,
        participant: msg.sender, // Include sender for group messages
      },
      message: messageContent || { conversation: msg.content || '' }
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
      await retryWhatsApp(async () => {
        return this.socket!.sendMessage(channelId, {
          delete: {
            remoteJid: channelId,
            id: messageId,
            fromMe: true
          }
        })
      })
      this.messageStore.deleteMessage(channelId, messageId)
    } catch (e) {
      console.warn('Failed to delete message (may not be own message):', e)
    }
  }

  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    if (!this.socket) return

    try {
      await retryWhatsApp(async () => {
        return this.socket!.sendMessage(channelId, {
          react: {
            text: emoji,
            key: {
              remoteJid: channelId,
              id: messageId,
            }
          }
        })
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
        const metadata = await retryWhatsApp(async () => {
          return this.socket!.groupMetadata(channelId)
        })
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
