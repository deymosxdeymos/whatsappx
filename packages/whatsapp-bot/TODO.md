# WhatsApp Bot TODO

## Make the Bot Feel More Human in Groups

### Stickers

- [x] **Read stickers** - Download and cache stickers when group members send them
  - Save to `cache/whatsapp-messages/stickers/{hash}.webp`
  - Store metadata: sender, chat, timestamp, context (surrounding messages)
  - Build searchable sticker library
  - Indexed in `sticker-index.json`

- [x] **Send stickers** - Add `sendSticker()` method to connector
  - Accept sticker by hash/id from library
  - `sendSticker(channelId, hash)` - send from library
  - `sendStickerFromFile(channelId, source)` - send from file/buffer

- [x] **Plugin: `sticker`** - Let agent pick and send stickers
  - `list_stickers` - List available stickers with context/description
  - `send_sticker` - Send a sticker by hash
  - Enable with `tools_enabled: true` and `plugins: [sticker]` in bot config

### Polls

- [ ] **Send polls** - Add `sendPoll()` method to connector
  - Options: name, choices[], selectableCount (single/multi)
  - Handle poll results/updates

- [ ] **MCP tool: `create_poll`** - Let agent create polls
  - Use for decisions, gathering opinions, voting

### Location Sharing

- [ ] **Send location** - Add `sendLocation()` method to connector
  - Options: latitude, longitude, name, address

- [ ] **MCP tool: `send_location`** - Let agent share places
  - Integrate with search to find places by name

### Reactions

- [ ] **MCP tool: `react_to_message`** - Expose existing `addReaction()`
  - Agent can react with emoji to messages
  - More natural than always typing responses

### GIFs (Low Priority)

- [ ] **Send GIFs** - Via video with `gifPlayback: true` flag
  - Requires video file, not just URL
  - Lower priority - stickers cover most use cases

---

## Technical Debt

- [ ] Increase default `maxMessagesPerChat` from 500 to 1000+
- [ ] Add `.config` command that persists to YAML file (like Discord pinned configs)
- [ ] Group admin check for `authorized_roles` equivalent
- [ ] Comprehensive logging parity with Discord connector

## Not Feasible (Platform Limitations)

- Cross-chat `.history` - WhatsApp doesn't support fetching messages from other chats
- Programmatic message pinning - WhatsApp doesn't support this via API
- Buttons/Lists - Deprecated by WhatsApp for non-business accounts
