/**
 * Trace Writer
 * 
 * Persists traces to disk with proper organization and indexing.
 * Stores full request/response bodies separately from trace summaries.
 * 
 * Also emits wide events (canonical log lines) for observability.
 * See: https://loggingsucks.com/
 */

import { writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync, appendFileSync } from 'fs'
import { join } from 'path'
import { ActivationTrace, TraceIndex } from './types.js'
import { WideEvent } from './wide-event.js'
import { logger } from '../utils/logger.js'

// ============================================================================
// Configuration
// ============================================================================

const TRACE_DIR = process.env.TRACE_DIR || './logs/traces'
const BODIES_DIR = join(TRACE_DIR, 'bodies')
const INDEX_FILE = join(TRACE_DIR, 'index.jsonl')

// Ensure directories exist
function ensureDirs(): void {
  if (!existsSync(TRACE_DIR)) {
    mkdirSync(TRACE_DIR, { recursive: true })
  }
  if (!existsSync(BODIES_DIR)) {
    mkdirSync(BODIES_DIR, { recursive: true })
  }
}

// ============================================================================
// Trace Writer
// ============================================================================

export class TraceWriter {
  constructor() {
    ensureDirs()
  }
  
  /**
   * Write a complete trace to disk
   */
  writeTrace(trace: ActivationTrace, requestBodies?: Record<string, unknown>[], responseBodies?: Record<string, unknown>[], channelName?: string): string {
    const timestamp = trace.timestamp.toISOString().replace(/[:.]/g, '-')
    
    // Organize traces by bot name
    const botDir = trace.botId ? join(TRACE_DIR, trace.botId) : TRACE_DIR
    if (trace.botId && !existsSync(botDir)) {
      mkdirSync(botDir, { recursive: true })
    }
    
    const filename = `${trace.channelId}-${trace.traceId}-${timestamp}.json`
    const filepath = join(botDir, filename)
    
    // Write request/response bodies separately (they're huge)
    const bodyRefs: { requests: string[]; responses: string[] } = {
      requests: [],
      responses: [],
    }
    
    if (requestBodies) {
      requestBodies.forEach((body, i) => {
        const bodyFile = `${trace.traceId}-req-${i}.json`
        const bodyPath = join(BODIES_DIR, bodyFile)
        writeFileSync(bodyPath, JSON.stringify(body, null, 2))
        bodyRefs.requests.push(bodyFile)
      })
    }
    
    if (responseBodies) {
      responseBodies.forEach((body, i) => {
        const bodyFile = `${trace.traceId}-res-${i}.json`
        const bodyPath = join(BODIES_DIR, bodyFile)
        writeFileSync(bodyPath, JSON.stringify(body, null, 2))
        bodyRefs.responses.push(bodyFile)
      })
    }
    
    // Update LLM calls with body references
    trace.llmCalls.forEach((call, i) => {
      if (bodyRefs.requests[i]) {
        call.requestBodyRef = bodyRefs.requests[i]
      }
      if (bodyRefs.responses[i]) {
        call.responseBodyRef = bodyRefs.responses[i]
      }
    })
    
    // Write trace
    writeFileSync(filepath, JSON.stringify(trace, null, 2))
    
    // Append to index
    this.appendToIndex(trace, filename, channelName)
    
    // Emit wide event (canonical log line for observability)
    this.emitWideEvent(trace, channelName)
    
    logger.debug({ traceId: trace.traceId, filepath }, 'Wrote trace to disk')
    
    return filepath
  }
  
  /**
   * Emit a wide event (canonical log line) from the trace.
   * This is ONE comprehensive log entry per activation with all context.
   * 
   * Benefits:
   * - Single event to query for debugging
   * - High cardinality fields (user IDs, message IDs, etc.)
   * - All timing/token data aggregated
   * - Can power both debugging AND dashboards
   */
  private emitWideEvent(trace: ActivationTrace, channelName?: string): void {
    // Aggregate LLM stats
    const llmStats = trace.llmCalls.reduce((acc, call) => ({
      calls_count: acc.calls_count + 1,
      total_input_tokens: acc.total_input_tokens + call.tokenUsage.inputTokens,
      total_output_tokens: acc.total_output_tokens + call.tokenUsage.outputTokens,
      cache_creation_tokens: acc.cache_creation_tokens + (call.tokenUsage.cacheCreationTokens || 0),
      cache_read_tokens: acc.cache_read_tokens + (call.tokenUsage.cacheReadTokens || 0),
      total_duration_ms: acc.total_duration_ms + call.durationMs,
    }), {
      calls_count: 0,
      total_input_tokens: 0,
      total_output_tokens: 0,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      total_duration_ms: 0,
    })
    
    // Aggregate tool stats
    const toolNames = [...new Set(trace.toolExecutions.map(t => t.toolName))]
    const toolStats = {
      executions_count: trace.toolExecutions.length,
      tool_names: toolNames,
      total_duration_ms: trace.toolExecutions.reduce((sum, t) => sum + t.durationMs, 0),
      errors_count: trace.toolExecutions.filter(t => t.error).length,
      max_depth_reached: trace.outcome?.hitMaxToolDepth || false,
    }
    
    // Get first LLM call for request info
    const firstCall = trace.llmCalls[0]
    const triggerEvent = trace.activation.triggerEvents[0]
    
    const wideEvent: WideEvent = {
      // Identity
      trace_id: trace.traceId,
      timestamp: trace.timestamp.toISOString(),
      service: 'chapterx',
      version: process.env.npm_package_version || '0.1.0',
      
      // Discord Context
      channel_id: trace.channelId,
      channel_name: channelName,
      guild_id: trace.guildId,
      bot_id: trace.botId,
      bot_user_id: trace.botUserId,
      
      // Activation
      activation: {
        reason: trace.activation.reason,
        trigger_message_id: triggerEvent?.messageId,
        trigger_author_id: triggerEvent?.authorId,
        trigger_author_name: triggerEvent?.authorName,
        trigger_content_preview: triggerEvent?.contentPreview,
      },
      
      // Request
      request: {
        model: firstCall?.model || 'unknown',
        vendor: this.extractVendor(firstCall?.request.apiBaseUrl),
        messages_count: firstCall?.request.messageCount || 0,
        system_prompt_length: firstCall?.request.systemPromptLength || 0,
        has_tools: firstCall?.request.hasTools || false,
        tool_count: firstCall?.request.toolCount || 0,
        images_count: trace.contextBuild?.imagesIncluded || 0,
        mode: (trace.config?.mode as 'prefill' | 'chat') || 'chat',
        temperature: firstCall?.request.temperature,
        max_tokens: firstCall?.request.maxTokens,
      },
      
      // Context Building
      context: {
        messages_fetched: trace.contextBuild?.messagesConsidered || 0,
        messages_included: trace.contextBuild?.messagesIncluded || 0,
        did_truncate: trace.contextBuild?.didTruncate || false,
        truncate_reason: trace.contextBuild?.truncateReason,
        cache_hit: (llmStats.cache_read_tokens > 0),
        cache_marker: trace.contextBuild?.cacheMarker,
        token_estimate_total: trace.contextBuild?.tokenEstimates?.total || 0,
        tool_cache_entries: trace.contextBuild?.toolCacheEntries || 0,
      },
      
      // Response
      response: {
        status: this.determineStatus(trace),
        stop_reason: firstCall?.response.stopReason,
        text_length: trace.outcome?.responseLength || 0,
        messages_sent: trace.outcome?.messagesSent || 0,
        sent_message_ids: trace.outcome?.sentMessageIds || [],
      },
      
      // LLM Stats
      llm: llmStats,
      
      // Tools
      tools: toolStats,
      
      // Timing
      timing: {
        total_duration_ms: trace.durationMs || 0,
        context_build_ms: undefined, // Could extract from logs if needed
        llm_total_ms: llmStats.total_duration_ms,
        tools_total_ms: toolStats.total_duration_ms,
        discord_send_ms: undefined,
      },
      
      // Error
      error: trace.outcome?.error ? {
        type: trace.outcome.error.phase,
        message: trace.outcome.error.message,
        phase: trace.outcome.error.phase,
        retriable: false,
      } : undefined,
      
      // Config snapshot
      config: {
        recency_window: (trace.config?.recency_window_messages as number) || 200,
        rolling_threshold: (trace.config?.rolling_threshold as number) || 50,
        max_tool_depth: (trace.config?.max_tool_depth as number) || 5,
        inline_tool_execution: (trace.config?.inline_tool_execution as boolean) || false,
        prompt_caching: (trace.config?.prompt_caching as boolean) !== false,
      },
    }
    
    // Emit as structured log - this is the ONE canonical log line per activation
    logger.info(wideEvent, 'activation')
  }
  
  private determineStatus(trace: ActivationTrace): 'success' | 'error' | 'refusal' | 'timeout' {
    if (trace.outcome?.error) return 'error'
    if (!trace.outcome?.success) return 'error'
    
    // Check for refusal
    const lastCall = trace.llmCalls[trace.llmCalls.length - 1]
    if (lastCall?.response.stopReason === 'refusal') return 'refusal'
    
    return 'success'
  }
  
  private extractVendor(apiBaseUrl?: string): string {
    if (!apiBaseUrl) return 'unknown'
    if (apiBaseUrl.includes('anthropic')) return 'anthropic'
    if (apiBaseUrl.includes('openai')) return 'openai'
    if (apiBaseUrl.includes('openrouter')) return 'openrouter'
    if (apiBaseUrl.includes('localhost')) return 'local'
    return 'other'
  }
  
  /**
   * Append trace summary to index for fast lookups
   */
  private appendToIndex(trace: ActivationTrace, filename: string, channelName?: string): void {
    const index: TraceIndex & { filename: string } = {
      traceId: trace.traceId,
      timestamp: trace.timestamp,
      channelId: trace.channelId,
      triggeringMessageId: trace.triggeringMessageId,
      botName: trace.botId,
      channelName,
      success: trace.outcome?.success ?? false,
      durationMs: trace.durationMs ?? 0,
      llmCallCount: trace.llmCalls.length,
      toolExecutionCount: trace.toolExecutions.length,
      totalTokens: trace.llmCalls.reduce(
        (sum, call) => sum + call.tokenUsage.inputTokens + call.tokenUsage.outputTokens,
        0
      ),
      contextMessageIds: trace.contextBuild?.messages.map(m => m.discordMessageId).filter(Boolean) as string[] || [],
      sentMessageIds: trace.outcome?.sentMessageIds || [],
      filename,
    }
    
    const line = JSON.stringify(index) + '\n'
    
    // Append to index file
    appendFileSync(INDEX_FILE, line)
  }
  
  /**
   * Load a trace by ID
   */
  loadTrace(traceId: string): ActivationTrace | null {
    // Find the trace file
    const files = readdirSync(TRACE_DIR).filter(f => f.includes(traceId) && f.endsWith('.json'))
    
    if (files.length === 0) {
      return null
    }
    
    const filepath = join(TRACE_DIR, files[0]!)
    const content = readFileSync(filepath, 'utf-8')
    return JSON.parse(content) as ActivationTrace
  }
  
  /**
   * Load full request body for an LLM call
   */
  loadRequestBody(bodyRef: string): Record<string, unknown> | null {
    const filepath = join(BODIES_DIR, bodyRef)
    if (!existsSync(filepath)) {
      return null
    }
    return JSON.parse(readFileSync(filepath, 'utf-8')) as Record<string, unknown>
  }
  
  /**
   * Load full response body for an LLM call
   */
  loadResponseBody(bodyRef: string): Record<string, unknown> | null {
    const filepath = join(BODIES_DIR, bodyRef)
    if (!existsSync(filepath)) {
      return null
    }
    return JSON.parse(readFileSync(filepath, 'utf-8')) as Record<string, unknown>
  }
  
  /**
   * Find traces containing a specific Discord message ID
   */
  findByMessageId(messageId: string): TraceIndex[] {
    const results: TraceIndex[] = []
    
    if (!existsSync(INDEX_FILE)) {
      return results
    }
    
    const lines = readFileSync(INDEX_FILE, 'utf-8').split('\n').filter(Boolean)
    
    for (const line of lines) {
      try {
        const index = JSON.parse(line) as TraceIndex & { filename: string }
        if (
          index.contextMessageIds.includes(messageId) ||
          index.sentMessageIds.includes(messageId) ||
          index.triggeringMessageId === messageId
        ) {
          results.push(index)
        }
      } catch {
        // Skip malformed lines
      }
    }
    
    return results
  }
  
  /**
   * Find recent traces for a channel
   */
  findByChannel(channelId: string, limit = 20): TraceIndex[] {
    const results: TraceIndex[] = []
    
    if (!existsSync(INDEX_FILE)) {
      return results
    }
    
    const lines = readFileSync(INDEX_FILE, 'utf-8').split('\n').filter(Boolean)
    
    // Read from end for recency
    for (let i = lines.length - 1; i >= 0 && results.length < limit; i--) {
      try {
        const index = JSON.parse(lines[i]!) as TraceIndex
        if (index.channelId === channelId) {
          results.push(index)
        }
      } catch {
        // Skip malformed lines
      }
    }
    
    return results
  }
  
  /**
   * Find failed traces
   */
  findFailed(limit = 20): TraceIndex[] {
    const results: TraceIndex[] = []
    
    if (!existsSync(INDEX_FILE)) {
      return results
    }
    
    const lines = readFileSync(INDEX_FILE, 'utf-8').split('\n').filter(Boolean)
    
    for (let i = lines.length - 1; i >= 0 && results.length < limit; i--) {
      try {
        const index = JSON.parse(lines[i]!) as TraceIndex
        if (!index.success) {
          results.push(index)
        }
      } catch {
        // Skip malformed lines
      }
    }
    
    return results
  }
  
  /**
   * List recent traces
   */
  listRecent(limit = 20): TraceIndex[] {
    const results: TraceIndex[] = []
    
    if (!existsSync(INDEX_FILE)) {
      return results
    }
    
    const lines = readFileSync(INDEX_FILE, 'utf-8').split('\n').filter(Boolean)
    
    for (let i = lines.length - 1; i >= 0 && results.length < limit; i--) {
      try {
        results.push(JSON.parse(lines[i]!) as TraceIndex)
      } catch {
        // Skip malformed lines
      }
    }
    
    return results
  }
}

// ============================================================================
// Singleton instance
// ============================================================================

let writerInstance: TraceWriter | null = null

export function getTraceWriter(): TraceWriter {
  if (!writerInstance) {
    writerInstance = new TraceWriter()
  }
  return writerInstance
}

