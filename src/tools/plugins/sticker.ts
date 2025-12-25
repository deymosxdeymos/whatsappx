/**
 * Sticker Plugin
 * 
 * Provides tools for the LLM to send stickers.
 * Injects available stickers into context so the bot can use them naturally.
 * Currently only works with WhatsApp connector.
 */

import { ToolPlugin, PluginContext, PluginStateContext, ContextInjection } from './types.js'
import { createLogger } from '../../utils/logger.js'

const logger = createLogger({ plugin: 'sticker' })

// Extended context with sticker support (provided by WhatsApp connector)
interface StickerContext extends PluginContext {
  listStickers?: () => Array<{
    hash: string
    senderName: string
    context?: string
    isAnimated: boolean
    description?: string
    filepath?: string
  }>
  sendSticker?: (hash: string) => Promise<string[]>
  setStickerDescription?: (hash: string, description: string) => boolean
}

const stickerPlugin: ToolPlugin = {
  name: 'sticker',
  description: 'Send stickers from the chat sticker library',
  tools: [
    {
      name: 'send_sticker',
      description: 'Send a sticker from the library. Check the sticker library in your context to see available stickers and their descriptions.',
      inputSchema: {
        type: 'object',
        properties: {
          hash: {
            type: 'string',
            description: 'The hash of the sticker to send',
          },
        },
        required: ['hash'],
      },
      handler: async (input: { hash: string }, context: StickerContext) => {
        if (!context.sendSticker) {
          return { error: 'Sticker support not available on this platform' }
        }
        
        if (!input.hash) {
          return { error: 'Sticker hash is required' }
        }
        
        try {
          const messageIds = await context.sendSticker(input.hash)
          return { 
            success: true, 
            message: 'Sticker sent',
            messageIds,
          }
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e)
          return { error: `Failed to send sticker: ${error}` }
        }
      },
    },
    {
      name: 'label_sticker',
      description: 'Add or update a description for a sticker so you can remember what it looks like.',
      inputSchema: {
        type: 'object',
        properties: {
          hash: {
            type: 'string',
            description: 'The hash of the sticker to describe',
          },
          description: {
            type: 'string',
            description: 'Short description of what the sticker looks like (e.g., "laughing cat", "thumbs up", "crying face")',
          },
        },
        required: ['hash', 'description'],
      },
      handler: async (input: { hash: string; description: string }, context: StickerContext) => {
        if (!context.setStickerDescription) {
          return { error: 'Sticker description not available on this platform' }
        }
        
        if (!input.hash || !input.description) {
          return { error: 'Both hash and description are required' }
        }
        
        const success = context.setStickerDescription(input.hash, input.description)
        if (success) {
          return { success: true, message: `Sticker labeled as "${input.description}"` }
        } else {
          return { error: 'Sticker not found' }
        }
      },
    },
  ],
  
  /**
   * Inject available stickers into context so the bot can use them naturally
   */
  getContextInjections: async (context: PluginStateContext): Promise<ContextInjection[]> => {
    const stickerContext = context as StickerContext
    
    if (!stickerContext.listStickers) {
      logger.debug('No listStickers method available')
      return []
    }
    
    const stickers = stickerContext.listStickers()
    
    if (stickers.length === 0) {
      return []
    }
    
    // Format stickers for context injection - prioritize those with descriptions
    const described = stickers.filter(s => s.description)
    const undescribed = stickers.filter(s => !s.description)
    
    let content = `[Sticker Library - ${stickers.length} stickers]
You can send stickers using send_sticker when it fits the conversation naturally.

`
    
    if (described.length > 0) {
      content += `Labeled stickers:\n`
      for (const s of described) {
        content += `- "${s.description}" [${s.hash}]\n`
      }
    }
    
    if (undescribed.length > 0) {
      content += `\nUnlabeled stickers (${undescribed.length}):\n`
      for (const s of undescribed) {
        const ctx = s.context ? s.context.split('\n').slice(0, 2).join('; ') : 'no context'
        content += `- [${s.hash}] from ${s.senderName}, context: ${ctx}\n`
      }
      content += `\nYou can label stickers using label_sticker after someone tells you what they look like.`
    }
    
    logger.debug({ stickerCount: stickers.length, described: described.length }, 'Injecting sticker library into context')
    
    return [{
      id: 'sticker-library',
      content,
      targetDepth: 50,  // Place fairly deep in context
      priority: -10,    // Low priority
      asSystem: true,
    }]
  },
}

export default stickerPlugin
