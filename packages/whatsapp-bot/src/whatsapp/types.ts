/**
 * WhatsApp-specific types
 */

export interface CachedImage {
  url: string
  data: Buffer
  mediaType: string
  hash: string
  width?: number
  height?: number
  tokenEstimate?: number
}

export interface CachedSticker {
  hash: string
  filepath: string
  sender: string
  senderName: string
  chatId: string
  timestamp: Date
  isAnimated: boolean
  // Context: surrounding messages to help understand when/why the sticker was used
  context?: string
  // AI-generated description of what the sticker looks like
  description?: string
}

export interface CachedDocument {
  messageId: string
  url: string
  filename: string
  contentType?: string
  size: number
  text: string
  truncated?: boolean
}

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

export interface WhatsAppMessage {
  id: string
  chatId: string  // JID (e.g., "1234567890@s.whatsapp.net" or "group@g.us")
  sender: string  // JID of sender
  senderName: string  // Display name (pushName or contact name)
  senderPhone: string  // Phone number for fallback
  content: string
  timestamp: Date
  isFromMe: boolean
  quotedMessageId?: string
  mediaType?: 'image' | 'video' | 'audio' | 'document'
  mediaUrl?: string
  // Raw proto message for getMessage callback (required for message decryption)
  rawMessage?: unknown
}

/**
 * Converted to match DiscordMessage interface for compatibility with AgentLoop
 */
export interface WhatsAppDiscordMessage {
  id: string
  channelId: string  // chatId
  guildId: string    // chatId (WhatsApp has no guilds)
  author: {
    id: string
    username: string
    displayName: string
    bot: boolean
  }
  content: string
  timestamp: Date
  attachments: WhatsAppAttachment[]
  reactions: Array<{ emoji: string; count: number }>
  mentions: string[]
  referencedMessage?: string
}

export interface WhatsAppAttachment {
  id: string
  url: string
  filename: string
  contentType?: string
  size: number
  width?: number
  height?: number
}

/**
 * Context matching DiscordContext interface
 */
export interface WhatsAppContext {
  messages: WhatsAppDiscordMessage[]
  pinnedConfigs: string[]
  images: CachedImage[]
  documents: CachedDocument[]
  guildId: string
  inheritanceInfo?: {
    parentChannelId?: string
    historyOriginChannelId?: string
  }
}
