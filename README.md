## vicoAI

### Run the complete stack with Docker Compose

Docker Compose runs the vicoAI API and background workers with PostgreSQL and
Redis. It applies database migrations before starting the application and
persists database and queue data in named volumes.

If you do not have a `.env` file yet, start with the supplied example:

```sh
cp .env.docker.example .env
```

If `.env` already exists, merge the required settings from
`.env.docker.example` into it rather than overwriting your existing secrets.

Edit `.env`: set `POSTGRES_PASSWORD` to a URL-safe random value (for example,
`openssl rand -hex 32`), set a long random `VICO_DASHBOARD_TOKEN`, and configure
your AI provider. The example uses Ollama on the Docker host; install the
configured model there or change `OLLAMA_BASE_URL` to your secured provider.
Configure Google and WhatsApp values if those integrations are needed.

Start vicoAI:

```sh
docker compose up --build -d
docker compose ps
docker compose logs -f app
```

For an existing deployment that reports a missing database table after an
application update, run the migration service and then recreate the app:

```sh
docker compose run --build --rm migrate
docker compose up --build -d app
```

The migration command must complete successfully before the updated app can
read or write business knowledge. Check migration output with
`docker compose logs migrate`; do not create the tables manually.

Open [http://localhost:3011/dashboard](http://localhost:3011/dashboard). The
dashboard uses `VICO_DASHBOARD_TOKEN` from `.env`. Stop the stack with
`docker compose down`; persistent data remains in Docker volumes. To remove
that data as well, use `docker compose down --volumes`.

The app image is named `vicoai:local`; the Compose project and containers use
the `vicoai` name. `.env` is excluded from the Docker build context and should
never be committed. By default, Docker publishes the app only on
`127.0.0.1`; set `DOCKER_BIND_ADDRESS=0.0.0.0` only when intentionally exposing
it behind appropriate network controls and an authentication boundary.

### AI provider configuration

The application selects one AI provider at startup with `AI_PROVIDER`. It defaults
to Ollama and creates only that provider.

For local development with Ollama:

```dotenv
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_MODEL=phi3
OLLAMA_NUM_CTX=2048
OLLAMA_NUM_PREDICT=200
OLLAMA_TIMEOUT_MS=120000
APP_TIME_ZONE=Africa/Nairobi
```

`APP_TIME_ZONE` is the valid IANA timezone used when a Calendar request does
not specify one and the user's saved timezone is unavailable.

Run Ollama locally, download the model, then start the application:

```sh
ollama serve
ollama pull phi3
npm run dev
```

Keep the Ollama API bound to localhost for local development. The base URL can
be changed to use a separately secured remote Ollama server.

To select OpenAI instead, configure its existing credentials and model:

```dotenv
AI_PROVIDER=openai
OPENAI_API_KEY=your-api-key
OPENAI_MODEL=gpt-4o-mini
```

`OPENAI_API_KEY` is required only when OpenAI is selected. The AI response
includes the selected provider and model in its metadata.

To use Groq, configure its API key and model:

```dotenv
AI_PROVIDER=groq
GROQ_API_KEY1=your-first-api-key
GROQ_API_KEY2=your-second-api-key
GROQ_AI_MODEL=llama-3.3-70b-versatile
```

Groq accepts `GROQ_API_KEY` as a single-key compatibility setting, or numbered
`GROQ_API_KEY1`, `GROQ_API_KEY2`, and so on. It tries keys in numeric order and
rotates to the next key when Groq returns HTTP 429 or a quota/rate-limit error.
If every configured key is limited, the request fails explicitly and the next
request starts again from the first key. Groq uses its OpenAI-compatible chat
completions API. Key rotation does not bypass organization-level model quotas;
keys belonging to the same organization can share those limits.

### AI orchestration and request flow logs

The complete planning → validation → tool execution → synthesis → WhatsApp
delivery lifecycle is documented in [AI orchestration flow](docs/ai-orchestration.md).

Structured info logs correlate incoming requests, memory search, AI planning,
approval evaluation, tool execution, synthesis, and delivery with a `flowId`.
Google Calendar and Gmail service calls log API operation, status, duration,
and result count. OAuth authorization, token exchange, credential lookup,
refresh, and refresh persistence log only operation metadata and timings.
Tokens, authorization codes, email contents, calendar event contents, and Gmail
search queries are not included. The default `LOG_LEVEL=info` includes these
lifecycle logs.

### Synthetic assistant evaluation

Run the assistant evaluation with fixed synthetic Calendar and mailbox tools:

```sh
npm run assistant:evaluate -- --dry-run
npm run assistant:evaluate
```

The first command validates the suite without making model calls. The baseline
command runs the golden cases through the real orchestration and booking paths,
then asks a separately configured reviewer model to score each reply. Set
`ASSISTANT_EVAL_REVIEW_MODEL` to a model different from the configured assistant
model before running it. Model credentials must already be configured for the
selected provider; the evaluator does not access real Calendar, mailbox, memory,
or WhatsApp services. Generated run records are written with owner-only file
permissions under the ignored `.assistant-evaluation/runs/` directory. Each run
is capped at 40 cases, 180 provider calls, 120,000 estimated tokens, and a
conservative estimated cost of $2.

The baseline does not change prompts or settings. Review its report before
starting any tuning rounds.

### Internal execution dashboard

The TypeScript control dashboard is served at `/dashboard`. Configure a long,
random `VICO_DASHBOARD_TOKEN` before using it; the browser prompts for this
bearer token and keeps it in the current tab's session storage. Dashboard API
routes return `503` until the token is configured and require it on every
request. Keep the service behind HTTPS and a trusted private network as well;
this token protects the new dashboard APIs, not the application's other
pre-existing HTTP endpoints.

Apply the database migration before starting the dashboard:

```sh
npm run db:migrate
npm run build
npm start
```

For local development, `npm run dev` compiles the browser TypeScript and starts
the existing Fastify server. Open `http://localhost:3000/dashboard`.

The dashboard offers an API playground, searchable/paginated execution history,
SSE updates backed by persisted events, an AI inspector, integration
configuration indicators, recent execution logs, and a Knowledge page for the
editable business knowledge base and unanswered-question list. The new
`/api/dashboard/run`, `/api/dashboard/config`, and `/api/dashboard/executions`
endpoints are protected by the dashboard bearer token. SSE uses database
polling, so updates and reconnect replay work across app processes; a dropped
browser connection does not cancel execution.

The Knowledge page stores plain-text sections with one explicitly classified
fact per line, for example:

```text
## Products
[SHAREABLE] The POS supports inventory sync and receipts.
[NEEDS TEAM] Confirm whether the POS supports offline sales.
[INTERNAL] Private payment details.
```

Only relevant Shareable facts are supplied to the model. Internal fact text is
never sent to it; Needs Team facts are only used to direct a confirmation
response. Unanswered questions are aggregated in the knowledge-gap list, with
email addresses, phone numbers, and long number strings redacted. Adding a fact
from a gap appends it to the knowledge base and resolves that gap. The
`0011_business_knowledge` migration must be applied before using this page.

### Website knowledge crawl

The first website-knowledge stage can be run manually after applying the
database migrations:

```sh
npm run db:migrate
npm run website:crawl
```

The bounded crawler follows `vyqor.co.ke` pages listed in its sitemap and
internal links, respects `robots.txt`, and prints extracted passages with
their source page and status. Public-looking facts are stored as Shareable;
prices, contact details that may be personal, and case-study content are
marked Needs review. JavaScript-rendered pages use local headless Chrome; set
`WEBSITE_CHROME_PATH` if the Chrome executable is not on `PATH`.

At this stage, website facts are stored separately and are not yet used in
assistant replies or editable from the dashboard. Review and reply integration
are subsequent stages.

The API playground includes a conversation key, defaulting to `test-001`.
Requests with the same key reuse persisted conversation history and booking
state; use a different key for an isolated conversation or select **Clear
conversation** to reset the current key. The server sends at most the latest
20 messages to the model along with the booking-state summary.

Execution records are retained for 30 days. Credentials and email addresses
are redacted; email bodies, snippets, and raw bodies are omitted from persisted
trace fields. Oversized text fields include an explicit truncation marker.
Consequently, model input and tool context in the inspector reflect the actual
provider payload with these privacy redactions applied; do not use trace data
as an unredacted source archive. Integration indicators show configuration
presence only and do not claim a live connection test.

### Booking action mode

Set `FLOW_COMPLETE=false` (the default) while testing. Booking calendar writes
and assistant/booking WhatsApp replies go through the action gateway; test mode
records simulated actions in PostgreSQL and does not create Google events or
send those replies to WhatsApp. Simulated online calendar events use a clearly
fake `meet.google.test` link. Read-only calendar lookups continue to use Google.

Do not set `FLOW_COMPLETE=true` until the remaining booking-flow phases and
live integrations have been implemented and tested. The value is read at
startup, so changing it requires restarting the service. Each startup logs the
active `LIVE` or `TEST MODE` state. Apply the migration with `npm run db:migrate`
before running in test mode so simulations can be persisted.

### Single-owner configuration

Vico AI uses one WhatsApp business phone and one Google account. Configure
`WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_ACCOUNT_ID`,
`WHATSAPP_WEBHOOK_SECRET`, and `WHATSAPP_VERIFY_TOKEN`. The app creates or
resolves one internal owner row in PostgreSQL and links it to the WhatsApp
integration identified by the configured phone-number and business-account
IDs. This internal UUID continues to back memory, approval, and audit foreign
keys; `APP_OWNER_USER_ID` is not required.

Configure the Meta WhatsApp webhook callback as
`https://<public-app-host>/api/webhooks/whatsapp` for both verification and
event delivery. The host must be publicly reachable over HTTPS. Set Meta's
Verify Token to the same value as `WHATSAPP_VERIFY_TOKEN`; set
`WHATSAPP_WEBHOOK_SECRET` to the Meta app secret used to sign webhook payloads.
These are different values. In the Meta app's WhatsApp webhook configuration,
subscribe the WhatsApp Business Account to the `messages` field. Keep
`WHATSAPP_PHONE_NUMBER_ID` and `WHATSAPP_BUSINESS_ACCOUNT_ID` aligned with the
phone number and business account subscribed in Meta.

Meta webhook requests must have a valid `WHATSAPP_WEBHOOK_SECRET` signature and
match the configured receiving phone-number and business-account IDs. Any
sender can message the business number; sender phone numbers are not used as
an authorization allowlist. All senders use the same owner context and can
potentially trigger access to that owner's memory and connected Google data.
The direct message ingest endpoint likewise accepts any sender only when its
HMAC signature is valid. Keep these endpoints behind appropriate operational
controls and monitor access.

There are no user-registration or user-profile API routes. A valid Meta webhook
signature proves the request came from Meta, not that the sender is the owner.
The other HTTP API routes also have no authentication middleware. Keep
Calendar, AI, messaging, and approval routes behind a trusted private network
or an upstream authentication boundary.

### Google OAuth permissions

Vico AI uses one shared Google account. Configure the OAuth application:

```dotenv
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REFRESH_TOKEN=
GOOGLE_REDIRECT_URI=http://localhost:3020/google/redirect
GOOGLE_TOKEN_ENCRYPTION_KEY=
```

The Google client ID and secret identify the OAuth application; they do not
authorize access to an account.

`GET /api/google/connect` starts authorization. The URL requests offline access,
the `calendar.events`, `gmail.readonly`, and `gmail.send` scopes, and includes
previously granted scopes. Consent is prompted when neither a stored nor
environment refresh token is available. Complete authorization in the same
browser that called `/api/google/connect` so the HttpOnly OAuth state cookie is
sent to `/google/redirect`. The callback validates the cookie before the
existing Google OAuth client exchanges the code at
`https://oauth2.googleapis.com/token`. The callback returns only a connection
confirmation; raw tokens are never returned or logged.

Google credentials are encrypted with AES-256-GCM using
`GOOGLE_TOKEN_ENCRYPTION_KEY`, a base64-encoded 32-byte key. Keep this key
stable and secret; changing or losing it makes persisted credentials
undecryptable. Access and refresh tokens are stored encrypted in the shared
`oauth_tokens` record. On startup, Gmail and Calendar load that record and
decrypt credentials in memory. An optional `GOOGLE_REFRESH_TOKEN` is a bootstrap
fallback when no stored connection exists. OAuth callback and refresh token
responses must be persisted successfully before the operation is considered
successful. If authorization is revoked, reconnect through
`GET /api/google/connect`.

`GET /api/google/calendar/events` and Gmail use the same in-memory credentials.

Swagger documents two direct Gmail API operations:

- `GET /api/google/gmail/messages?q=in%3Ainbox&maxResults=5&includeBody=false` searches the configured Gmail account. Results include message metadata and snippets. Set `includeBody=true` to include plain-text message bodies; private email responses are redacted from HTTP response logs.
- `POST /api/google/gmail/send` sends a plain-text email through `GmailService`. The body fields are `to`, optional `cc` and `bcc`, `subject`, and `body`. Ordinary email may be sent immediately; sensitive email is evaluated by `ApprovalService` and returns HTTP `202` or `403` instead of falsely reporting delivery.

Approve or reject a pending send using `POST /api/approvals/{approvalId}/decision`. A pending approval is not sent mail and must never be represented as successful delivery.
The backend refreshes expired access tokens using the stored refresh token and
persists updated credentials before returning an authenticated client. The
configured `GOOGLE_REDIRECT_URI` must exactly match the URI registered in Google
Cloud Console. Locally, the default is
`http://localhost:3020/google/redirect`. On Render, when `GOOGLE_REDIRECT_URI` is
not explicitly set, it is derived from `APP_BASE_URL` or Render's
`RENDER_EXTERNAL_URL`. These API routes do not require a Google bearer token from
the caller.

The PostgreSQL migrations must be applied before connecting Google. This
application currently has no API authentication middleware. Any caller
able to reach the AI or Calendar HTTP routes can potentially access the owner's
Google account data. Keep those routes behind a
trusted private network or add an application authentication boundary before
public deployment. The OAuth state cookie prevents callback CSRF; it does not
authenticate the operator or protect the Calendar/AI endpoints.

### Public website and Google OAuth branding

The HTML homepage, privacy policy, and terms are publicly served at `/`,
`/privacy-policy`, and `/terms-of-service`. The application uses
`APP_BASE_URL` for their canonical URLs; on Render it falls back to
`RENDER_EXTERNAL_URL` when `APP_BASE_URL` is unset. Set `APP_BASE_URL` to the
verified public HTTPS origin when using a custom domain. The Docker image must
include the `public/` directory, which the repository Dockerfile copies.

Configure Google Cloud Console to match the verified public site:

- OAuth consent screen application name: `Vico AI`.
- Application homepage: `https://<verified-domain>/`.
- Privacy policy: `https://<verified-domain>/privacy-policy`.
- Authorized domain: the owned registrable domain (for example, `example.com`,
  with no scheme, path, or port).
- OAuth web client authorized redirect URI:
  `https://<verified-domain>/google/redirect`.

Replace `<verified-domain>` with the public host under a domain the operator owns
and has verified in Google Search Console. A Render `*.onrender.com` hostname is
Render's domain and does not establish ownership of a custom domain. For a
custom domain, configure it in Render, set `APP_BASE_URL` to its HTTPS origin, set
`GOOGLE_REDIRECT_URI` to the exact callback URI above, and register that exact
URI in the OAuth client. The alternative callback path
`/api/google/callback` is supported by the app but should not be registered
unless intentionally used.

The public pages do not add authentication to or change the behavior of API
routes. This application currently has no built-in HTTP authentication
middleware; all API endpoints require deployment-level network restrictions or
an upstream authentication boundary.

### Risk-based approvals

Calendar lookup, Gmail search/read, calendar event creation, and ordinary
outgoing email are low-risk operations. Calendar updates, deletions, sensitive
email sends, email deletions, and sensitive forwards require approval. Email
classification uses conservative server-side rules; `SENSITIVE_EMAIL_KEYWORDS`
can add comma-separated organization-specific indicators. It cannot remove the
built-in checks.

Pending actions are stored in the PostgreSQL `approval_requests` table and
expire after `APPROVAL_TTL_MS` (10 minutes by default). Approve or reject a
request with `POST /api/approvals/{approvalId}/decision`, sending the owner
`decision` of `approve` or `reject`. The application resolves the owner through
the configured WhatsApp integration IDs;
only the stored action and payload are used, and repeated decisions do not
execute an action again.

This application does not implement HTTP authentication. Keep the decision
endpoint behind a trusted private network or an upstream authentication
boundary. Sensitive Gmail sends and Calendar modifications/deletions continue
to require the existing approval workflow.
