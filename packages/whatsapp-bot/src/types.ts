/**
 * Types for WhatsApp bot
 */

export interface Event {
  type: EventType
  channelId: string
  guildId: string
  data: unknown
  timestamp: Date
}

export type EventType = 
  | 'message' 
  | 'reaction' 
  | 'edit' 
  | 'delete' 
  | 'self_activation'
  | 'timer' 
  | 'internal'
