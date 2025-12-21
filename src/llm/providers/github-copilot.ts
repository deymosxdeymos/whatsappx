/**
 * GitHub Copilot Provider
 * 
 * Uses GitHub Copilot API with automatic token refresh.
 * Supports Claude models (claude-sonnet-4, claude-haiku-4.5) with prefill.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { LLMProvider, ProviderRequest } from '../middleware.js'
import { LLMCompletion, ContentBlock } from '../../types.js'
import { logger } from '../../utils/logger.js'

const OAUTH_PATH = join(homedir(), '.pi', 'agent', 'oauth.json')

const COPILOT_HEADERS = {
  'User-Agent': 'GitHubCopilotChat/0.35.0',
  'Editor-Version': 'vscode/1.107.0',
  'Editor-Plugin-Version': 'copilot-chat/0.35.0',
  'Copilot-Integration-Id': 'vscode-chat',
}

interface OAuthCredentials {
  type: 'oauth'
  refresh: string   // GitHub access token
  access: string    // Copilot API token
  expires: number   // Token expiry timestamp
}

export class GitHubCopilotProvider implements LLMProvider {
  readonly name = 'github-copilot'
  // Supports prefill - last message can be partial assistant message
  readonly supportedModes: ('prefill' | 'chat')[] = ['prefill', 'chat']

  private getCredentials(): OAuthCredentials | null {
    if (!existsSync(OAUTH_PATH)) return null
    try {
      const data = JSON.parse(readFileSync(OAUTH_PATH, 'utf-8'))
      return data['github-copilot'] || null
    } catch {
      return null
    }
  }

  private saveCredentials(creds: OAuthCredentials): void {
    let data: Record<string, unknown> = {}
    if (existsSync(OAUTH_PATH)) {
      try {
        data = JSON.parse(readFileSync(OAUTH_PATH, 'utf-8'))
      } catch {}
    }
    data['github-copilot'] = creds
    writeFileSync(OAUTH_PATH, JSON.stringify(data, null, 2))
  }

  private async refreshToken(refreshToken: string): Promise<OAuthCredentials> {
    const url = 'https://api.github.com/copilot_internal/v2/token'
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${refreshToken}`,
        ...COPILOT_HEADERS,
      },
    })

    if (!response.ok) {
      throw new Error(`Failed to refresh Copilot token: ${response.status} ${response.statusText}`)
    }

    const data = await response.json() as { token: string; expires_at: number }
    const creds: OAuthCredentials = {
      type: 'oauth',
      refresh: refreshToken,
      access: data.token,
      expires: data.expires_at * 1000 - 5 * 60 * 1000, // 5 min buffer
    }
    this.saveCredentials(creds)
    logger.info('Refreshed GitHub Copilot token')
    return creds
  }

  private async getToken(): Promise<string> {
    const creds = this.getCredentials()
    if (!creds) {
      throw new Error('GitHub Copilot not authenticated. Run pi-agent login and select GitHub Copilot.')
    }

    if (Date.now() >= creds.expires) {
      const refreshed = await this.refreshToken(creds.refresh)
      return refreshed.access
    }

    return creds.access
  }

  private getBaseUrl(token: string): string {
    const match = token.match(/proxy-ep=([^;]+)/)
    if (match) {
      return `https://${match[1].replace(/^proxy\./, 'api.')}`
    }
    return 'https://api.individual.githubcopilot.com'
  }

  async complete(request: ProviderRequest): Promise<LLMCompletion> {
    const token = await this.getToken()
    const baseUrl = this.getBaseUrl(token)
    
    // Transform messages - supports prefill (partial assistant message at end)
    let messages = request.messages.map(m => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : this.transformContent(m.content),
    }))

    // OpenAI-compatible APIs require at least one user message
    // In prefill mode, everything might be assistant messages (conversation transcript)
    // Insert a minimal system message at the start if needed (less intrusive than user message)
    const hasUserMessage = messages.some(m => m.role === 'user')
    if (!hasUserMessage) {
      messages = [
        { role: 'system', content: 'You are a helpful assistant in a group chat. Continue naturally.' },
        ...messages
      ]
    }

    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      max_tokens: request.max_tokens,
      temperature: request.temperature,
      stream: false,
    }

    if (request.stop_sequences && request.stop_sequences.length > 0) {
      body.stop = request.stop_sequences
    }

    // Add tools if provided
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        }
      }))
    }

    logger.debug({ model: request.model, baseUrl }, 'Calling GitHub Copilot API')

    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...COPILOT_HEADERS,
      },
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      const errorText = await response.text()
      throw new Error(`GitHub Copilot API error: ${response.status} ${errorText}`)
    }

    const data = await response.json() as {
      choices: Array<{
        message: { content: string; role: string; tool_calls?: Array<{
          id: string
          type: string
          function: { name: string; arguments: string }
        }> }
        finish_reason: string
      }>
      usage?: { prompt_tokens: number; completion_tokens: number }
    }

    logger.debug({ 
      responseContent: data.choices?.[0]?.message?.content?.substring(0, 500),
      finishReason: data.choices?.[0]?.finish_reason,
      usage: data.usage 
    }, 'GitHub Copilot response')

    const choice = data.choices[0]
    if (!choice) {
      throw new Error('No response from GitHub Copilot')
    }

    const content: ContentBlock[] = []
    
    // Add text content
    if (choice.message.content) {
      content.push({
        type: 'text',
        text: choice.message.content,
      })
    }

    // Add tool calls if present
    if (choice.message.tool_calls) {
      for (const toolCall of choice.message.tool_calls) {
        if (toolCall.type === 'function') {
          content.push({
            type: 'tool_use',
            id: toolCall.id,
            name: toolCall.function.name,
            input: JSON.parse(toolCall.function.arguments || '{}'),
          })
        }
      }
    }

    return {
      content,
      stopReason: this.mapStopReason(choice.finish_reason),
      usage: {
        inputTokens: data.usage?.prompt_tokens || 0,
        outputTokens: data.usage?.completion_tokens || 0,
      },
    }
  }

  private transformContent(content: unknown): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .filter((c: { type: string }) => c.type === 'text')
        .map((c: { text: string }) => c.text)
        .join('')
    }
    return ''
  }

  private mapStopReason(reason: string): 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use' {
    switch (reason) {
      case 'stop': return 'end_turn'
      case 'length': return 'max_tokens'
      case 'tool_calls': return 'tool_use'
      case 'content_filter': return 'end_turn'
      default: return 'end_turn'
    }
  }
}
