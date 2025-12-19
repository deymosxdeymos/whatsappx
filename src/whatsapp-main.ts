/**
 * Chapter3 - WhatsApp Bot
 * Main entry point for WhatsApp
 */

// import { join } from 'path'
import { EventQueue } from './agent/event-queue.js'
import { AgentLoop } from './agent/loop.js'
import { ChannelStateManager } from './agent/state-manager.js'
import { WhatsAppConnector } from './whatsapp/connector.js'
import { ConfigSystem } from './config/system.js'
import { ContextBuilder } from './context/builder.js'
import { LLMMiddleware } from './llm/middleware.js'
import { AnthropicProvider } from './llm/providers/anthropic.js'
import { OpenAIProvider } from './llm/providers/openai.js'
import { OpenAICompletionsProvider } from './llm/providers/openai-completions.js'
import { OpenRouterProvider } from './llm/providers/openrouter.js'
import { ToolSystem } from './tools/system.js'
import { logger } from './utils/logger.js'

async function main() {
  try {
    logger.info('Starting Chapter3 WhatsApp bot')

    // Get configuration paths
    const configPath = process.env.CONFIG_PATH || './config'
    const toolsPath = process.env.TOOLS_PATH || './tools'
    const cachePath = process.env.CACHE_PATH || './cache'
    const botName = process.env.BOT_NAME || 'whatsapp-bot'

    logger.info({ configPath, toolsPath, cachePath, botName }, 'Configuration loaded')

    // Initialize components
    const queue = new EventQueue()
    const stateManager = new ChannelStateManager()
    const configSystem = new ConfigSystem(configPath)
    const contextBuilder = new ContextBuilder()
    const llmMiddleware = new LLMMiddleware()
    const toolSystem = new ToolSystem(toolsPath)

    // Load vendor configs and register providers
    const vendorConfigs = configSystem.loadVendors()
    llmMiddleware.setVendorConfigs(vendorConfigs)

    // Register providers for each vendor
    for (const [vendorName, vendorConfig] of Object.entries(vendorConfigs)) {
      const config = vendorConfig.config

      // Anthropic provider
      if (config?.anthropic_api_key) {
        const provider = new AnthropicProvider(config.anthropic_api_key)
        llmMiddleware.registerProvider(provider, vendorName)
        logger.info({ vendorName }, 'Registered Anthropic provider')
      }

      // OpenAI-compatible provider (chat completions)
      if (config?.openai_api_key) {
        const baseUrl = config.openai_base_url || config.api_base
        if (!baseUrl) {
          logger.warn({ vendorName }, 'Skipping OpenAI vendor without api_base')
          continue
        }
        const provider = new OpenAIProvider({
          apiKey: config.openai_api_key,
          baseUrl,
        })
        llmMiddleware.registerProvider(provider, vendorName)
        logger.info({ vendorName, baseUrl }, 'Registered OpenAI provider')
      }

      // OpenAI Completions provider (base models)
      if (config?.openai_completions_api_key) {
        const baseUrl = config.openai_completions_base_url || config.openai_base_url || config.api_base
        if (!baseUrl) {
          logger.warn({ vendorName }, 'Skipping OpenAI Completions vendor without base_url')
          continue
        }
        const provider = new OpenAICompletionsProvider({
          apiKey: config.openai_completions_api_key,
          baseUrl,
        })
        llmMiddleware.registerProvider(provider, vendorName)
        logger.info({ vendorName, baseUrl }, 'Registered OpenAI Completions provider')
      }

      // OpenRouter provider
      if (config?.openrouter_api_key) {
        const baseUrl = config.openrouter_base_url || 'https://openrouter.ai/api/v1'
        const provider = new OpenRouterProvider({
          apiKey: config.openrouter_api_key,
          baseUrl,
        })
        llmMiddleware.registerProvider(provider, vendorName)
        logger.info({ vendorName, baseUrl }, 'Registered OpenRouter provider')
      }
    }

    // Initialize WhatsApp connector
    const connector = new WhatsAppConnector(queue, configPath)

    await connector.start()

    // Wait for connection and get bot identity
    // WhatsApp connector sets phone number after QR scan
    let attempts = 0
    const maxAttempts = 120  // 2 minutes for QR scan
    
    while (!connector.getBotUserId() && attempts < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 1000))
      attempts++
    }

    const botUserId = connector.getBotUserId()
    if (!botUserId) {
      throw new Error('Failed to connect to WhatsApp - QR code not scanned in time')
    }

    logger.info({ botUserId, botName }, 'WhatsApp bot identity established')

    // Create and start agent loop
    // Note: AgentLoop expects DiscordConnector but WhatsAppConnector has compatible interface
    const agentLoop = new AgentLoop(
      botName,
      queue,
      connector as any,  // Type assertion - interface is compatible
      stateManager,
      configSystem,
      contextBuilder,
      llmMiddleware,
      toolSystem
    )

    // Set bot's user ID for mention detection
    agentLoop.setBotUserId(botUserId)

    // Handle shutdown
    const shutdown = async (signal: string) => {
      logger.info({ signal }, 'Shutting down WhatsApp bot')

      agentLoop.stop()
      await connector.close()
      await toolSystem.close()

      process.exit(0)
    }

    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))

    // Start the loop
    logger.info('WhatsApp bot is running!')
    await agentLoop.run()

  } catch (error) {
    console.error('Fatal error:', error)
    logger.fatal({ error }, 'Fatal error')
    process.exit(1)
  }
}

// Run
main().catch((error) => {
  console.error('Unhandled error:', error)
  process.exit(1)
})
