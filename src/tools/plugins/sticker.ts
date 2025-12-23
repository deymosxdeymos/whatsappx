/**
 * Sticker Plugin
 * 
 * Provides tools for the LLM to list and send stickers.
 * Currently only works with WhatsApp connector.
 */

import { ToolPlugin, PluginContext } from './types.js'

// Extended context with sticker support (provided by WhatsApp connector)
interface StickerContext extends PluginContext {
  listStickers?: () => Array<{
    hash: string
    senderName: string
    context?: string
    isAnimated: boolean
  }>
  sendSticker?: (hash: string) => Promise<string[]>
}

const stickerPlugin: ToolPlugin = {
  name: 'sticker',
  description: 'List and send stickers from the chat sticker library',
  tools: [
    {
      name: 'list_stickers',
      description: 'List available stickers from the chat sticker library. Returns stickers with their hash, who sent them, and context about when/why they were used. Use this to find appropriate stickers to send.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of stickers to return (default: 20)',
          },
        },
        required: [],
      },
      handler: async (input: { limit?: number }, context: StickerContext) => {
        if (!context.listStickers) {
          return { error: 'Sticker support not available on this platform' }
        }
        
        const limit = input.limit || 20
        const stickers = context.listStickers().slice(0, limit)
        
        if (stickers.length === 0) {
          return { message: 'No stickers in library yet. Stickers are collected from chat messages.' }
        }
        
        return {
          count: stickers.length,
          stickers: stickers.map(s => ({
            hash: s.hash,
            from: s.senderName,
            animated: s.isAnimated,
            context: s.context || '(no context)',
          })),
        }
      },
    },
    {
      name: 'send_sticker',
      description: 'Send a sticker from the library. Use list_stickers first to see available stickers and their hashes.',
      inputSchema: {
        type: 'object',
        properties: {
          hash: {
            type: 'string',
            description: 'The hash of the sticker to send (from list_stickers)',
          },
        },
        required: ['hash'],
      },
      handler: async (input: { hash: string }, context: StickerContext) => {
        if (!context.sendSticker) {
          return { error: 'Sticker support not available on this platform' }
        }
        
        if (!input.hash) {
          return { error: 'Sticker hash is required. Use list_stickers to see available stickers.' }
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
  ],
}

export default stickerPlugin
