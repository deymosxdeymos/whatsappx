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
│       │   ├── main.ts       # AgentLoop entry point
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

### 4. AgentLoop entry point
- **Before**: `main.ts` ran a standalone echo loop
- **After**: `main.ts` initializes AgentLoop and uses the shared framework pipeline

### 5. Media context caching
- **Before**: `fetchContext()` returned empty images/documents
- **After**: `fetchContext()` downloads images and text documents with caching

## Known Limitations

- Delete message only works for bot's own messages (WhatsApp limitation)
- `.history` is limited to the current chat (no cross-chat jumps)
- Pins and threads are not supported
- Webhooks are simulated with prefixed messages

## Integration with Chapter3 Framework

The connector follows the Discord connector interface; if you wire AgentLoop manually, mirror `src/main.ts` and treat the connector as compatible with the Discord connector types.
