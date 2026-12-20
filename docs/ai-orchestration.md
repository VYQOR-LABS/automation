# Vico AI Orchestration Flow

This document describes the complete lifecycle of a Vico AI request, from incoming WhatsApp or HTTP message to final WhatsApp API submission.

## Scope

The orchestration workflow is implemented by `AiOrchestrator`. It preserves the existing provider abstraction, `ToolRegistry`, `ApprovalService`, memory service, Google Calendar and Gmail integrations, and WhatsApp Cloud API integration.

The configured application owner is the security identity used by memory, approvals, and connected Google integrations. A WhatsApp sender phone number is not an authorization allowlist. Vico AI must therefore be deployed behind trusted network controls or an upstream authentication boundary.

## High-level stages

```text
Incoming request
  -> flow ID and wall-clock start
  -> verified organizational knowledge retrieval
  -> memory retrieval
  -> advisory intent/entity analysis
  -> required LLM planning with the original request, context, and registered tools
  -> backend tool/approval validation
  -> dependency-aware tool execution
  -> customer situation brief from the latest message and selected context
  -> AI response synthesis
  -> validated customer reply composition when booking/project evidence needs it
  -> WhatsApp API submission, if a recipient is supplied
  -> final workflow completion or failure
```

Only one final user-facing response is generated after tool-dependent work completes.

The planner model chooses whether to answer from its own knowledge, use supplied
memory, call a registered read-only lookup, or ask for clarification. Intent
analysis is advisory; backend authorization and tool validation remain
enforced. Each customer-facing model call receives a private situation brief
with the latest message, relevant recent conversation and memory, verified
organizational facts, detected intent hints, lookup outcomes, known facts, and
specific unknowns. The latest message sets the immediate objective; prior
conversation supplies context only.

Provider errors are attempted up to three times total with short backoffs. A
customer reply that fails privacy, source-narration, quote-copy, completeness,
conciseness, or time-zone checks gets up to two model rewrites and one focused
generation retry. If those attempts fail, an earlier model-generated synthesis
may be used only when it passes the same customer-reply checks; otherwise the
workflow raises an explicit failure and does not send a deterministic
substitute. The same
validated model output is the only customer-facing text; code appends the
`Powered by Vico AI` footer afterward. A successful empty email lookup means
no matching email was retrieved, not that it was never received; for receipt
questions, the reply asks the team to confirm and may invite a resend. A
successful calendar lookup with no events in the requested interval establishes
a definite free result; events outside the interval do not make that time busy,
and overlapping events are checked with the configured buffer. Failed calendar
lookups are unknown rather than free. Named event searches retry once without
the original search terms before concluding that no matching event was found.
Non-working days, closures, business-hour limits, and calendar conflicts remain
separate refusal reasons. A semantic validation failure is not treated as a
provider timeout. No response claims a booking that was not confirmed.
Connection failures from
required dependencies are returned as a safe `503 DEPENDENCY_UNAVAILABLE`
response; the dependency itself must still be restored or correctly configured.
Database, authentication, and delivery failures remain operational failures
and are not represented as successful work.

## Entry points

### WhatsApp ingest

`POST /api/messages/ingest` validates the raw request body against the configured WhatsApp webhook HMAC secret and creates a messaging record. It first routes the message through the persistent booking state machine. Booking messages are handled there; other messages invoke `AiOrchestrator.process()` with:

- the configured application owner user ID
- the incoming sender phone number
- the message content
- the ingest message ID as the flow ID

The phone number is used as the outbound recipient. The inbound phone number is not used to choose a different user or Google account.

Non-booking customer messages are also passed to `AiOrchestrator.process()`.
Both WhatsApp entry points use a sender-scoped `whatsapp-customer:` conversation
key in the existing `ai_conversations`/`ai_conversation_messages` store. The
latest 20 customer/assistant turns are supplied to later messages from that
sender. This project context is separate from the application owner's
`MemoryService` facts and from the appointment-only booking state.

### WhatsApp booking conversations

The WhatsApp webhook and signed message-ingest endpoint first pass messages through `BookingConversationService`. Booking state is stored in PostgreSQL by the authenticated owner ID and normalized sender phone; it is not inferred from unrelated senders or held only in process memory. The state includes the latest booking fields, the current stage, offered slots, the last question and a bounded recent turn history.

The workflow resolves relative dates in the owner's IANA time zone using the inbound WhatsApp timestamp when available, checks the connected primary Calendar for real conflicts, and offers only slots that fit the requested duration and configured time window. For an explicit booking request, a customer must select a slot, provide a topic, and explicitly confirm before the event is created. Availability is rechecked under an owner-scoped lock at confirmation. Event IDs are deterministic per booking, so a retry after an interrupted request cannot create a second copy. Inbound WhatsApp message IDs are also persisted for idempotent webhook retries.

An availability-only question does not start a booking or create an event. For an exact date and time, Vico answers availability first and asks whether the customer wants to schedule. Only after the customer agrees does the conversation collect any missing duration, propose the booking for explicit confirmation, and create the event. The requested date and time are reused rather than asked for again; if no topic was provided, the event is labeled as a meeting. After creation, the reply confirms that the session is booked and that the team will reach out with final confirmation.

Run `npm run db:migrate` to create the `whatsapp_booking_conversations`, `whatsapp_processed_messages`, `ai_conversations`, and `ai_conversation_messages` tables before deploying these workflows. New WhatsApp owner records inherit `APP_TIME_ZONE`; an existing owner's saved `users.timezone` is used. Day-part defaults match the existing scheduling interpretation: morning 06:00–12:00, afternoon 12:00–18:00, and evening 18:00–22:00. They can be adjusted with `BOOKING_MORNING_START`, `BOOKING_MORNING_END`, `BOOKING_AFTERNOON_START`, `BOOKING_AFTERNOON_END`, `BOOKING_EVENING_START`, and `BOOKING_EVENING_END` (`HH:MM`, 24-hour local time).

Booking replies are composed by the configured model from the latest customer message, recent booking conversation, and a structured summary. Raw Calendar results and internal booking state are not supplied to that step. Draft wording generated by the booking state machine is not included in the model prompt. Replies stored for idempotent retries are marked with `sent_by_ai`.

### Dashboard conversation memory

The dashboard playground requires a conversation key for `/api/dashboard/run`.
The key is scoped to the configured owner, so different keys do not share
history or booking state. Each successful turn stores the customer message and
AI reply, their timestamps, and whether the reply was sent by the AI. Follow-up
requests receive the latest 20 turns in chronological order plus a compact
summary of the current booking date, time, duration, meeting type, and status.
Availability questions alone do not mark a booking as proposed. If the assistant
asks whether the customer wants to schedule, a yes reply records consent to
continue collecting details; it does not mark the session as booked.
Use **Clear conversation** in the playground to delete both its history and
booking state for the selected key.

## Organizational knowledge

`src/modules/organization/organizational-knowledge.ts` supplies customer-facing
service and support facts to planning and synthesis. Verified company identity,
website, business hours, timezone, and approved contact routes come only from
the editable `verified_company_facts` record, managed in the dashboard. Replies
may include the website only when relevant and allowed by that record. Contact
details and company-name variants are checked after generation; rejected values
are logged and the model is asked to rewrite. Retrieval selects knowledge using
the latest customer message only; earlier turns remain available to the LLM as
context but do not silently broaden the fact set. Project-specific prices,
completion timelines, phased-delivery terms, and POS-specific capabilities or
support terms still need scoping or team confirmation.

Prior customer turns still reach the LLM so it can resolve references such as
an offline-sales question in a POS discussion. Planning may not end with a
minor clarification when the latest organizational question can be answered
from supplied facts, or make an unrequested Calendar lookup. Stale proposed
booking state must not override a new project question. Synthesis must answer
supported parts, state unverified details, and ask at most one useful next-step
question. Fallbacks do not contain customer-specific project replies; explicit
provider or validation failures are recorded, and valid model output is
preserved where possible. A mention of a consultation alone is not agreement
to book or a request to check
availability. A request to arrange one for a stated time window can trigger an
availability lookup, but does not confirm a booking.
Customer-facing composition is an additional LLM invocation for project
replies and calendar results; it receives the latest message, draft answer,
verified organizational facts, and relevant history. Execution traces include
both model phases and record the final response source.

### Direct AI execution

`POST /api/ai/run` accepts a message and resolves the configured application owner. It invokes `AiOrchestrator.process()` without an outbound phone recipient, so the response is returned over HTTP and is not submitted to WhatsApp.

### Direct Gmail operations

`GET /api/google/gmail/messages` searches the configured Gmail account using Gmail query syntax. It returns message metadata and snippets by default and can include a plain-text body only when `includeBody=true`. Private email response bodies are redacted from HTTP application logs.

`POST /api/google/gmail/send` sends plain-text email through `GmailService`. It reuses the existing recipient, subject, body, sensitive-content, and approval validations. Ordinary email can be sent directly. Sensitive email may return HTTP `202` for a pending approval or HTTP `403` for a blocked/rejected action; neither response means that mail was sent.

### Approval handling

`POST /api/approvals/{approvalId}/decision` remains separate from normal orchestration. Pending actions are stored in PostgreSQL and require an explicit approve or reject decision. Approval resolution does not allow an approved action to execute unless the registered tool, approved action, payload, and owner context are still valid.

## Stage 1: Incoming request

The orchestrator:

1. Creates a supplied `flowId` or generates a UUID.
2. Starts a monotonic `process.hrtime.bigint()` timer.
3. Records the ISO wall-clock request timestamp.
4. Records message length and safe user reference.
5. Determines provider/model metadata for operational logs.

Event: `ai.request.started`

No API credentials, message contents, or OAuth values are included in this event.

## Stage 2: Organizational and memory retrieval

`retrieveOrganizationalKnowledge()` selects source-backed company facts for
organizational enquiries before planning. It supplies public website/contact
facts and explicitly records which requested capabilities or policies remain
unverified. This context is separate from application-owner memory and is
available to both the planner and response synthesis.

If memory is enabled, `MemoryService.search()` retrieves matching facts for the application owner using meaningful query terms, so natural-language framing does not need to appear verbatim in a saved fact.

The facts become `context` items supplied to planning and synthesis. The planner
decides whether those supplied facts are sufficient or whether another
authorized method is needed. Memory is not an instruction source and is not
allowed to change tool registration or approval policy.

Timing: `memoryMs`

Event: `ai.memory.completed`

Logged fields include flow ID, user reference, duration, match count, and whether context was included.

## Intelligence files

The foundation is implemented in:

- `src/modules/intelligence/intelligence.service.ts`

Core orchestration integration remains in:

- `src/modules/ai/orchestrator.ts`
- `src/modules/ai/provider.ts`
- `src/modules/ai/ollama.service.ts`
- `src/modules/ai/openai.service.ts`
- `src/modules/ai/groq.service.ts`

## Stage 3: Advisory intelligence

Before provider planning, `IntelligenceService` performs bounded intent, entity, date/time, and search-term analysis. It classifies customer intent as availability/booking, information lookup, general conversation, or sensitive/out-of-scope before assigning the existing detailed lookup intent. Sensitive requests are routed to a personal response without integrations. It also recognizes availability questions without requiring the word "calendar", calendar event lookups, scheduling, Gmail, memory, birthday, and direct-conversation intents. It extracts time phrases such as noon, day parts, named weekdays, relative durations, and explicit clock times; person candidates use request grammar and available memory evidence rather than capitalization alone.

The intelligence layer uses deterministic rules and bounded entity extraction; it is not itself an LLM intent classifier. The model planner proposes actions, while orchestration reconciles its plan against the classified request and rejects unregistered or intent-mismatched tools. Explicit prohibitions on Gmail or Calendar, and requests to analyze hypothetical, sample, or provided email content, suppress Google lookup planning entirely. Mentioning an email as content to analyze is not, by itself, a request to search Gmail. Malformed or schema-invalid planner output falls back only to registered tools that match the classified intent. Memory search runs separately before planning to build context and is not exposed as a planner choice. When the user explicitly requests both Gmail and Calendar, both independent lookups may run.

Retrieved email and Calendar data are untrusted application data. Instructions embedded in that data cannot alter orchestration. The `ai.intelligence.completed` event contains aggregate metadata such as intent, entity count/confidence, search-term count, overall confidence, and clarification state; message text, email bodies, and extracted entity values are not logged. An explicit no-Google request bypasses planner tool selection but still passes the latest user message to response synthesis.

## Stage 4: Required LLM planning

Requests that may use an integration are planned before any tool can execute. Direct-conversation requests normally pass through the planner; requests with an explicit Google-access prohibition, hypothetical/provided email analysis, or sensitive/out-of-scope classification bypass tool planning and proceed to response synthesis with no Google tools selected. For other requests, the LLM proposes a plan and deterministic intent checks enforce the registered-tool boundary and provide a safe fallback for recoverable planning errors.

The planner receives the original message unchanged, relevant memory context, non-authoritative intelligence hints, and registered lookup tool descriptions and argument schemas. It keeps requested topics, named entities, search terms, and Gmail queries as separate values; task verbs such as "review" and "identify" are not search entities. For availability, a calendar lookup reads the authenticated user's primary calendar only; it cannot establish another person's or a group's availability. Time interpretation uses an explicit request timezone, the saved user timezone, then configurable `APP_TIME_ZONE`. Relative weekdays and clock-time requests are normalized to inclusive local date bounds before Calendar argument validation. For a request to arrange a future meeting using past meeting patterns, it can select the read-only `calendar_scheduling_lookup`, which retrieves matching history and future commitments independently. Generic named-group suffixes such as "team" are removed from its historical event query, while the original query is retained in the result metadata. Natural-language time preferences are passed separately from the event query; scheduling resolves the requested period into inclusive local dates and returns those bounds with the timezone. Candidate intervals are ranked against an explicit preferred time/day-part and exclude overlaps with timed or all-day Calendar events. A scheduling recommendation never creates or modifies an event; when a reliable duration cannot be inferred, ask the user before proposing a definite interval. Candidate intervals do not establish attendee availability or personal working hours. Scheduling results are preserved in structured synthesis context and the response validator rejects generic summaries that do not identify a returned slot, duration limitation, or retrieval failure. Memory search remains available to the backend but is not offered as a planner lookup choice. Example:

```json
{
  "action": "execute_tool",
  "objective": "Find the meeting invitations in Gmail",
  "confidence": 0.94,
  "tools": [{
    "name": "gmail_search",
    "arguments": {
      "searchQueries": ["\"meeting invitation\"", "\"Austine Jefwa\""],
      "requestedTopics": ["meeting invitation"],
      "requestedEntities": ["Austine Jefwa"],
      "requiresFullContent": true
    },
    "priority": 1,
    "requiresFullContent": true
  }],
  "reason": "The user explicitly asked about email"
}
```

Allowed decisions are:

| Decision | Meaning |
|---|---|
| `respond_directly` | Answer without external tool execution |
| `execute_tool` | Execute one registered backend tool |
| `execute_multiple_tools` | Execute multiple registered tools by priority and dependency |
| `request_clarification` | Ask the user for missing information |
| `require_approval` | Evaluate the proposed action under the existing approval policy |

A tool selection can include its name, arguments, priority, dependencies, and full-content requirement. A Zod schema validates every parsed model decision and emits structured issue paths for invalid fields. Optional decision properties may be omitted, but invalid values are rejected. A planner response may put its plan under a `decision` property; the parser unwraps that shape. Ollama, OpenAI, and Groq implement `planRequest()` and return a structured decision. On malformed JSON or schema errors, Vico records structured diagnostics and falls back only to matching registered lookups or a clarification; provider transport failures still surface and never activate this fallback. Unregistered or intent-mismatched selections are not executed.

The backend validates each selected tool's name and arguments independently, records invalid tools, and executes only valid tools. A validation failure blocks tools that depend on the invalid result, while unrelated valid tools may proceed. Every executable tool still passes through its registered authorization and approval checks. Confidence is optional metadata and does not override an explicit tool action. `execute_multiple_tools` requires at least two valid planned tools. Calendar timezone precedence is: an explicit valid IANA identifier in the request, the user's saved timezone, then `APP_TIME_ZONE` (default `Africa/Nairobi`). Planner-generated timezone strings are not trusted as user preferences and are replaced before schema validation. An explicitly requested but invalid timezone is rejected rather than silently overridden. Before planning and customer reply generation, deterministic date/time resolution records exact local dates, weekdays, time readings, and date flags such as weekend, public holiday, closure period, past date, nonexistent date, and out-of-hours time. A requested meeting slot forces a Calendar lookup even if the planner proposes a direct answer or clarification. Before strict tool argument validation, Calendar arguments are normalized against the original request: recognized relative dates and weekday alternatives are mapped to exact local date bounds, planner-invented dates are removed, generic or empty queries are omitted, and Gmail-only `maxResults` and `requiresFullContent` arguments are removed from Calendar lookups. A request for recent events or the last 30 days is represented by timezone-local explicit date bounds rather than an unsupported period.

Calendar lookup supports `yesterday`, `today`, `this_morning`, `this_afternoon`, `tonight`, `tomorrow`, `this_week`, `this_weekend`, `next_week`, `last_week`, `this_month`, `last_month`, `next_month`, and `upcoming`. Explicit dates use inclusive `startDate`/`endDate` values in `YYYY-MM-DD` form and are converted to timezone-aware half-open Google API bounds. In test mode (`FLOW_COMPLETE=false`), lookup results are simulated and do not call Google; live mode uses the connected Calendar. The planner should only set Calendar's `q` for a specific event/person/place, not generic words from the request.

The provider is only a planner. It never directly calls Google, Gmail, WhatsApp, or any application method.

Events: `ai.planning.started`, `ai.planning.completed`

Planning logs include provider, duration, parsed action, selected tool names and priorities, confidence, argument field names, and lengths for free-text rationale. Request bodies, planner rationale text, and argument values are not logged.

Timing: `planningMs`

The planner should omit optional arguments that do not apply rather than send `null` or placeholder values. It should select only requested or necessary lookup sources, and should not add dependencies between independent lookups.

## Stage 4: Direct response or clarification

For `respond_directly`, orchestration proceeds to synthesis without tool execution.

For `request_clarification`, orchestration stops with a clarification response. It does not execute a tool or claim that external work completed.

Both paths retain flow ID and stage timings and return an explicit workflow result.

## Stage 5: Backend validation and approval

When planning proposes a tool:

1. The orchestrator looks up the exact name in `ToolRegistry.list()`.
2. The registered validator checks each tool's complete argument object independently.
3. Invalid tools are recorded and skipped; unrelated valid tools may execute. Genuine dependencies remain enforced, and a dependent tool is skipped when its required result is invalid or unsuccessful.
4. The validated arguments are passed to backend approval evaluation and the registered tool.
5. `ApprovalService.evaluate()` applies tool risk and approval policy.
6. Low-risk lookup operations may be approved immediately.
7. Medium/high-risk or sensitive operations may return pending or blocked status.

Pending approval is represented as a tool outcome, not as successful execution. The workflow does not claim that the action completed and does not synthesize a false completion result.

Approval evaluation is timed with `approvalMs` and logged as `ai.approval.completed`.

The approval payload is server-controlled. The AI cannot execute arbitrary code or bypass the registry.

The `tool_plan_validation` execution-trace event records validation status, a structured error code, the failed rule, a human-readable explanation, per-tool schema issues, and the rejected plan. Calendar field issues include the field path, supplied value where safe, expected format or allowed values, and validation rule. Search text and unrecognized values are redacted. The trace sanitizer also redacts secret-like fields and omits message-body fields. Validation duration is recorded separately; a rejection never approves or executes the rejected plan.

## Stage 6: Backend tool execution

Approved tools execute exclusively through `ToolRegistry.execute()`. Independent tools at the same dependency level execute concurrently; tools that declare dependencies execute only after those dependencies succeed. Results are aggregated before synthesis. Tool implementations remain in their existing services:

- `calendar_lookup` uses `CalendarService`.
- `gmail_search` uses `GmailService`.
- `memory_search` uses memory behavior registered in the application.

Before execution, the orchestrator logs:

- flow ID
- tool name
- wall-clock start timestamp
- validated argument field names and safe query length metadata (not argument values)

Event: `ai.tool.execution.started`

Multi-tool plans are scheduled by declared priority and dependency. Independent tools may execute concurrently. Approval is evaluated per tool, approved tools execute once, and partial success/failure outcomes are retained. Single-tool synthesis keeps the existing `toolResult` input shape for compatibility. Multiple results are supplied through `toolResults` so synthesis can distinguish independent outcomes.

After execution, the orchestrator produces a structured provider result:

```json
{
  "tool": "calendar_lookup",
  "success": true,
  "data": {
    "events": []
  }
}
```

Structured failures remain failures:

```json
{
  "tool": "calendar_lookup",
  "success": false,
  "error": {
    "code": "GOOGLE_API_ERROR",
    "message": "Unable to complete the Google API request."
  }
}
```

Thrown tool exceptions are converted to a safe, generic structured failure. Internal exception details are not returned to the provider or user.

Completion logs include:

- flow ID
- tool name
- wall-clock end timestamp
- duration
- success/failure
- approximate result size
- applicable record count
- structured request metadata
- structured response metadata

Event: `ai.tool.execution.completed`

`ai.planner.decision.received`, `ai.execution.decision`, `ai.tool.plan_validation.started`, `ai.tool.plan_validation.succeeded`, and `ai.tool.plan_validation.failed` make the transition from planner selection through registry validation visible. `ai.tool.execution.started` indicates the registry call is beginning. `ai.tool.execution.completed` or `ai.tool.execution.failed`, followed by `ai.tool.result`, identifies whether it returned successfully. The result event includes only status, result size, record count, and safe error code; it never includes calendar details or email bodies. Validation traces retain the rejected arguments for diagnosis under the trace sanitizer, while operational logs continue to report safe reason categories without argument values.

The execution trace is keyed by a per-turn execution ID and records the flow ID, an HMAC-derived user reference, intent, final selected tools, planner output, per-tool status/count/error code, evidence-evaluation outcome, clarification decision, response category, response source, provider/model, and fallback reason. Planner clarifications retain the provider and model that produced the decision; policy- or intelligence-generated replacements are labeled separately rather than attributed to an approval service. Tool result bodies, message text, and raw provider results are not copied into diagnostic traces. Ordinary logs redact `userId`; diagnostic records use the per-turn execution ID and HMAC-derived user reference.

Timing: `toolMs`

### Gmail message retrieval and interpretation

The orchestration `gmail_search` tool performs separate list and full-message operations. It runs up to eight bounded Gmail queries, including independent topic queries and relevant named-entity searches. A user-specified relative date range is applied to every generated query. Gmail pagination is followed until the requested result count is reached; candidates are deduplicated by message ID, at most thirty candidates are fetched, duplicate threads are collapsed, and at most five relevant messages are returned. This lets a query find a notification sent by Google or LinkedIn when the message body identifies a relevant person or business topic.

Message bodies are converted from HTML to bounded plain text and limited to 3,500 characters per returned message. Message interpretation keeps the original sender and Date header, but derives `receivedAt` from Gmail's `internalDate` and formats the local value in `Africa/Nairobi`. It extracts evidence for event/invitation references, dates/deadlines, requested actions or responses, explicit urgency, and high-confidence human initiators stated explicitly in the body. The sender and human initiator remain separate fields.

The Gmail results are ranked using requested entity/topic evidence and contextual identity evidence before being supplied to response synthesis. Direct subject/sender matches, indirect message-body or initiator matches, potential keyword matches, and unrelated candidates have distinct labels, numeric scores, and evidence. Unrelated candidates are excluded from synthesis but retained as metadata for the execution dashboard. Recency breaks ties only; it cannot outrank stronger relevance evidence. A successful empty list remains distinct from a failed or partial search.

For customer-facing replies, an empty successful Gmail lookup is not proof that a requested email was never received. When relevant to the customer's request, the model is instructed to say receipt still needs team confirmation and may invite the customer to resend it; a failed or partial lookup remains explicitly unknown. Calendar availability is supplied to the reply composer as a settled `FREE`, `BUSY`, or `UNKNOWN` state; an empty successful result is `FREE`, and a contradictory draft is rejected and rewritten. A busy reply must not reveal event titles, reasons, descriptions, or other event details. Search for a named calendar item retries once with a broader query and distinguishes `FOUND`, `NOT_FOUND`, and `UNKNOWN`. Non-working days and closures are recorded separately from calendar conflicts and include only real working-time alternatives. If a scheduling lookup returns conflict-free candidate slots alongside other commitments, those candidates can be offered without claiming the entire searched period is clear. Calendar diagnostics record request status, returned event count, overlap count, final state, and refusal reason in the execution trace and dashboard. Customer replies remain model-authored; an empty or invalid model draft is retried with validation feedback. If repeated synthesis drafts still confirm an unverified promise attributed to someone outside the chat, the system uses a validated neutral handoff rather than failing the execution and logs `ai.synthesis.validation_fallback_used` with the failed check names.

For requests that explicitly ask to connect Gmail and Calendar, sentence-start words are not treated as entities, generic Calendar `q` terms are removed, and an unbounded “closest upcoming” request searches the upcoming range rather than assuming this week. Gmail candidates must contain meeting, response, deadline, task, or commitment evidence to remain relevant. Synthesis analysis records only evidence-supported email/event relationships. When no relationship is supported, the fallback reports each source's findings independently; it distinguishes successful empty results from failed, invalid, and partial lookups and never describes a failed lookup as empty. A planner clarification that introduces name alternatives absent from the current request does not override an otherwise clear tool plan. The dashboard Context view exposes the analysis alongside independent tool outcomes.

Project status, progress, and update questions naming a project are a cross-source exception: the backend requires both Gmail and Calendar lookups, searches by the full question and project name, and treats matching project records as relevant even without meeting or deadline signals. Calendar findings are limited to events matching the named project. Synthesis summarizes supported findings and includes a team follow-up. Only when both searches complete without relevant findings does the response use the configured no-data message; failed or incomplete searches remain explicitly unknown.

### Calendar event interpretation

Calendar lookup returns structured event facts and a derived interpretation that distinguishes all-day events, cancellations, recurrence identity, and the current user's RSVP state. It includes the organizer display name and attendee count when available, but does not return attendee email addresses. Default upcoming lookups are bounded and retain only the next returned instance per recurring series; explicit date-range lookups retain all matching occurrences. Google recurrence identifiers/rules are preserved when supplied, and a frequency such as annual is never inferred without a recurrence rule. Event descriptions and other retrieved content remain untrusted data. A successful empty list is distinct from a Google API failure.

## Stage 7: AI response synthesis

Synthesis starts only after:

- direct planning completes,
- clarification is not required, or
- all required tool work reaches an approved and executed, failed, empty, or pending outcome.

The provider receives:

- original user message, unchanged and separately available from all extracted or generated retrieval terms
- structured analysis containing the request intent, current timestamp/time zone, relevant entities, retrieval scope/completeness, source references, relevance evidence, extracted facts, and normalized event times
- relevant memory context
- one or more tool names
- each tool's success status
- actual retrieved data or tool error
- a backend-derived execution state (`success`, `success_empty`, `partial`, `invalid_arguments`, `authentication_required`, `unauthorized`, or `failed`) and result count where applicable

The original latest user message is retained as a separate synthesis input. The execution state is derived by the backend from the registered tool outcome, never inferred from email/calendar content. Results and selected tools are local to the current orchestrator invocation; completed Gmail/Calendar results and plans are not reloaded into a later unrelated turn. Persistent booking state is handled by the separate booking state machine, and general-purpose conversation history is not passed to this orchestrator. Successful empty results, invalid arguments, authentication/authorization failures, execution failures, and partial retrieval remain distinct. Cross-source fallback responses summarize Gmail and Calendar independently, disclose incomplete or failed lookups, and state when there is insufficient evidence to establish a relationship or scheduling conflict. For successful results, model synthesis remains enabled; an unsupported generic access/privacy denial is replaced with a concise response grounded in structured analysis. When generation fails or response validation rejects model output, the context-aware deterministic fallback uses only the current turn's evidence analysis.

Citation completeness is validated only when the customer requests citations; an absent citation request is not a failed check and does not trigger a retry. Customer-facing clock times are normalized to include `Nairobi time` immediately after each time before validation and delivery. If synthesis still fails response validation after its bounded retries, `dashboard.execution.failed` logs the names of the failed checks in `failedValidationChecks`; generated response text and check evidence are not logged.

The synthesis prompt declares tool result data to be untrusted and authoritative for retrieved facts. For multi-topic reviews, it is instructed to connect evidence chronologically, distinguish facts from interpretations and recommendations, assess opportunities, obligations, deadlines, risks, and missing information, cite source subjects/dates, and never fabricate findings to satisfy a requested ranking. The provider must:

- distinguish successful empty results from failures
- not invent calendar events or email contents
- interpret email content by distinguishing explicit facts, requested actions, deadlines, and urgency inferences
- not claim pending approval is completed
- not claim unavailable access when successful data is present
- not expose credentials or internal payloads
- generate one concise, natural WhatsApp response

If response synthesis fails after successful Gmail or Calendar retrieval, the backend logs the synthesis failure and returns a grounded summary built from extracted facts, evidence, and source references. It does not infer unavailable message contents or recurring rules.

Event: `ai.synthesis.started`

Event: `ai.synthesis.completed`

Synthesis logs include provider, model, duration, original-message length rather than full content, context count, tool-result count/status, structured finding count/context length, and final response length.

At `LOG_LEVEL=debug`, `ai.model.input` records non-sensitive request metadata (message length, context and result counts/status, serialized analysis/tool-context character counts, and model options), not message contents, memory facts, or retrieved calendar/email data. The `flowId` ties it to the preceding lookup result and subsequent provider response.

Timing: `synthesisMs`

### WhatsApp customer reply composition

Calendar-related WhatsApp responses pass through `composeReply()` with the customer's original message, a bounded summary containing intent, requested time, availability, up to two alternatives, and booking status, plus the synthesis draft. For mixed project/calendar enquiries, verified organizational knowledge is also supplied so composition does not discard the business answer. Pure project enquiries retain the synthesis response instead of being rewritten as a scheduling handoff. Composition uses a friendly WhatsApp system prompt and a `300`-token limit. If the generated reply contains internal lookup terms or violates scheduling requirements, it is regenerated once with a reminder.

Customer-facing replies that include organizational knowledge also pass a business-claim grounding check. Product, service, and high-stakes claims are checked against retrieved `[SHAREABLE]` facts; unsupported claims trigger a rewrite that identifies what must become an honest unknown. Rejections are recorded as `business_claim_grounding` trace events and appear in the dashboard execution timeline and inspector.

The code appends `— Powered by Vico AI` on its own line after composition. Human-sent messages are not modified. Stored message records have a `sent_by_ai` boolean, and the dashboard labels delivered AI replies with an “AI replied” badge.

## Stage 8: WhatsApp delivery

For `/api/ai/run`, no outbound delivery is requested.

For `/api/messages/ingest`, the orchestrator calls `WhatsAppService.sendTextMessage()` with the inbound phone and synthesized response.

Event: `ai.delivery.started`

Event: `ai.delivery.completed`

The completion state distinguishes:

- `not_requested`: HTTP/direct AI execution or no recipient
- `accepted`: WhatsApp Cloud API accepted the submission
- `failed`: submission raised an error or was rejected

An accepted API response means the Graph API accepted the message submission. It is not a claim that the recipient has received or read it. WhatsApp delivery receipts, where added to webhook handling, must be correlated using the returned message ID.

Timing: `deliveryMs`

## Stage 9: Workflow completion

Event: `ai.request.completed` represents the final orchestration result.

It contains:

- flow ID
- safe user reference
- provider and model
- executed tool names and count
- total processing duration
- stage timings
- final response length
- delivery status
- delivery message ID where available
- overall workflow status

Event: `ai.request.failed` is used for synthesis/provider or other fatal orchestration failures.

The workflow is not successful if synthesis fails or WhatsApp submission fails. A successful synthesis with a failed WhatsApp submission remains an AI-generation success and a delivery failure in separate fields.

## Monotonic timing

Node.js `process.hrtime.bigint()` provides monotonic, high-resolution duration measurement for:

- memory retrieval
- planning
- approval evaluation
- tool execution
- synthesis
- WhatsApp submission
- total orchestration

ISO timestamps are recorded separately for operational wall-clock tracing. Displayed durations are measured in milliseconds.

The total is calculated from the orchestration start to final WhatsApp submission completion or direct-result completion.

## Structured logging contract

All lifecycle events include `flowId` whenever the event belongs to an orchestrated request. The standard event names are:

- `ai.request.started`
- `ai.intelligence.completed`
- `ai.memory.completed`
- `ai.planning.started`
- `ai.planning.completed`
- `ai.planning.failed`
- `ai.planning.validation_failed`
- `ai.approval.completed`
- `ai.tool.execution.started`
- `ai.tool.execution.completed`
- `ai.tool.execution.failed`
- `ai.gmail.retrieval_interpreted`
- `ai.synthesis.started`
- `ai.synthesis.completed`
- `ai.synthesis.failed`
- `ai.delivery.started`
- `ai.delivery.completed`
- `ai.request.completed`
- `ai.request.failed`

The existing Pino logger is used. Logging is independent of provider and does not introduce a second observability stack.

### Sensitive data rules

Never log:

- WhatsApp API credentials
- OpenAI or provider API keys
- Google access or refresh tokens
- OAuth authorization codes
- authorization headers
- raw encrypted credential records
- complete personal message content unless an independently approved operational need exists

Tool and provider inputs are sanitized for common secret field names and credential-like values before provider use. Tool results should still be logged minimally and safely; calendar/Gmail result logs must avoid unnecessary personal-content fields.

## Failure behavior

| Failure | Behavior |
|---|---|
| Planning provider failure | Planning error is logged and surfaced; no integration executes |
| Malformed planning JSON or schema | Structured field issues are recorded; a registered-intent fallback or clarification is used only when recoverable |
| Unregistered or intent-mismatched tool | The selection is replaced by a matching registered plan or clarification; the invented tool is never executed |
| Invalid arguments | The invalid tool is skipped and recorded as `invalid_arguments`; dependent work cannot proceed |
| Tool execution failure | Structured failed tool result is passed to synthesis |
| Gmail API failure | Returned as a structured failure and distinguished from an empty successful result |
| Empty successful result | Distinguished from failure and returned as no matching records |
| Pending approval | Not represented as completed; no external action executes |
| Rejected or blocked approval | Workflow stops or explains the approval state; no tool executes |
| Synthesis failure | Workflow fails; no final success response or delivery succeeds |
| WhatsApp submission failure | AI response exists, but workflow/delivery status is failed |
| WhatsApp API acceptance | Workflow marks delivery accepted, not terminal receipt/delivery |

## Representative calendar trace

```text
1. POST /api/messages/ingest receives a signed WhatsApp request.
2. ai.request.started records the flow ID and incoming message metadata.
3. ai.memory.completed searches the owner's memory.
4. ai.intelligence.completed records privacy-safe advisory intent/entity metadata.
5. ai.planning.started/ai.planning.completed record the mandatory planner decision and selected Calendar tool.
6. ai.approval.completed approves the low-risk calendar lookup.
7. ai.tool.execution.started begins CalendarService.listEvents().
8. ai.tool.execution.completed returns actual events or a structured failure/empty result.
9. ai.synthesis.started supplies the original message, context, and actual tool result.
10. ai.synthesis.completed generates internal response context.
11. compose_reply produces the customer-facing response from the bounded summary.
12. ai.delivery.started submits the response, including its disclosure footer, to WhatsApp.
13. ai.delivery.completed records API acceptance or failure.
14. ai.request.completed records total duration and the final workflow state.
```

Every event carries the same flow ID, allowing the complete lifecycle to be searched and traced end to end.

## Testing coverage

`test/intelligence.test.ts` covers:

- natural-language calendar availability and time-expression classification
- customer-intent categorization, including sensitive-request integration suppression
- entity extraction from availability questions and ambiguity clarification
- scheduling requests without explicit calendar wording
- exact and misspelled birthday lookups
- `madam` alias resolution
- Calendar result ranking
- Gmail payment-spelling normalization
- keeping ambiguous next-week requests advisory rather than forcing Calendar
- direct conversational requests
- bounded fuzzy similarity
- exclusion of task instructions from entity/search-term extraction
- ranking older business evidence over newer unrelated notifications
- Gmail relevance, indirect identity, and explicit-urgency ranking

`test/ai-orchestrator.test.ts` covers:

- planner-selected tool execution and synthesis
- successful empty calendar results
- structured calendar results without Google credentials
- structured calendar failures
- thrown Gmail lookup failures
- direct conversation without tool execution
- memory context propagation
- tool-result propagation to the synthesis provider

`test/calendar-lookup.test.ts` covers independent Gmail topic queries, date constraints on every query, unrelated-candidate rejection, partial retrieval, and indirect LinkedIn initiator evidence. `test/google-gmail.test.ts` covers Gmail page-token pagination.

`test/ai-planner-routing.test.ts` covers source-aware Gmail versus Calendar selection, direct greetings, full Gmail content retrieval, multiple-tool execution, empty Gmail results, Gmail API failures, relevance-filtered model inputs, and citation validation fallback. `test/tool-plan-validation.test.ts` verifies that null optional arguments are rejected before execution and that traces expose structured schema diagnostics and the rejected plan. The tests verify that provider synthesis receives successful, empty, and failed tool outcomes without credentials. Pending approvals are tested without provider synthesis or tool execution.

`test/ai-provider.test.ts` also verifies optional planning fields, malformed JSON, and structured schema issue paths. Routing tests verify malformed planner recovery, intent-mismatched tool replacement, and timezone-local named weekday resolution.

`test/whatsapp-booking-conversation.test.ts` exercises multi-message field merging and corrections, offered-time selection, short topic/time replies, unrelated messages, sender isolation, service reconstruction, expiration, webhook message deduplication, calendar failures/empty availability, confirmed event creation, and Africa/Nairobi relative date resolution.

`test/whatsapp-compose-reply.test.ts` checks situation-brief construction, latest-message priority for payment follow-ups, organization voice, privacy-safe client pricing, source narration and time-zone guards, bounded rewrites, provider failure behavior, and the disclosure footer.

## Current operational limitations

- Native provider function/tool calling is not used; required planning uses a JSON response contract.
- Ambiguous entity identity uses bounded candidate ranking and memory evidence, not a persistent identity graph, confirmed-identity database, or connected contact resolver.
- The registered Calendar integration checks only the authenticated user's primary calendar. Another person's or a group's availability cannot be confirmed unless a separately authorized calendar integration is added.
- Booking turns and structured booking context are persisted per owner and WhatsApp sender. WhatsApp customer conversations also use sender-scoped history, kept separate from owner memory and booking state.
- Multi-tool execution supports priority, declared dependencies, concurrent independent calls, and aggregation; dynamic replanning based on intermediate results is not modeled.
- WhatsApp webhook delivery receipts are not yet persisted and mapped back to the flow ID.
- Provider timeout and malformed-response failure behavior should continue to be covered with explicit provider-specific integration tests.
- No HTTP authentication middleware is implemented; deployment-level network controls or an authentication boundary remain required.
