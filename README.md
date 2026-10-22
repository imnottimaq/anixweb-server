# anixweb-server

Server-authoritative watch rooms for the Anixweb v2 client. Cloudflare Workers handles HTTP authentication; one SQLite-backed Durable Object coordinates each room using the WebSocket Hibernation API. A separate directory resolves invitation codes, lists public rooms and applies request limits.

## Local development

Requires Node.js 24 or newer.

```sh
npm ci
cp .dev.vars.example .dev.vars
# Replace SESSION_SECRET with a cryptographically random secret (32+ characters).
npm run dev
```

`ALLOWED_ORIGINS` in `wrangler.jsonc` is an exact, comma-separated browser-origin allowlist. Configure it for your client deployment and local development ports. Keep `.dev.vars` untracked. In production, provision `SESSION_SECRET` using `npx wrangler secret put SESSION_SECRET`; use a cryptographically random value of at least 32 characters. Changing it invalidates existing sessions. No deployment is performed by `npm run build`.

## API and limits

- `POST /api/v2/session`: verifies `{ token, profileId }` with the upstream account API and issues a signed 15-minute session. Subsequent authenticated HTTP requests use `Authorization: Bearer <session>`.
- `GET /api/v2/rooms`: paginated public directory with an optional cursor. Public entries include room/media details and connected participant count; they do not expose the host account ID.
- `POST /api/v2/rooms`: creates a public or private room. `POST /api/v2/rooms/join` exchanges a room ID or invitation code for a single-use, 30-second WebSocket ticket. `/api/v2/rooms/:roomId/ws?ticket=...` requires an allowed browser Origin.
- `POST /api/v2/rooms/:roomId/attachments` and `GET /api/v2/rooms/:roomId/attachments/:attachmentId`: authenticated member uploads/downloads. Images and voice messages are limited to 5,000,000 bytes; voice metadata is limited to 120 seconds. Upload headers specify kind, name, duration, caption, and idempotency ID.
- `GET/POST /api/v2/user/settings`: account-isolated settings, with an 8 KiB JSON request limit. Session identity selects the account, never a caller-supplied profile ID.
- `/agentproxy` and `/corsproxy`: HTTPS upstream proxying with explicit host/redirect policies and GET/HEAD/POST support. POST bodies are limited to 9 MiB. The 15-second upstream timeout covers headers across redirects; completed headers do not impose that deadline on media bodies. Client cancellation still propagates upstream.

Limits use fixed windows: authentication 30/IP/minute; room creation 5/account/minute; joins 30/account/minute; agent proxy 60/IP/minute; CORS proxy 600/IP/minute. Attachment ingress permits 30 attempts/account/minute and 60/IP/minute across rooms, including rejected attempts and retries; accepted uploads also have a 10/account/room/minute limit. Authentication and ingress limits run before attachment bodies are buffered. Upload reads have a 30-second deadline. Once the actual 5,000,000-byte limit is crossed, cleanup draining is limited to another 64 KiB or 100 ms, then the stream is cancelled. Bodies declared oversized are discarded without retention within the same byte/time budget.

Rooms retain at most 100 participants, including disconnected members during their reconnect window. Existing members can reconnect at capacity; new members receive `409 ROOM_FULL`. Disconnected non-host members expire after ten minutes. After that, a private-room member needs the invitation code again. The last 50 chat messages are retained; attachment files and receipts are evicted with their messages. Host closure or ten minutes with no connected participants removes room data, with durable retries for cleanup failures. Host transfer waits seven seconds after disconnection.

## Persistence and recovery

Room commands commit the candidate state and command ledger before changing live state or acknowledging success. A failed write leaves the previous live state available, so the same command ID can be retried. Attachment bytes, receipts, chat insertion, and eviction share a storage transaction. Directory-update failures do not revoke room authority; durable alarms retry publication and cleanup.

Observability is enabled in `wrangler.jsonc`, with automatic invocation logs disabled to avoid recording request URLs containing tickets or proxy credentials. Structured business logs contain fixed event names, room IDs, error codes, statuses, and bounded reason strings. They omit tokens, request URLs, message bodies, and profile identities. Logging is capped at 60 events/minute per isolate; use Cloudflare Worker logs or `npx wrangler tail` to diagnose errors. Alert routing must be configured separately in your Cloudflare account.

## Verification and releases

`npm test` runs protocol, domain, Worker/Miniflare, security, storage fault-injection, and streaming regression tests. `npm run build` typechecks and creates a dry-run Worker bundle.

The real-browser fixtures require the sibling client checkout at `../anixweb`, its dependencies (`npm ci --prefix ../anixweb`), and Chromium (`npx --prefix ../anixweb playwright install chromium`). Run `npm run test:browser` to verify two-client playback, chat/reactions, image/voice attachments, and cleanup against a local Worker. Media fixtures are cached under the OS temporary directory; the first run downloads public fixtures. `ANIXWEB_TEST_VIDEO` can point to an existing MP4 for offline runs.

Both PR and deployment workflows run unit/integration tests, typecheck/build, and the real-browser suite. Deployment occurs only after those checks pass. Protocol changes belong in `protocol/index.ts`; `npm run sync:protocol` copies it into the sibling client. Commit matching client/server protocol changes together.
