/**
 * Wide Event Logger
 * 
 * Emits ONE comprehensive event per activation with all context needed for debugging.
 * Based on https://loggingsucks.com/ - canonical log lines with high cardinality.
 * 
 * Instead of scattered log lines, we build up context during the activation
 * and emit a single structured event at the end.
 */

import { logger } from '../utils/logger.js'

// ============================================================================
// Wide Event Structure
// ============================================================================

export interface WideEvent {
  // Identity
  trace_id: string
  timestamp: string
  service: string
  version: string
  
  // Discord Context
  channel_id: string
  channel_name?: string
  guild_id?: string
  bot_id: string
  bot_user_id?: string
  
  // Activation
  activation: {
    reason: 'mention' | 'reply' | 'random' | 'm_command'
    trigger_message_id?: string
    trigger_author_id?: string
    trigger_author_name?: string
    trigger_content_preview?: string
  }
  
  // Request (what we sent to LLM)
  request: {
    model: string
    vendor: string
    messages_count: number
    system_prompt_length: number
    has_tools: boolean
    tool_count: number
    images_count: number
    mode: 'prefill' | 'chat'
    temperature?: number
    max_tokens?: number
  }
  
  // Context Building
  context: {
    messages_fetched: number
    messages_included: number
    did_truncate: boolean
    truncate_reason?: string
    cache_hit: boolean
    cache_marker?: string
    token_estimate_total: number
    tool_cache_entries: number
  }
  
  // Response (what we got back)
  response: {
    status: 'success' | 'error' | 'refusal' | 'timeout'
    stop_reason?: string
    text_length: number
    messages_sent: number
    sent_message_ids: string[]
  }
  
  // LLM Stats (aggregated across tool loop)
  llm: {
    calls_count: number
    total_input_tokens: number
    total_output_tokens: number
    cache_creation_tokens: number
    cache_read_tokens: number
    total_duration_ms: number
  }
  
  // Tools (aggregated)
  tools: {
    executions_count: number
    tool_names: string[]
    total_duration_ms: number
    errors_count: number
    max_depth_reached: boolean
  }
  
  // Performance
  timing: {
    total_duration_ms: number
    context_build_ms?: number
    llm_total_ms: number
    tools_total_ms: number
    discord_send_ms?: number
  }
  
  // Error (if any)
  error?: {
    type: string
    message: string
    phase: 'context_build' | 'llm_call' | 'tool_execution' | 'discord_send'
    retriable: boolean
  }
  
  // Config snapshot (non-sensitive)
  config: {
    recency_window: number
    rolling_threshold: number
    max_tool_depth: number
    inline_tool_execution: boolean
    prompt_caching: boolean
  }
}

// ============================================================================
// Wide Event Builder
// ============================================================================

export class WideEventBuilder {
  private event: Partial<WideEvent>
  private startTime: number
  private phaseTimings: Map<string, { start: number; end?: number }> = new Map()
  
  constructor(traceId: string, botId: string, channelId: string) {
    this.startTime = Date.now()
    this.event = {
      trace_id: traceId,
      timestamp: new Date().toISOString(),
      service: 'chapterx',
      version: process.env.npm_package_version || '0.1.0',
      channel_id: channelId,
      bot_id: botId,
      
      // Initialize aggregates
      llm: {
        calls_count: 0,
        total_input_tokens: 0,
        total_output_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
        total_duration_ms: 0,
      },
      tools: {
        executions_count: 0,
        tool_names: [],
        total_duration_ms: 0,
        errors_count: 0,
        max_depth_reached: false,
      },
      timing: {
        total_duration_ms: 0,
        llm_total_ms: 0,
        tools_total_ms: 0,
      },
    }
  }
  
  // ──────────────────────────────────────────────────────────────────────────
  // Setters
  // ──────────────────────────────────────────────────────────────────────────
  
  setChannelName(name: string): this {
    this.event.channel_name = name
    return this
  }
  
  setGuildId(guildId: string): this {
    this.event.guild_id = guildId
    return this
  }
  
  setBotUserId(userId: string): this {
    this.event.bot_user_id = userId
    return this
  }
  
  setActivation(info: WideEvent['activation']): this {
    this.event.activation = info
    return this
  }
  
  setRequest(info: WideEvent['request']): this {
    this.event.request = info
    return this
  }
  
  setContext(info: WideEvent['context']): this {
    this.event.context = info
    return this
  }
  
  setConfig(info: WideEvent['config']): this {
    this.event.config = info
    return this
  }
  
  // ──────────────────────────────────────────────────────────────────────────
  // Aggregation Methods
  // ──────────────────────────────────────────────────────────────────────────
  
  addLLMCall(call: {
    inputTokens: number
    outputTokens: number
    cacheCreationTokens?: number
    cacheReadTokens?: number
    durationMs: number
  }): this {
    if (!this.event.llm) return this
    
    this.event.llm.calls_count++
    this.event.llm.total_input_tokens += call.inputTokens
    this.event.llm.total_output_tokens += call.outputTokens
    this.event.llm.cache_creation_tokens += call.cacheCreationTokens || 0
    this.event.llm.cache_read_tokens += call.cacheReadTokens || 0
    this.event.llm.total_duration_ms += call.durationMs
    
    return this
  }
  
  addToolExecution(tool: {
    name: string
    durationMs: number
    error?: boolean
  }): this {
    if (!this.event.tools) return this
    
    this.event.tools.executions_count++
    this.event.tools.total_duration_ms += tool.durationMs
    
    if (!this.event.tools.tool_names.includes(tool.name)) {
      this.event.tools.tool_names.push(tool.name)
    }
    
    if (tool.error) {
      this.event.tools.errors_count++
    }
    
    return this
  }
  
  setMaxDepthReached(reached: boolean): this {
    if (this.event.tools) {
      this.event.tools.max_depth_reached = reached
    }
    return this
  }
  
  // ──────────────────────────────────────────────────────────────────────────
  // Phase Timing
  // ──────────────────────────────────────────────────────────────────────────
  
  startPhase(phase: 'context_build' | 'llm' | 'tools' | 'discord_send'): this {
    this.phaseTimings.set(phase, { start: Date.now() })
    return this
  }
  
  endPhase(phase: 'context_build' | 'llm' | 'tools' | 'discord_send'): this {
    const timing = this.phaseTimings.get(phase)
    if (timing) {
      timing.end = Date.now()
    }
    return this
  }
  
  // ──────────────────────────────────────────────────────────────────────────
  // Response & Error
  // ──────────────────────────────────────────────────────────────────────────
  
  setResponse(info: WideEvent['response']): this {
    this.event.response = info
    return this
  }
  
  setError(error: WideEvent['error']): this {
    this.event.error = error
    if (this.event.response) {
      this.event.response.status = 'error'
    }
    return this
  }
  
  // ──────────────────────────────────────────────────────────────────────────
  // Finalize & Emit
  // ──────────────────────────────────────────────────────────────────────────
  
  build(): WideEvent {
    const totalDuration = Date.now() - this.startTime
    
    // Calculate phase timings
    const contextBuildTiming = this.phaseTimings.get('context_build')
    const discordSendTiming = this.phaseTimings.get('discord_send')
    
    this.event.timing = {
      total_duration_ms: totalDuration,
      context_build_ms: contextBuildTiming?.end 
        ? contextBuildTiming.end - contextBuildTiming.start 
        : undefined,
      llm_total_ms: this.event.llm?.total_duration_ms || 0,
      tools_total_ms: this.event.tools?.total_duration_ms || 0,
      discord_send_ms: discordSendTiming?.end 
        ? discordSendTiming.end - discordSendTiming.start 
        : undefined,
    }
    
    return this.event as WideEvent
  }
  
  /**
   * Build and emit the wide event
   */
  emit(): WideEvent {
    const event = this.build()
    
    // Emit as a single structured log line
    // In production, this would go to your observability platform
    logger.info(event, 'activation_complete')
    
    return event
  }
}

// ============================================================================
// Singleton for current activation (uses AsyncLocalStorage pattern)
// ============================================================================

import { AsyncLocalStorage } from 'async_hooks'

const wideEventContext = new AsyncLocalStorage<WideEventBuilder>()

/**
 * Get the current wide event builder (if inside an activation)
 */
export function getCurrentWideEvent(): WideEventBuilder | undefined {
  return wideEventContext.getStore()
}

/**
 * Run a function with wide event tracking
 */
export async function withWideEvent<T>(
  traceId: string,
  botId: string,
  channelId: string,
  fn: (builder: WideEventBuilder) => Promise<T>
): Promise<{ result?: T; event: WideEvent; error?: Error }> {
  const builder = new WideEventBuilder(traceId, botId, channelId)
  
  try {
    const result = await wideEventContext.run(builder, () => fn(builder))
    const event = builder.emit()
    return { result, event }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err))
    
    builder.setError({
      type: error.name,
      message: error.message,
      phase: 'llm_call', // Default, could be more specific
      retriable: false,
    })
    
    const event = builder.emit()
    return { event, error }
  }
}

// ============================================================================
// Convenience helpers
// ============================================================================

/**
 * Record an LLM call to current wide event
 */
export function wideEventLLMCall(call: Parameters<WideEventBuilder['addLLMCall']>[0]): void {
  getCurrentWideEvent()?.addLLMCall(call)
}

/**
 * Record a tool execution to current wide event
 */
export function wideEventToolExecution(tool: Parameters<WideEventBuilder['addToolExecution']>[0]): void {
  getCurrentWideEvent()?.addToolExecution(tool)
}
