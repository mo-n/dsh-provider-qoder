# Expose Qoder video generation through DSH tools

We expose Qoder video generation as two native DSH tools (`VideoGen` and `VideoGenRetrieve`), allowing subscribers to submit asynchronous video tasks—optionally guided by an input image—and retrieve completed video artifacts within the provider's existing authorization and service-region configuration. This extends [ADR-0011](0011-expose-image-capabilities-through-dsh-tools.md) without embedding the Qoder Agent SDK or duplicating agent loop responsibilities.

## Considered Options

- **Separate video plugin**: Rejected to avoid duplicating authentication, region routing, and center image publication across multiple provider integrations.
- **Synchronous-only single tool**: Rejected because asynchronous video generation outlives typical single-call budgets; pairing submission with retrieval lets callers recover completed artifacts after timeouts or cancellations without resubmitting.
- **Direct workspace writes**: Rejected for the same reason as image generation; DSH durable attachments provide portable binary storage across arbitrary execution environments.
- **Return upstream signed URLs directly**: Rejected because upstream URLs expire and would leak signed credentials into conversation history.

## Delivery Semantics and Safety Guardrails

- **Ownership boundary**: Qoder transport owns upstream authentication, signing, task submission, status polling, center publication of input images (degrading to inline data on failure per [ADR-0004](0004-publish-qoder-multimodal-input-through-the-center-service.md)), and validated streaming downloads. DSH owns host input reads, durable attachment persistence, and tool registration.
- **No speculative resubmission**: Submitted tasks cannot be cancelled and may consume subscriber Credits. Uncertain submission failures are never automatically replayed; credential recovery is restricted to an explicit HTTP 401 before retrying. Once a task ID is returned, subsequent wait or delivery failures surface it for recovery via `VideoGenRetrieve`.
- **Secure streaming downloads**: Downloads enforce resource limits, validate destinations and redirects against public addresses with TLS verification preserved, omit subscriber credentials, verify video content, stream into DSH attachments without requiring full-file buffering when the host supports streaming, and keep signed URLs out of logs and errors.
