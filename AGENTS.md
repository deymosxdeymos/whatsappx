## TypeScript

- Only create an abstraction if it's actually needed
- Prefer clear function/variable names over inline comments
- Avoid helper functions when a simple inline expression would suffice
- Use `knip` to remove unused code if making large changes
- The `gh` CLI is installed, use it
- Don't use emojis
- Don't unnecessarily add `try`/`catch`
- Don't cast to `any`

## WhatsApp

- Code lives in `packages/whatsapp-bot/`
- Run with `bun run dev:whatsapp` from root
- Connector interface mirrors Discord for AgentLoop compatibility
- Config: `config/whatsapp.yaml`, per-chat: `config/chats/<hash>.yaml`
- DO NOT modify Discord code in `src/`

## Logging

- Use wide events (canonical log lines) over scattered logs
- See `docs/wide-events.md` for the pattern
- One comprehensive event per activation with all context
- Prefer high-cardinality fields (user IDs, message IDs) over low-cardinality
