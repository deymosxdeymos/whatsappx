# @chapterx/whatsapp-bot

WhatsApp bot connector for the Chapter3 framework.

## Features

- QR code authentication via Baileys
- Message history caching (local persistence)
- Group and individual chat support
- Typing indicators
- Reactions
- Reply chains
- File attachments

## Usage

### Standalone

```bash
cd packages/whatsapp-bot
npm install
npm run dev
```

Scan the QR code with WhatsApp to connect.

### With Chapter3 Framework

```typescript
import { WhatsAppConnector, EventQueue } from '@chapterx/whatsapp-bot'

const queue = new EventQueue()
const connector = new WhatsAppConnector(queue, './config')

await connector.start()

// Use with AgentLoop
const agentLoop = new AgentLoop(
  'whatsapp-bot',
  queue,
  connector as any,  // Interface compatible
  // ... other dependencies
)
```

## Configuration

Create `config/whatsapp.yaml`:

```yaml
session:
  path: ./cache/whatsapp-session

messageCache:
  maxMessagesPerChat: 500
  persistPath: ./cache/whatsapp-messages

chatWhitelist: []  # Empty = all chats

rateLimiting:
  minDelayMs: 500
  typingDurationMs: 5000
```

## Per-Chat Configuration

Create files in `config/chats/` named by chat ID hash:

```yaml
# config/chats/<chat_id_hash>.yaml
name: my-bot
model: claude-sonnet-4-20250514
# ... standard Chapter3 config
```

## Differences from Discord

- No thread hierarchy
- No webhooks (simulated with prefixed messages)
- Delete only works for bot's own messages
- Mentions use @phone format instead of @user_id
- No pinned messages (uses file-based config instead)
- Limited history (relies on local cache)
