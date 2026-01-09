# Wide Events (Canonical Log Lines)

Based on principles from [loggingsucks.com](https://loggingsucks.com/).

## The Problem

Traditional logging scatters information across many log lines:
```
[05:13:47] INFO: Starting WhatsApp bot
[05:13:47] INFO: Registered LLM provider
[05:13:48] INFO: WhatsApp connected
[05:13:51] INFO: Bot activated
[05:13:52] DEBUG: Fetched 47 messages
[05:13:52] DEBUG: Building context
[05:13:53] INFO: LLM call completed
[05:13:53] DEBUG: Executing tool: search
[05:13:54] INFO: Activation complete
```

When debugging, you grep for a user ID and get fragments. You need to correlate timestamps, match request IDs, and hope nothing got dropped.

## The Solution: Wide Events

Instead of many small logs, emit ONE comprehensive event per activation:

```json
{
  "trace_id": "a1b2c3d4",
  "timestamp": "2024-12-27T05:13:51.000Z",
  "service": "chapterx",
  
  "channel_id": "123456789",
  "channel_name": "general",
  "bot_id": "whatsapp-bot",
  
  "activation": {
    "reason": "mention",
    "trigger_author_name": "alice",
    "trigger_content_preview": "@bot what's the weather?"
  },
  
  "request": {
    "model": "claude-3-sonnet",
    "vendor": "anthropic",
    "messages_count": 47,
    "has_tools": true,
    "tool_count": 5
  },
  
  "context": {
    "messages_fetched": 100,
    "messages_included": 47,
    "cache_hit": true,
    "token_estimate_total": 12500
  },
  
  "response": {
    "status": "success",
    "text_length": 342,
    "messages_sent": 1
  },
  
  "llm": {
    "calls_count": 2,
    "total_input_tokens": 12847,
    "total_output_tokens": 523,
    "cache_read_tokens": 8000,
    "total_duration_ms": 1847
  },
  
  "tools": {
    "executions_count": 1,
    "tool_names": ["search"],
    "total_duration_ms": 342,
    "errors_count": 0
  },
  
  "timing": {
    "total_duration_ms": 2847,
    "llm_total_ms": 1847,
    "tools_total_ms": 342
  },
  
  "config": {
    "recency_window": 200,
    "max_tool_depth": 5,
    "inline_tool_execution": true
  }
}
```

## Benefits

1. **One query to debug** - Find everything about an activation with one search
2. **High cardinality** - User IDs, message IDs, trace IDs are all queryable
3. **Aggregated stats** - Token totals, timing breakdowns, error counts
4. **Powers dashboards** - Same data can be aggregated for metrics
5. **Tail sampling friendly** - Keep 100% of errors, sample success at 5%

## Implementation

Wide events are emitted automatically when traces are written:

```
src/trace/wide-event.ts   - WideEvent type and builder
src/trace/writer.ts       - Emits wide event when trace completes
```

The wide event is logged with message `"activation"`:
```typescript
logger.info(wideEvent, 'activation')
```

## Querying

Search by any field:
- `trace_id:"a1b2c3d4"` - Find specific activation
- `activation.trigger_author_name:"alice"` - Find user's activations
- `response.status:"error"` - Find all failures
- `llm.total_input_tokens:>10000` - Find expensive calls
- `tools.tool_names:"search"` - Find tool usage

## Sampling Strategy

For high-volume production:

1. **Always keep**: `response.status:"error"` or `timing.total_duration_ms:>5000`
2. **Always keep**: VIP users, internal test accounts
3. **Sample 5%**: Everything else

This gives you all the signal for debugging while controlling costs.

## See Also

- [loggingsucks.com](https://loggingsucks.com/) - Why this matters
- `src/trace/types.ts` - Full trace schema
- `src/trace/collector.ts` - How traces are built
