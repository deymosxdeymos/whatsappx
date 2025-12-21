# @chapterx/whatsapp-bot

WhatsApp bot connector for the Chapter3 framework.

## Features

- QR code authentication via Baileys
- Message history caching (local persistence)
- Group and individual chat support
- Typing indicators
- Reactions
- Reply chains
- AgentLoop entry point (same pipeline as Discord)
- Image and text attachment context caching

## Usage

### Standalone

```bash
cd packages/whatsapp-bot
npm install
npm run dev
```

Scan the QR code with WhatsApp to connect.
Ensure Chapter3 config files are available under `./config`.

### With Chapter3 Framework

The connector mirrors the Discord interface. If you wire AgentLoop manually, follow the same pattern as `src/main.ts` and treat the connector as compatible with the Discord connector types.

## .history Support

`.history` uses the same block format as Discord, but only works within the current chat.

- Use `last: reply` to anchor history to the quoted message.
- Use `last: here` to anchor history to the `.history` message itself.
- Omit `last:` to clear history before the command.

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
- No pin support (uses file-based config instead)
- `.history` cannot jump across chats
- Limited history (relies on local cache)
