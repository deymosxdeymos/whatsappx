# WhatsApp Bot Integration

The WhatsApp bot has been moved to a monorepo structure under `packages/whatsapp-bot`.

## Structure

```
chapterx/
├── src/                      # Discord bot (main)
├── packages/
│   └── whatsapp-bot/         # WhatsApp bot (standalone)
│       ├── src/
│       │   ├── connector.ts  # Main connector (Discord-compatible interface)
│       │   ├── event-queue.ts
│       │   ├── main.ts       # Standalone entry point
│       │   └── whatsapp/     # WhatsApp-specific utilities
│       ├── package.json
│       └── README.md
└── package.json              # Root with workspaces
```

## Running

```bash
# From root
npm run dev:whatsapp

# Or from package
cd packages/whatsapp-bot
npm run dev
```

## Fixed Issues

### 1. sendMessageWithAttachment signature (Priority 1)
- **Before**: `{ data: Buffer; filename: string; contentType: string }`
- **After**: `{ name: string; content: string }` (matches Discord)
- Added separate `sendBinaryAttachment()` for media files

### 2. Event data structure (Priority 2)
- Events now include Discord-compatible `message.mentions` Set
- Events include `message.reference.messageId` for reply detection
- Bot mention detection now works correctly

### 3. getBotReplyChainDepth (Priority 3)
- **Before**: Counted from end of history, ignored the message parameter
- **After**: Actually traces the reply chain from the given message

## Known Limitations

- Delete message only works for bot's own messages (WhatsApp limitation)
- No image/media processing yet (returns empty arrays)
- No `.history` command support
- No webhooks (simulated with prefixed messages)

## Integration with Chapter3 Framework

The connector implements the same interface as DiscordConnector:

```typescript
import { WhatsAppConnector, EventQueue } from '@chapterx/whatsapp-bot'

const queue = new EventQueue()
const connector = new WhatsAppConnector(queue, './config')

// Use with AgentLoop (type assertion needed due to minor interface differences)
const agentLoop = new AgentLoop(
  'bot-name',
  queue,
  connector as any,
  stateManager,
  configSystem,
  contextBuilder,
  llmMiddleware,
  toolSystem
)
```
