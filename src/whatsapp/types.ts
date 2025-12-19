/**
 * WhatsApp-specific types
 */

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
  senderName: string
  content: string
  timestamp: Date
  isFromMe: boolean
  quotedMessageId?: string
  mediaType?: 'image' | 'video' | 'audio' | 'document'
  mediaUrl?: string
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
  pinnedConfigs: string[]  // From file-based config
  images: CachedImage[]
  documents: CachedDocument[]
  guildId: string  // chatId
  inheritanceInfo?: {
    parentChannelId?: string
    historyOriginChannelId?: string
  }
}

export interface CachedImage {
  url: string
  data: Buffer
  mediaType: string
  hash: string
  width?: number
  height?: number
  tokenEstimate?: number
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
