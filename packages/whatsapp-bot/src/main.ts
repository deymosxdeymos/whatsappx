/**
 * WhatsApp Bot - AgentLoop entry point
 */

// Suppress noisy libsignal session logs
const originalConsoleInfo = console.info
console.info = (...args: unknown[]) => {
  const first = args[0]
  if (typeof first === 'string' && first.startsWith('Closing session')) return
  if (first && typeof first === 'object' && 'toString' in first) {
    const str = String(first)
    if (str.includes('SessionEntry')) return
  }
  originalConsoleInfo.apply(console, args)
}

import { existsSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { EventQueue } from './event-queue.js'
import { WhatsAppConnector } from './connector.js'

type Constructor<T> = new (...args: unknown[]) => T

type AgentLoopLike = {
  run: () => Promise<void>
  stop: () => void
  setBotUserId: (userId: string) => void
  seedBotMessageIds: (messageIds: string[]) => void
}

type ConfigSystemLike = {
  loadVendors: () => Record<string, { config?: Record<string, string> }>
}

type LLMMiddlewareLike = {
  setVendorConfigs: (configs: Record<string, { config?: Record<string, string> }>) => void
  registerProvider: (provider: unknown, vendorName: string) => void
}

type ToolSystemLike = {
  close: () => Promise<void>
}

type ApiServerLike = {
  start: () => Promise<void>
  stop: () => Promise<void>
}

type LoggerLike = {
  info: (data: unknown, msg?: string) => void
  warn: (data: unknown, msg?: string) => void
  error: (data: unknown, msg?: string) => void
  fatal: (data: unknown, msg?: string) => void
  debug: (data: unknown, msg?: string) => void
}

type AgentLoopModule = { AgentLoop: Constructor<AgentLoopLike> }
type ChannelStateManagerModule = { ChannelStateManager: Constructor<unknown> }
type ConfigSystemModule = { ConfigSystem: Constructor<ConfigSystemLike> }
type ContextBuilderModule = { ContextBuilder: Constructor<unknown> }
type LLMMiddlewareModule = { LLMMiddleware: Constructor<LLMMiddlewareLike> }
type AnthropicModule = { AnthropicProvider: Constructor<unknown> }
type OpenAIModule = { OpenAIProvider: Constructor<unknown> }
type OpenAICompletionsModule = { OpenAICompletionsProvider: Constructor<unknown> }
type OpenRouterModule = { OpenRouterProvider: Constructor<unknown> }
type ToolSystemModule = { ToolSystem: Constructor<ToolSystemLike> }
type ApiServerModule = { ApiServer: Constructor<ApiServerLike> }
type LoggerModule = { logger: LoggerLike }

const packageDir = dirname(fileURLToPath(import.meta.url))
const rootDir = resolve(packageDir, '../../..')

const resolveCorePath = (modulePath: string): string => {
  const distPath = join(rootDir, 'dist', modulePath)
  if (existsSync(distPath)) {
    return distPath
  }

  const srcPath = join(rootDir, 'src', modulePath)
  if (existsSync(srcPath)) {
    return srcPath
  }

  if (modulePath.endsWith('.js')) {
    const tsPath = join(rootDir, 'src', modulePath.replace(/\.js$/, '.ts'))
    if (existsSync(tsPath)) {
      return tsPath
    }

    const tsxPath = join(rootDir, 'src', modulePath.replace(/\.js$/, '.tsx'))
    if (existsSync(tsxPath)) {
      return tsxPath
    }
  }

  return srcPath
}

const importCore = async <T>(modulePath: string): Promise<T> => {
  const resolved = resolveCorePath(modulePath)
  return import(pathToFileURL(resolved).href) as Promise<T>
}

async function main() {
  const { logger } = await importCore<LoggerModule>('utils/logger.js')

  try {
    logger.info('Starting WhatsApp bot with AgentLoop')

    const emsPath = process.env.EMS_PATH
    const botNameOverride = process.env.BOT_NAME

    let configPath = process.env.CONFIG_PATH || join(rootDir, 'config')
    if (emsPath && botNameOverride) {
      configPath = emsPath
    }

    const toolsPath = process.env.TOOLS_PATH || join(rootDir, 'tools')
    const cachePath = process.env.CACHE_PATH || join(rootDir, 'cache')

    const { AgentLoop } = await importCore<AgentLoopModule>('agent/loop.js')
    const { ChannelStateManager } = await importCore<ChannelStateManagerModule>('agent/state-manager.js')
    const { ConfigSystem } = await importCore<ConfigSystemModule>('config/system.js')
    const { ContextBuilder } = await importCore<ContextBuilderModule>('context/builder.js')
    const { LLMMiddleware } = await importCore<LLMMiddlewareModule>('llm/middleware.js')
    const { AnthropicProvider } = await importCore<AnthropicModule>('llm/providers/anthropic.js')
    const { OpenAIProvider } = await importCore<OpenAIModule>('llm/providers/openai.js')
    const { OpenAICompletionsProvider } = await importCore<OpenAICompletionsModule>('llm/providers/openai-completions.js')
    const { OpenRouterProvider } = await importCore<OpenRouterModule>('llm/providers/openrouter.js')
    const { ToolSystem } = await importCore<ToolSystemModule>('tools/system.js')
    const { ApiServer } = await importCore<ApiServerModule>('api/server.js')

    const queue = new EventQueue()
    const stateManager = new ChannelStateManager()
    const configSystem = new ConfigSystem(configPath)
    const contextBuilder = new ContextBuilder()
    const llmMiddleware = new LLMMiddleware()
    const toolSystem = new ToolSystem(toolsPath)

    const vendorConfigs = configSystem.loadVendors()
    llmMiddleware.setVendorConfigs(vendorConfigs)

    for (const [vendorName, vendorConfig] of Object.entries(vendorConfigs)) {
      const config = vendorConfig.config

      if (config?.anthropic_api_key) {
        const baseUrl = config.anthropic_base_url
        const provider = new AnthropicProvider(config.anthropic_api_key, baseUrl)
        llmMiddleware.registerProvider(provider, vendorName)
        logger.info({ vendorName, baseUrl: baseUrl || 'api.anthropic.com' }, 'Registered Anthropic provider')
      }

      if (config?.openai_api_key) {
        const baseUrl = config.openai_base_url || config.api_base
        if (!baseUrl) {
          logger.warn({ vendorName }, 'Skipping OpenAI vendor without api_base')
        } else {
          const provider = new OpenAIProvider({
            apiKey: config.openai_api_key,
            baseUrl,
          })
          llmMiddleware.registerProvider(provider, vendorName)
          logger.info({ vendorName, baseUrl }, 'Registered OpenAI provider')
        }
      }

      if (config?.openai_completions_api_key) {
        const baseUrl = config.openai_completions_base_url || config.openai_base_url || config.api_base
        if (!baseUrl) {
          logger.warn({ vendorName }, 'Skipping OpenAI Completions vendor without base_url')
        } else {
          const provider = new OpenAICompletionsProvider({
            apiKey: config.openai_completions_api_key,
            baseUrl,
          })
          llmMiddleware.registerProvider(provider, vendorName)
          logger.info({ vendorName, baseUrl }, 'Registered OpenAI Completions provider (base model)')
        }
      }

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

    // Register GitHub Copilot provider (auto-refreshes tokens from ~/.pi/agent/oauth.json)
    try {
      const { GitHubCopilotProvider } = await importCore<{ GitHubCopilotProvider: Constructor<unknown> }>('llm/providers/github-copilot.js')
      const copilotProvider = new GitHubCopilotProvider()
      llmMiddleware.registerProvider(copilotProvider, 'github-copilot')
      logger.info('Registered GitHub Copilot provider')
    } catch (e) {
      logger.debug('GitHub Copilot provider not available (no credentials)')
    }

    const connector = new WhatsAppConnector(queue, configPath)
    await connector.start()

    let attempts = 0
    const maxAttempts = 120
    while (!connector.getBotUserId() && attempts < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 1000))
      attempts++
    }

    const botUserId = connector.getBotUserId()
    if (!botUserId) {
      throw new Error('Failed to connect to WhatsApp - QR code not scanned in time')
    }

    const defaultBotName = 'whatsapp-bot'
    let botName = botNameOverride || botUserId
    if (!botNameOverride && !emsPath) {
      const botConfigPath = join(configPath, 'bots', `${botUserId}.yaml`)
      const defaultConfigPath = join(configPath, 'bots', `${defaultBotName}.yaml`)
      if (!existsSync(botConfigPath) && existsSync(defaultConfigPath)) {
        botName = defaultBotName
      }
    }
    logger.info({ botName, botUserId }, 'WhatsApp bot identity established')

    const agentLoop = new AgentLoop(
      botName,
      queue,
      connector,
      stateManager,
      configSystem,
      contextBuilder,
      llmMiddleware,
      toolSystem,
      cachePath
    )

    agentLoop.setBotUserId(botUserId)

    // Seed bot message IDs from persisted message store for reply detection
    const botMessageIds = connector.getBotMessageIds()
    if (botMessageIds.length > 0) {
      agentLoop.seedBotMessageIds(botMessageIds)
    }

    let apiServer: ApiServerLike | null = null
    const apiPort = process.env.API_PORT ? parseInt(process.env.API_PORT) : 3000
    const apiBearerToken = process.env.API_BEARER_TOKEN

    if (apiBearerToken) {
      apiServer = new ApiServer(
        { port: apiPort, bearerToken: apiBearerToken },
        connector
      )
      await apiServer.start()
    } else {
      logger.info('API server disabled (no API_BEARER_TOKEN set)')
    }

    const shutdown = async (signal: string) => {
      logger.debug({ signal }, 'Shutting down')

      agentLoop.stop()
      if (apiServer) {
        await apiServer.stop()
      }
      await connector.close()
      await toolSystem.close()

      process.exit(0)
    }

    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))

    await agentLoop.run()
  } catch (error) {
    logger.fatal({ error }, 'Fatal error')
    process.exit(1)
  }
}

main().catch((error) => {
  console.error('Unhandled error:', error)
  process.exit(1)
})
