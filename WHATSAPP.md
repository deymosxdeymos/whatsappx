# WhatsApp Bot Implementation Plan (Revised)

## Overview

Add WhatsApp support **alongside** Discord (not replacing it) by:
1. Creating an abstract platform connector interface
2. Building a WhatsApp connector using Baileys
3. Adding a separate entry point for WhatsApp

**Key Principle**: Don't break Discord. Use adapters, not in-place renames.

---

## Known Limitations (Be Honest)

| Limitation | Impact | Mitigation |
|------------|--------|------------|
| **Shallow message history** | WhatsApp reliably fetches only ~24-48 hours | Accept shorter context window (50 messages max) |
| **No guilds** | Can't use guild-based config hierarchy | Use chat ID as both guild and channel |
| **No pinned messages** | Can't use pinned config like Discord | File-based config only |
| **Baileys instability** | WhatsApp may break the library anytime | Pin version, monitor releases, have fallback plan |
| **Session management** | Requires QR scan, sessions expire | Persist to disk, graceful re-auth prompts |
| **ToS gray area** | Baileys reverse-engineers WhatsApp | Use secondary number, rate limit aggressively |

---

## Phase 0: Design Decisions

### Decision 1: Guild ID for WhatsApp
WhatsApp has no guilds. We'll use:
```typescript
guildId = chatId  // Use chat ID as both guild and channel
```

### Decision 2: Type Strategy (Safe Approach)
**DO NOT rename `DiscordContext` in place.** Instead:
- Keep all Discord types as-is
- Create new `PlatformContext` interface that both extend
- Use adapters at boundaries

### Decision 3: Configuration Model
- **File-based only** for WhatsApp (no pinned messages)
- Per-chat config via `config/chats/{chatId}.yaml`
- Global WhatsApp config in `config/whatsapp.yaml`

### Decision 4: Baileys Risk Acceptance
We accept:
- ToS violation risk (use secondary number)
- Library instability (pin version, monitor)
- Session expiry (graceful re-auth)

If Baileys becomes unmaintainable, migration path is WhatsApp Cloud API ($0.01-0.05/msg).

---

## Phase 1: Platform Abstraction (Safe Refactoring)

### 1.1 Create Platform Connector Interface

**File: `src/platform/types.ts`**
```typescript
import { Event } from '../types.js'
import { EventQueue } from '../agent/event-queue.js'

// Minimal platform-agnostic context
export interface PlatformContext {
  messages: PlatformMessage[]
  images: CachedImage[]
  documents: CachedDocument[]
  chatId: string
  platformId: string  // 'discord' | 'whatsapp'
}

export interface PlatformMessage {
  id: string
  chatId: string
  author: {
    id: string
    username: string
    displayName: string
    isBot: boolean
  }
  content: string
  timestamp: Date
  attachments: PlatformAttachment[]
  replyTo?: string  // Message ID being replied to
}

export interface PlatformAttachment {
  id: string
  filename: string
  url: string
  contentType: string
  size: number
}

export interface CachedImage {
  url: string
  base64: string
  mediaType: string
}

export interface CachedDocument {
  url: string
  content: string
  filename: string
}

export interface FetchContextParams {
  chatId: string
  depth?: number
  beforeMessageId?: string
  afterMessageId?: string
}

export interface SendMessageOptions {
  replyTo?: string
  attachment?: {
    data: Buffer
    filename: string
    contentType: string
  }
}
```

**File: `src/platform/connector.ts`**
```typescript
import { EventQueue } from '../agent/event-queue.js'
import { 
  PlatformContext, 
  FetchContextParams, 
  SendMessageOptions 
} from './types.js'

export interface IPlatformConnector {
  // Lifecycle
  start(): Promise<void>
  stop(): Promise<void>
  
  // Identity
  getBotUserId(): string | undefined
  getBotUsername(): string | undefined
  getPlatformId(): 'discord' | 'whatsapp'
  
  // Event registration (platform handles internally)
  // Events are pushed to EventQueue passed in constructor
  
  // Context fetching
  fetchContext(params: FetchContextParams): Promise<PlatformContext>
  
  // Messaging
  sendMessage(
    chatId: string, 
    content: string, 
    options?: SendMessageOptions
  ): Promise<string[]>  // Returns message IDs
  
  // Indicators
  startTyping(chatId: string): Promise<void>
  stopTyping(chatId: string): Promise<void>
  
  // Optional platform-specific (implement as no-op if not supported)
  deleteMessage(chatId: string, messageId: string): Promise<void>
  addReaction(chatId: string, messageId: string, emoji: string): Promise<void>
  
  // Config (platform-specific)
  fetchChatConfig(chatId: string): Promise<string[]>  // Discord: pinned, WhatsApp: file
}
```

### 1.2 Create Discord Adapter (Wrapper)

**File: `src/platform/discord-adapter.ts`**
```typescript
import { DiscordConnector } from '../discord/connector.js'
import { IPlatformConnector } from './connector.js'
import { PlatformContext, FetchContextParams } from './types.js'

// Wraps existing DiscordConnector to implement IPlatformConnector
// This keeps Discord code UNCHANGED
export class DiscordPlatformAdapter implements IPlatformConnector {
  constructor(private discord: DiscordConnector) {}
  
  getPlatformId() { return 'discord' as const }
  
  async fetchContext(params: FetchContextParams): Promise<PlatformContext> {
    const discordContext = await this.discord.fetchContext({
      channelId: params.chatId,
      // ... map params
    })
    
    // Convert DiscordContext → PlatformContext
    return this.convertContext(discordContext)
  }
  
  private convertContext(dc: DiscordContext): PlatformContext {
    return {
      messages: dc.messages.map(m => ({
        id: m.id,
        chatId: m.channelId,
        author: {
          id: m.author.id,
          username: m.author.username,
          displayName: m.author.displayName,
          isBot: m.author.bot,
        },
        content: m.content,
        timestamp: m.timestamp,
        attachments: m.attachments.map(a => ({
          id: a.id,
          filename: a.filename,
          url: a.url,
          contentType: a.contentType,
          size: a.size,
        })),
        replyTo: m.referencedMessage,
      })),
      images: dc.images,
      documents: dc.documents,
      chatId: dc.messages[0]?.channelId ?? '',
      platformId: 'discord',
    }
  }
  
  // ... delegate other methods to this.discord
}
```

### 1.3 Update Agent Loop (Minimal Change)

**File: `src/agent/loop.ts`** - Change constructor parameter type only:
```typescript
// Before:
constructor(
  ...
  private connector: DiscordConnector,
  ...
)

// After:
import { IPlatformConnector } from '../platform/connector.js'

constructor(
  ...
  private connector: IPlatformConnector,
  ...
)
```

The rest of AgentLoop uses connector methods that IPlatformConnector defines.

---

## Phase 2: WhatsApp Connector Implementation

### 2.1 WhatsApp Types

**File: `src/whatsapp/types.ts`**
```typescript
export interface WhatsAppConfig {
  session: {
    path: string  // Where to store auth credentials
  }
  messageCache: {
    maxMessagesPerChat: number
    persistPath: string
  }
  chatWhitelist?: string[]  // Empty = all chats allowed
  rateLimiting: {
    minDelayMs: number      // Min delay between messages
    typingDurationMs: number
  }
}

export interface WhatsAppSession {
  phoneNumber: string
  connectedAt: Date
  lastActivity: Date
}

// Baileys message converted to our format
export interface WhatsAppMessage {
  id: string
  chatId: string  // JID (e.g., "1234567890@s.whatsapp.net" or "group@g.us")
  sender: string  // JID of sender
  senderName: string
  content: string
  timestamp: Date
  isFromMe: boolean
  quotedMessageId?: string
  mediaType?: 'image' | 'video' | 'audio' | 'document'
  mediaUrl?: string
}
```

### 2.2 WhatsApp Utilities

**File: `src/whatsapp/utils.ts`**
```typescript
// Parse WhatsApp JID to extract phone number
export function parseJid(jid: string): { phone: string; isGroup: boolean } {
  const isGroup = jid.endsWith('@g.us')
  const phone = jid.split('@')[0]
  return { phone, isGroup }
}

// Format phone number to JID
export function toJid(phone: string, isGroup = false): string {
  const suffix = isGroup ? '@g.us' : '@s.whatsapp.net'
  return `${phone.replace(/[^0-9]/g, '')}${suffix}`
}

// Extract display name from WhatsApp contact
export function getDisplayName(
  jid: string, 
  pushName?: string, 
  contactName?: string
): string {
  return contactName || pushName || parseJid(jid).phone
}

// Check if message is from a group
export function isGroupMessage(jid: string): boolean {
  return jid.endsWith('@g.us')
}

// Sanitize content for WhatsApp (strip Discord markdown, etc.)
export function sanitizeForWhatsApp(content: string): string {
  return content
    .replace(/\*\*(.*?)\*\*/g, '*$1*')  // Discord bold → WhatsApp bold
    .replace(/__(.*?)__/g, '_$1_')       // Discord underline → WhatsApp italic
    .replace(/```(\w*)\n?([\s\S]*?)```/g, '```$2```')  // Keep code blocks
}
```

### 2.3 Message Store (Local Cache)

**File: `src/whatsapp/message-store.ts`**
```typescript
import { WhatsAppMessage } from './types.js'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'

export class MessageStore {
  private messages = new Map<string, WhatsAppMessage[]>()  // chatId → messages
  private maxPerChat: number
  private persistPath: string
  
  constructor(maxPerChat: number, persistPath: string) {
    this.maxPerChat = maxPerChat
    this.persistPath = persistPath
    this.loadFromDisk()
  }
  
  add(message: WhatsAppMessage): void {
    const chatMessages = this.messages.get(message.chatId) || []
    chatMessages.push(message)
    
    // Trim to max size
    if (chatMessages.length > this.maxPerChat) {
      chatMessages.splice(0, chatMessages.length - this.maxPerChat)
    }
    
    this.messages.set(message.chatId, chatMessages)
    this.persistToDisk()
  }
  
  getMessages(chatId: string, limit?: number): WhatsAppMessage[] {
    const msgs = this.messages.get(chatId) || []
    if (limit && msgs.length > limit) {
      return msgs.slice(-limit)
    }
    return msgs
  }
  
  private loadFromDisk(): void {
    const filePath = join(this.persistPath, 'messages.json')
    if (existsSync(filePath)) {
      try {
        const data = JSON.parse(readFileSync(filePath, 'utf-8'))
        this.messages = new Map(Object.entries(data))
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
}
```

### 2.4 Auth Handler

**File: `src/whatsapp/auth.ts`**
```typescript
import makeWASocket, { 
  DisconnectReason, 
  useMultiFileAuthState,
  WASocket 
} from '@whiskeysockets/baileys'
import qrcode from 'qrcode-terminal'
import { Boom } from '@hapi/boom'

export interface AuthCallbacks {
  onConnected: (phoneNumber: string) => void
  onDisconnected: (reason: string) => void
  onQRCode: (qr: string) => void
}

export async function createAuthenticatedSocket(
  sessionPath: string,
  callbacks: AuthCallbacks
): Promise<WASocket> {
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath)
  
  const socket = makeWASocket({
    auth: state,
    printQRInTerminal: false,  // We'll handle QR ourselves
  })
  
  // Handle connection updates
  socket.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update
    
    if (qr) {
      console.log('\n📱 Scan this QR code with WhatsApp:\n')
      qrcode.generate(qr, { small: true })
      callbacks.onQRCode(qr)
    }
    
    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut
      
      if (shouldReconnect) {
        callbacks.onDisconnected('Connection closed, reconnecting...')
        // Caller should handle reconnection
      } else {
        callbacks.onDisconnected('Logged out. Delete session and re-scan QR.')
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
```

### 2.5 Media Handler

**File: `src/whatsapp/media.ts`**
```typescript
import { WASocket, downloadMediaMessage } from '@whiskeysockets/baileys'
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { createHash } from 'crypto'

export class MediaHandler {
  private cachePath: string
  
  constructor(cachePath: string) {
    this.cachePath = cachePath
    mkdirSync(cachePath, { recursive: true })
  }
  
  async downloadImage(
    socket: WASocket, 
    message: any
  ): Promise<{ base64: string; mediaType: string } | null> {
    try {
      const buffer = await downloadMediaMessage(
        message,
        'buffer',
        {},
        { 
          logger: undefined as any,
          reuploadRequest: socket.updateMediaMessage 
        }
      )
      
      if (!buffer) return null
      
      // Cache to disk
      const hash = createHash('md5').update(buffer).digest('hex')
      const ext = this.getExtension(message.message)
      const filename = `${hash}.${ext}`
      const filePath = join(this.cachePath, filename)
      
      if (!existsSync(filePath)) {
        writeFileSync(filePath, buffer)
      }
      
      return {
        base64: buffer.toString('base64'),
        mediaType: `image/${ext}`,
      }
    } catch (e) {
      console.warn('Failed to download media:', e)
      return null
    }
  }
  
  private getExtension(messageContent: any): string {
    if (messageContent?.imageMessage) return 'jpg'
    if (messageContent?.videoMessage) return 'mp4'
    if (messageContent?.audioMessage) return 'ogg'
    if (messageContent?.documentMessage) {
      return messageContent.documentMessage.fileName?.split('.').pop() || 'bin'
    }
    return 'bin'
  }
}
```

### 2.6 Main WhatsApp Connector

**File: `src/whatsapp/connector.ts`**
```typescript
import makeWASocket, { WASocket, proto } from '@whiskeysockets/baileys'
import { EventQueue } from '../agent/event-queue.js'
import { Event } from '../types.js'
import { IPlatformConnector } from '../platform/connector.js'
import { 
  PlatformContext, 
  PlatformMessage,
  FetchContextParams, 
  SendMessageOptions 
} from '../platform/types.js'
import { WhatsAppConfig, WhatsAppMessage } from './types.js'
import { createAuthenticatedSocket } from './auth.js'
import { MessageStore } from './message-store.js'
import { MediaHandler } from './media.js'
import { parseJid, getDisplayName, sanitizeForWhatsApp, isGroupMessage } from './utils.js'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { parse as parseYaml } from 'yaml'

export class WhatsAppConnector implements IPlatformConnector {
  private socket: WASocket | null = null
  private phoneNumber: string | null = null
  private messageStore: MessageStore
  private mediaHandler: MediaHandler
  private typingTimers = new Map<string, NodeJS.Timeout>()
  private config: WhatsAppConfig
  
  constructor(
    private queue: EventQueue,
    private configPath: string
  ) {
    this.config = this.loadConfig()
    this.messageStore = new MessageStore(
      this.config.messageCache.maxMessagesPerChat,
      this.config.messageCache.persistPath
    )
    this.mediaHandler = new MediaHandler(
      join(this.config.messageCache.persistPath, 'media')
    )
  }
  
  private loadConfig(): WhatsAppConfig {
    const configFile = join(this.configPath, 'whatsapp.yaml')
    if (!existsSync(configFile)) {
      throw new Error(`WhatsApp config not found: ${configFile}`)
    }
    return parseYaml(readFileSync(configFile, 'utf-8'))
  }
  
  getPlatformId() { return 'whatsapp' as const }
  
  getBotUserId(): string | undefined {
    return this.phoneNumber ?? undefined
  }
  
  getBotUsername(): string | undefined {
    return this.phoneNumber ?? undefined
  }
  
  async start(): Promise<void> {
    console.log('🟢 Starting WhatsApp connector...')
    
    this.socket = await createAuthenticatedSocket(
      this.config.session.path,
      {
        onConnected: (phone) => {
          this.phoneNumber = phone
          console.log(`✅ WhatsApp connected as +${phone}`)
        },
        onDisconnected: (reason) => {
          console.warn(`⚠️ WhatsApp disconnected: ${reason}`)
          // Could implement auto-reconnect here
        },
        onQRCode: (qr) => {
          // QR already printed by auth.ts
        }
      }
    )
    
    this.setupEventHandlers()
  }
  
  async stop(): Promise<void> {
    if (this.socket) {
      this.socket.end(undefined)
      this.socket = null
    }
  }
  
  private setupEventHandlers(): void {
    if (!this.socket) return
    
    // Handle incoming messages
    this.socket.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return
      
      for (const msg of messages) {
        await this.handleIncomingMessage(msg)
      }
    })
  }
  
  private async handleIncomingMessage(msg: proto.IWebMessageInfo): Promise<void> {
    if (!msg.key.remoteJid || !msg.message) return
    
    // Skip messages from self (unless we want to track them)
    if (msg.key.fromMe) return
    
    const chatId = msg.key.remoteJid
    
    // Check whitelist
    if (this.config.chatWhitelist?.length) {
      if (!this.config.chatWhitelist.includes(chatId)) {
        return  // Chat not in whitelist
      }
    }
    
    // Extract text content
    const content = this.extractTextContent(msg.message)
    if (!content) return  // Skip non-text messages for now
    
    // Convert to our message format
    const waMessage: WhatsAppMessage = {
      id: msg.key.id!,
      chatId,
      sender: msg.key.participant || msg.key.remoteJid!,
      senderName: msg.pushName || parseJid(msg.key.participant || msg.key.remoteJid!).phone,
      content,
      timestamp: new Date((msg.messageTimestamp as number) * 1000),
      isFromMe: msg.key.fromMe || false,
      quotedMessageId: msg.message?.extendedTextMessage?.contextInfo?.stanzaId,
    }
    
    // Store message
    this.messageStore.add(waMessage)
    
    // Push event to queue
    const event: Event = {
      type: 'message',
      channelId: chatId,
      guildId: chatId,  // WhatsApp has no guilds, use chatId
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
  
  async fetchContext(params: FetchContextParams): Promise<PlatformContext> {
    const messages = this.messageStore.getMessages(
      params.chatId, 
      params.depth || 50
    )
    
    // Convert to platform format
    const platformMessages: PlatformMessage[] = messages.map(m => ({
      id: m.id,
      chatId: m.chatId,
      author: {
        id: m.sender,
        username: parseJid(m.sender).phone,
        displayName: m.senderName,
        isBot: false,  // WhatsApp doesn't distinguish bots
      },
      content: m.content,
      timestamp: m.timestamp,
      attachments: [],  // TODO: Handle media attachments
      replyTo: m.quotedMessageId,
    }))
    
    return {
      messages: platformMessages,
      images: [],  // TODO: Fetch cached images
      documents: [],
      chatId: params.chatId,
      platformId: 'whatsapp',
    }
  }
  
  async sendMessage(
    chatId: string, 
    content: string, 
    options?: SendMessageOptions
  ): Promise<string[]> {
    if (!this.socket) throw new Error('WhatsApp not connected')
    
    // Rate limiting
    await this.delay(this.config.rateLimiting.minDelayMs)
    
    // Sanitize content for WhatsApp
    const sanitized = sanitizeForWhatsApp(content)
    
    // Split long messages (WhatsApp limit ~65536 chars, but keep shorter)
    const chunks = this.splitMessage(sanitized, 4000)
    const messageIds: string[] = []
    
    for (const chunk of chunks) {
      const result = await this.socket.sendMessage(chatId, {
        text: chunk,
        ...(options?.replyTo && {
          quoted: { key: { id: options.replyTo, remoteJid: chatId } } as any
        })
      })
      
      if (result?.key?.id) {
        messageIds.push(result.key.id)
      }
      
      // Small delay between chunks
      if (chunks.length > 1) {
        await this.delay(500)
      }
    }
    
    return messageIds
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
      
      // Find good split point (newline or space)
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
  
  async startTyping(chatId: string): Promise<void> {
    if (!this.socket) return
    
    // Clear existing timer
    this.stopTyping(chatId)
    
    try {
      await this.socket.sendPresenceUpdate('composing', chatId)
      
      // Auto-stop after duration
      const timer = setTimeout(() => {
        this.stopTyping(chatId)
      }, this.config.rateLimiting.typingDurationMs)
      
      this.typingTimers.set(chatId, timer)
    } catch (e) {
      // Ignore typing errors
    }
  }
  
  async stopTyping(chatId: string): Promise<void> {
    const timer = this.typingTimers.get(chatId)
    if (timer) {
      clearTimeout(timer)
      this.typingTimers.delete(chatId)
    }
    
    if (this.socket) {
      try {
        await this.socket.sendPresenceUpdate('paused', chatId)
      } catch (e) {
        // Ignore
      }
    }
  }
  
  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    // WhatsApp: Can only delete own messages within time limit
    // Often fails, so just log and continue
    console.warn('deleteMessage not reliably supported on WhatsApp')
  }
  
  async addReaction(chatId: string, messageId: string, emoji: string): Promise<void> {
    if (!this.socket) return
    
    try {
      await this.socket.sendMessage(chatId, {
        react: {
          text: emoji,
          key: { id: messageId, remoteJid: chatId }
        }
      })
    } catch (e) {
      console.warn('Failed to add reaction:', e)
    }
  }
  
  async fetchChatConfig(chatId: string): Promise<string[]> {
    // WhatsApp: Load from file instead of pinned messages
    const configFile = join(this.configPath, 'chats', `${chatId.replace(/[^a-zA-Z0-9]/g, '_')}.yaml`)
    
    if (existsSync(configFile)) {
      return [readFileSync(configFile, 'utf-8')]
    }
    
    return []
  }
  
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  }
}
```

---

## Phase 3: Entry Point & Configuration

### 3.1 WhatsApp Main Entry Point

**File: `src/whatsapp-main.ts`**
```typescript
import { WhatsAppConnector } from './whatsapp/connector.js'
import { EventQueue } from './agent/event-queue.js'
import { AgentLoop } from './agent/loop.js'
import { ContextBuilder } from './context/builder.js'
import { LLMMiddleware } from './llm/middleware.js'
import { ToolSystem } from './tools/system.js'
import { ConfigSystem } from './config/system.js'
import { ChannelStateManager } from './state/manager.js'

async function main() {
  console.log('🚀 Starting WhatsApp Bot...')
  
  const configPath = process.env.CONFIG_PATH || './config'
  const cachePath = process.env.CACHE_PATH || './cache'
  
  // Initialize components
  const queue = new EventQueue()
  const connector = new WhatsAppConnector(queue, configPath)
  const configSystem = new ConfigSystem(configPath)
  const stateManager = new ChannelStateManager()
  const contextBuilder = new ContextBuilder(cachePath)
  const llmMiddleware = new LLMMiddleware()
  const toolSystem = new ToolSystem()
  
  // Load vendor configs (same as Discord)
  const sharedConfig = await configSystem.loadSharedConfig()
  llmMiddleware.setVendorConfigs(sharedConfig.vendors)
  
  // Create agent loop with WhatsApp connector
  const botId = 'whatsapp-bot'  // Or from config
  const agentLoop = new AgentLoop(
    botId,
    queue,
    connector,  // IPlatformConnector
    stateManager,
    configSystem,
    contextBuilder,
    llmMiddleware,
    toolSystem
  )
  
  // Start connector
  await connector.start()
  
  // Set bot identity after connection
  agentLoop.setBotUserId(connector.getBotUserId() || '')
  
  // Start processing loop
  console.log('✅ WhatsApp bot is running!')
  await agentLoop.run()
}

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n👋 Shutting down...')
  process.exit(0)
})

process.on('SIGTERM', () => {
  console.log('\n👋 Shutting down...')
  process.exit(0)
})

main().catch(console.error)
```

### 3.2 Example Configurations

**File: `config/whatsapp.yaml.example`**
```yaml
# WhatsApp Bot Configuration

session:
  path: "./cache/whatsapp-session"  # Auth credentials stored here

messageCache:
  maxMessagesPerChat: 50  # WhatsApp has limited history, keep it small
  persistPath: "./cache/whatsapp-messages"

# Rate limiting (be conservative to avoid bans)
rateLimiting:
  minDelayMs: 1000        # Min 1 second between messages
  typingDurationMs: 5000  # Show typing for 5 seconds

# Optional: Restrict to specific chats
# Leave empty to respond in all chats
chatWhitelist: []
  # - "1234567890@s.whatsapp.net"  # Individual chat
  # - "123456789-987654321@g.us"   # Group chat

# LLM Configuration (use free tier)
vendors:
  google:
    config:
      google_api_key: "${GOOGLE_API_KEY}"
    provides:
      - "gemini-*"
  
  # Alternative: Groq (free, fast)
  # groq:
  #   config:
  #     openai_api_key: "${GROQ_API_KEY}"
  #     openai_base_url: "https://api.groq.com/openai/v1"
  #   provides:
  #     - "llama-*"
  #     - "mixtral-*"
```

**File: `config/bots/whatsapp-bot.yaml.example`**
```yaml
# Bot personality configuration

name: "WhatsBot"
innerName: "WhatsBot"

# Model settings
continuationModel: "gemini-1.5-flash"
mode: "chat"  # WhatsApp works best with chat mode
temperature: 0.8
maxTokens: 2048

# Context settings (keep small for WhatsApp)
recencyWindowMessages: 50
recencyWindowCharacters: 20000
rollingThreshold: 20

# Features
toolsEnabled: true
toolOutputVisible: false
includeImages: false  # Start without images, add later

# Triggers
replyOnRandom: 0
replyOnName: true  # Reply when bot name mentioned

# System prompt
systemPrompt: |
  You are WhatsBot, a helpful assistant in a WhatsApp chat.
  Keep responses concise - WhatsApp users prefer shorter messages.
  Use emojis sparingly but appropriately.
  If you don't know something, say so clearly.
```

---

## Phase 4: Package & Scripts

### 4.1 Dependencies to Add

```bash
npm install @whiskeysockets/baileys qrcode-terminal @hapi/boom
npm install -D @types/qrcode-terminal
```

### 4.2 Package.json Scripts

```json
{
  "scripts": {
    "dev": "bun run src/main.ts",
    "whatsapp:dev": "bun run src/whatsapp-main.ts",
    "build": "tsc",
    "start": "node dist/main.js",
    "whatsapp:start": "node dist/whatsapp-main.js"
  }
}
```

---

## File Summary

### New Files to Create

```
src/
├── platform/
│   ├── types.ts              # PlatformContext, PlatformMessage, etc.
│   ├── connector.ts          # IPlatformConnector interface
│   ├── discord-adapter.ts    # Wraps DiscordConnector → IPlatformConnector
│   └── index.ts
├── whatsapp/
│   ├── connector.ts          # Main WhatsApp connector (~400 lines)
│   ├── types.ts              # WhatsApp-specific types (~50 lines)
│   ├── auth.ts               # QR code & session (~80 lines)
│   ├── message-store.ts      # Local message cache (~100 lines)
│   ├── media.ts              # Image/doc handling (~80 lines)
│   ├── utils.ts              # JID parsing, etc. (~50 lines)
│   └── index.ts
└── whatsapp-main.ts          # Entry point (~80 lines)

config/
├── whatsapp.yaml.example
└── bots/
    └── whatsapp-bot.yaml.example
```

### Files to Modify (Minimal)

| File | Change |
|------|--------|
| `src/agent/loop.ts` | Change connector type to `IPlatformConnector` |
| `package.json` | Add dependencies and scripts |

### Files NOT Modified (Safe)

- `src/types.ts` - Keep DiscordContext as-is
- `src/discord/connector.ts` - Unchanged
- `src/context/builder.ts` - Unchanged
- `src/llm/middleware.ts` - Unchanged
- `src/tools/system.ts` - Unchanged

---

## Testing Checklist

### Unit Tests
- [ ] JID parsing utilities
- [ ] Message sanitization (Discord → WhatsApp format)
- [ ] Message store persistence

### Integration Tests (Manual)
- [ ] Fresh start shows QR code
- [ ] QR scan connects successfully
- [ ] Session persists across restarts
- [ ] Bot receives messages in individual chat
- [ ] Bot receives messages in group chat
- [ ] Bot sends replies
- [ ] Typing indicator shows
- [ ] Long messages split correctly
- [ ] Rate limiting prevents spam

### Edge Cases
- [ ] Session expires → graceful re-auth prompt
- [ ] Network disconnection → reconnect
- [ ] Invalid chat ID → error handling
- [ ] Empty message → skip
- [ ] Media message → handle gracefully

---

## Deployment Notes

### Session Persistence
WhatsApp session must persist across restarts:
```bash
# Session files location
./cache/whatsapp-session/
├── creds.json           # Auth credentials
├── app-state-sync-*.json
└── pre-key-*.json
```

**Important**: Back up `creds.json` - losing it requires re-scanning QR.

### Docker Considerations
```dockerfile
# Mount session volume
volumes:
  - ./cache/whatsapp-session:/app/cache/whatsapp-session
```

### Monitoring
- Watch for "logged out" events
- Monitor message send failures
- Track rate limiting hits

---

## Risks & Mitigations (Revised)

| Risk | Severity | Mitigation |
|------|----------|------------|
| WhatsApp bans number | HIGH | Use secondary number, aggressive rate limiting, don't spam |
| Baileys breaks on WA update | HIGH | Pin version `@whiskeysockets/baileys@6.7.0`, monitor GitHub issues |
| Session expires | MEDIUM | Persist to disk, graceful re-auth flow, document for users |
| Shallow message history | MEDIUM | Accept limitation, use smaller context window |
| ToS violation | LOW | Personal use only, don't commercialize |

---

## Future Improvements

1. **WhatsApp Cloud API migration** - If Baileys becomes unmaintainable
2. **Image support** - Download and process WhatsApp images for vision models
3. **Voice message transcription** - Convert voice notes to text
4. **Status/presence** - Show online status
5. **Multi-bot support** - Multiple WhatsApp numbers
6. **Web UI for QR** - Instead of terminal QR code
