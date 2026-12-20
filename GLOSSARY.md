# DSH Qoder Subscription

This context defines the ubiquitous language and core conceptual boundaries for accessing Qoder subscription services through DeepSeek Harness (DSH).

## Language

### Identity & Credentials

**Qoder provider identity**:
The identity by which DSH selects this third-party integration with a Qoder subscription; it does not imply that Qoder publishes or endorses the plugin.
_Avoid_: official Qoder plugin identity

**Legacy Qoder provider alias**:
A previously published Qoder provider identity accepted for compatibility with existing model selections and callers, without being offered for new selections.
_Avoid_: second Qoder provider, official provider

**Qoder subscription**:
A user's existing Qoder entitlement that permits access to Qoder-hosted language models.
_Avoid_: Qoder API key, generic model subscription

**Qoder machine ID**:
The UUID that identifies a client device in Qoder authorization and request attribution.
_Avoid_: hardware GUID, machine token, device fingerprint

**Managed Qoder PAT**:
The single Qoder personal access token (PAT) stored and managed for a DSH instance through its credential store.
_Avoid_: environment PAT, plugin API key

**Qoder job token**:
A short-lived credential obtained by exchanging a Qoder PAT and used to authorize model transport requests.
_Avoid_: Qoder PAT, refresh token

**Qoder browser authorization**:
Authorization obtained by completing account verification on the Qoder website.
_Avoid_: password login, Managed Qoder PAT

**Qoder device token**:
A short-lived credential obtained through Qoder browser authorization for subscriber and model requests.
_Avoid_: Qoder job token, Qoder PAT

**Qoder refresh token**:
A credential used to renew a Qoder device token.
_Avoid_: Qoder job token, Qoder device token

**Qoder subscriber profile**:
The verified identity details (user ID, display name, and email) associated with an authenticated Qoder subscription.
_Avoid_: account credential, user token

**Qoder subscriber plan**:
The subscription tier, term validity, and organization entitlements associated with an authenticated account.
_Avoid_: subscription level, billing plan

**Qoder subscriber status**:
The operational account standing, security fingerprint linkage, and client feature switches evaluated by the Qoder service.
_Avoid_: account state, auth flags

### Subscription Credits

**Qoder subscription quota**:
The Credits allowance included in a Qoder subscriber plan.

**Qoder add-on quota**:
A Credits balance tracked separately from the allowance included in a Qoder subscriber plan.

**Qoder organization resource package**:
A Credits allowance provided through the subscriber's Qoder organization.

**Qoder dedicated resource package**:
A Credits allowance tied to a specific entitlement. It can have its own model eligibility, expiry, and availability.

### Service & Regions

**Qoder service region**:
The target service environment (`global` or `china`) of the Qoder platform configured in settings. Model catalogs across regions are independent and must not be merged.
_Avoid_: endpoint mode, cluster, server flavor

**Global Qoder service**:
The Qoder service associated with `qoder.com` accounts and international endpoints.
_Avoid_: international endpoint, global cluster

**China Qoder service**:
The Qoder service associated with `qoder.com.cn` accounts and mainland China endpoints.
_Avoid_: domestic service, CN endpoint

**Qoder inference endpoint**:
A routing destination within a Qoder service region that accepts model inference, model catalog, model queue, and agent-run finalization requests. Both Global and China Qoder services can advertise one or more region-scoped inference routes.

**Qoder Open API endpoint**:
A routing destination within a Qoder service region that serves subscriber authentication exchanges, profile, plan, status, and quota reads.
_Avoid_: account host, billing API

**Qoder center service**:
The region-scoped Qoder service that owns durable image storage and web search capabilities, distinct from model transport and Open API hosts.
_Avoid_: OSS bucket, image CDN, upload gateway

**Qoder endpoint topology**:
The verified set of public upstream routing candidates across five service roles (`center`, `inference`, `fastInference`, `securityInference`, and `openapi`) discovered and health-checked for a Qoder service region.
_Avoid_: server list, static config, DNS cache

### Models & Reasoning

**Qoder model catalog**:
The collection of Qoder model records kept for a Qoder service region. A record can be locally enabled even while its Qoder model key is missing from the latest successful discovery.
_Avoid_: upstream availability list, enabled model list

**Qoder model key**:
The provider-facing identifier of a selected Qoder model sent in upstream requests.
_Avoid_: display name, DSH provider route

**Qoder context tier**:
A provider-advertised input-context capacity option for a Qoder model. The provider's default tier and largest available tier may differ.
_Avoid_: output token limit, maximum context as default

**Qoder reasoning content**:
Model-produced reasoning carried separately from user-visible response text, whether emitted through a dedicated field or embedded thinking tags.
_Avoid_: visible answer, tool output, chain-of-thought configuration

**Qoder reasoning effort**:
An optional reasoning level explicitly advertised by the model and configured for a conversation.
_Avoid_: synthetic off switch, token budget, global reasoning level

**Qoder reasoning preservation**:
The mechanism that retains prior assistant reasoning content and carries it forward across multi-turn exchanges.
_Avoid_: thinking cache, scratchpad replay

### Capabilities & Search

**Qoder multimodal input**:
Text and durable raster-image content accepted together by a vision model; it does not include arbitrary binary files such as PDFs, audio, or video.
_Avoid_: Qoder image upload, arbitrary file upload

**Qoder image publication**:
The exchange that uploads a request image to the Qoder center service to obtain a durable URL in place of inline bytes.
_Avoid_: Qoder image upload, attachment sync, CDN push

**Qoder tool exchange**:
The provider-level representation of tool definitions, model tool calls, and execution results transported across model turns. DSH remains responsible for executing tools.
_Avoid_: Qoder tool execution, Qoder agent loop

**Qoder web search**:
The web discovery capability provided by the Qoder center service and authorized via subscriber credentials.
_Avoid_: external search, Google search, crawler

**Qoder image search**:
The subscription capability that discovers existing web images and their source metadata.
_Avoid_: Qoder web search, image generation

**Qoder image generation**:
The subscription capability that creates a new raster image from a text prompt and returns a generated image for delivery.
_Avoid_: Qoder image publication, image reading

**Qoder video generation**:
The asynchronous subscription capability that submits a video task from a text prompt—optionally guided by a first-frame or reference image—and delivers the completed video artifact.
_Avoid_: synchronous video call, Qoder image generation, arbitrary video upload

**Qoder video task**:
An upstream asynchronous video generation job identified by its task ID, progressing through queued, in-progress, completed, or failed states; once submitted it cannot be cancelled and may consume subscriber Credits.
_Avoid_: model queue lease, background shell task

**Qoder video retrieval**:
The read-and-delivery operation that queries a Qoder video task by task ID and, once completed, downloads and persists the generated video bytes as a durable DSH attachment.
_Avoid_: video resubmission, signed URL passthrough

**Qoder search route**:
The center-hosted API path providing structured web search results.
_Avoid_: unifiedSearch, search proxy

**Initiator-aware search routing**:
The routing mechanism that dispatches queries to Qoder when the initiating agent uses a Qoder model, delegating to an ambient search provider otherwise.
_Avoid_: static search provider, fixed search binding

### Transport & Session Lifecycle

**Qoder model queue**:
The temporary waiting state reported by the Qoder service when a selected model cannot immediately accept a model request. It is distinct from exhausted subscriber Credits or subscription entitlement limits.
_Avoid_: quota exhaustion, authentication expiry

**Qoder model queue lease**:
The temporary service-side permission associated with a model and Qoder agent run after model queue admission, retained until the run releases it or the service expires it.
_Avoid_: Qoder job token, subscriber Credits, local concurrency slot

**Qoder transport**:
The provider-side capability owning all communication with Qoder, including authentication, model discovery, subscriber account reads, model requests, image publication, web search, image search, image generation, and video generation. It does not own agent tools or workspace operations.
_Avoid_: generic HTTP client, Qoder agent, Qoder Agent SDK

**Qoder settings RPC**:
The loopback communication mechanism used by settings cards to read model catalogs and subscriber account state from the host.
_Avoid_: remote API client, quota webhook, HTTP proxy

**Qoder agent run**:
A single execution cycle of an agent for one subscriber turn, representing the base unit across which the Qoder service aggregates resource consumption.
_Avoid_: request, step, conversation record, session

**Qoder agent-run finalization**:
The terminal lifecycle report for a Qoder agent run, carrying its completion, cancellation, or failure state. It is separate from releasing a Qoder model queue lease.
_Avoid_: model-step completion, queue lease release

**Qoder turn identity**:
The composite identifier that correlates a single model request with its conversation and agent run.
_Avoid_: consumption id, record key, session token

**Qoder auxiliary model call**:
A model request the host initiates for internal bookkeeping (such as session title generation or compaction summaries) with an independent lifecycle that does not displace subscriber turn records.
_Avoid_: background request, internal call, hidden prompt

**Qoder request aggregation window**:
A bounded grouping of model calls used when their originating conversation is unavailable or their review lifecycle is tracked separately. It is distinct from an agent's execution of a subscriber turn.
_Avoid_: recovered turn, shared conversation
