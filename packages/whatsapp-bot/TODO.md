# WhatsApp Bot - TODO

Status: **FUNCTIONAL** (basic use cases)

The WhatsApp connector mirrors the Discord connector interface and is ready for standard conversational use.

## Completed

- [x] AgentLoop integration via `main.ts`
- [x] Image download/caching in `fetchContext()`
- [x] Document/attachment handling
- [x] `.history` command support (within same chat)
- [x] Reply chain depth tracking (prevents bot loops)
- [x] Mention detection (`message.mentions` as `Set<string>`)
- [x] Typing indicators via presence updates
- [x] Reactions
- [x] Message caching (local file-based, 500 per chat)
- [x] Per-chat config at `config/chats/<chat_id_hash>.yaml`

## Platform Limitations (Not Bugs)

These are inherent WhatsApp limitations, not implementation gaps:

| Feature | Discord | WhatsApp | Notes |
|---------|---------|----------|-------|
| `pinMessage()` | Works | Stub | WhatsApp has no equivalent API |
| `getParentChannelId()` | Works | Always `undefined` | WhatsApp has no threads |
| `sendWebhook()` | Works | Fallback | Uses `*username*:` prefix |
| `deleteMessage()` | Any message | Own only | WhatsApp API restriction |
| Cross-chat `.history` | Works | Not supported | No channel hierarchy |
| Message history depth | Unlimited (API fetch) | 500 cached | Local cache limitation |

## Remaining Tasks

- [ ] Add integration tests
- [ ] Consider increasing message cache limit (currently 500)
- [ ] Evaluate if cross-chat `.history` is feasible via JID resolution
