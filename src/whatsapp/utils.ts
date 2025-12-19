/**
 * WhatsApp utility functions
 */

/**
 * Parse WhatsApp JID to extract phone number
 */
export function parseJid(jid: string): { phone: string; isGroup: boolean } {
  const isGroup = jid.endsWith('@g.us')
  const phone = jid.split('@')[0] || ''
  return { phone, isGroup }
}

/**
 * Format phone number to JID
 */
export function toJid(phone: string, isGroup = false): string {
  const suffix = isGroup ? '@g.us' : '@s.whatsapp.net'
  return `${phone.replace(/[^0-9]/g, '')}${suffix}`
}

/**
 * Extract display name from WhatsApp contact
 */
export function getDisplayName(
  jid: string,
  pushName?: string,
  contactName?: string
): string {
  return contactName || pushName || parseJid(jid).phone
}

/**
 * Check if message is from a group
 */
export function isGroupMessage(jid: string): boolean {
  return jid.endsWith('@g.us')
}

/**
 * Sanitize content for WhatsApp (convert Discord markdown)
 */
export function sanitizeForWhatsApp(content: string): string {
  return content
    .replace(/\*\*(.*?)\*\*/g, '*$1*')  // Discord bold → WhatsApp bold
    .replace(/__(.*?)__/g, '_$1_')       // Discord underline → WhatsApp italic
    .replace(/```(\w*)\n?([\s\S]*?)```/g, '```$2```')  // Keep code blocks
}

/**
 * Sanitize chat ID for use in filenames
 */
export function sanitizeChatIdForFilename(chatId: string): string {
  return chatId.replace(/[^a-zA-Z0-9]/g, '_')
}
