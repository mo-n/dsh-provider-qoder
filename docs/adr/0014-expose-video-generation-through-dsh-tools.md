# Expose Qoder video generation through DSH tools

We expose Qoder video generation as two native DSH tools (`VideoGen` and `VideoGenRetrieve`), allowing subscribers to submit asynchronous video tasks from text prompts—optionally guided by a first-frame or reference image—and retrieve completed video artifacts within the provider's existing authorization and service-region configuration. This extends [ADR-0011](0011-expose-image-capabilities-through-dsh-tools.md) without embedding the Qoder Agent SDK or duplicating agent loop responsibilities.

## Considered Options

- **Separate video plugin**: Rejected to avoid duplicating authentication, region routing, and center image publication across multiple provider integrations.
- **Synchronous-only single tool**: Rejected because video generation typically takes tens of seconds to several minutes; pairing `VideoGen` with `VideoGenRetrieve` lets callers recover task status and delivery after timeouts, cancellations, or `wait: false` submissions without resubmitting.
- **Direct workspace writes**: Rejected for the same reason as image generation; DSH durable attachments provide portable binary storage across arbitrary execution environments.
- **Return upstream signed URLs directly**: Rejected because upstream URLs expire after roughly one hour and leak signed credentials into conversation history.
- **Disable by default**: Rejected by product decision; `videoGenEnabled` defaults to `true` alongside `imageSearchEnabled` and `imageGenEnabled`, and remains toggleable in settings.

## Delivery Semantics and Safety Guardrails

- **Ownership boundary**: Qoder transport owns upstream authentication, COSY signing, task submission, status polling, center image publication for input references, and validated streaming downloads. DSH owns execution-world input image reads (`FileSystem.readBytes`), durable attachment persistence (`saveFileStream` with `saveFile` fallback), and tool registration.
- **Input image modes**: Supports `text_to_video` (no image), `first_frame_to_video` (one `first_frame` image), and `reference_to_video` (one `reference` image). Local input images are read through DSH's `FileSystem` seam under a 10 MiB limit, verified via raster magic bytes, and published via the Qoder center service (degrading to inline data URLs on publication failure).
- **No speculative resubmission**: Once submitted, a Qoder video task cannot be cancelled and may consume subscriber Credits. Uncertain submission failures (timeouts, network drops, HTTP 5xx) are never automatically replayed. Credential recovery is restricted to an explicit HTTP 401 before retrying the request. Whenever a `taskId` has been returned, wait timeouts, cancellations, and delivery failures always surface that `taskId` and direct callers to `VideoGenRetrieve` rather than calling `VideoGen` again.
- **Secure streaming downloads**: Downloads enforce a 256 MiB cap, validate destinations and each redirect hop (up to 5 redirects) against public DNS addresses using pinned sockets, preserve TLS verification, omit subscriber credentials, verify video magic bytes (MP4/QuickTime, WebM/Matroska, AVI, Ogg), and stream chunks directly into DSH attachments via `saveFileStream` without buffering the full video in memory (when a host exposes only `saveFile`, delivery falls back to bounded in-memory buffering up to the 256 MiB limit before saving). Signed `videoUrl` values are never logged or exposed in error messages.
