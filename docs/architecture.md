# Architecture

The anonymization flow is active in the MFIB deployment and remains opt-in for new
portable installations. Its PII, preview, sign-off, and cleanup design is described
in [anonymization-architecture.md](./anonymization-architecture.md).

The App Service hosts the Next.js portal and API. App Service Authentication provides the Entra principal using a managed-identity federated credential; API handlers require `Processor.User` or `Processor.Admin` and verify the owner ID for the requested resource.

Uploads use per-blob, 15-minute user-delegation SAS permissions scoped to a private staging container. On finalization, the API acquires the same job lease for direct and queued processing, validates file size/signature, conditionally copies into the private originals container, and queues only that immutable copy. A lifecycle rule removes abandoned staging blobs after two days. Direct portal OCR and queued Functions OCR share one Markdown refinement module and one OCR quality evaluator. The worker claims a queued job with a Table Storage ETag before submitting one job-prefix batch to Document Intelligence. The timer function polls `Operation-Location`, retrieves each successful result, calculates source SHA-256, writes exports, and persists per-document status/warnings.

Archive requests are persisted and queued separately. The archive worker streams source blobs into a ZIP and uploads the archive without assembling the complete archive in memory. An authorized API streams the ready archive to its owner.

The optional private profile provisions VNet integration and private endpoints/DNS for Storage and Document Intelligence. Browser upload requires the browser itself to have private network connectivity.
