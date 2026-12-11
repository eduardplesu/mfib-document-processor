# Anonymization architecture

## Status and scope

The anonymization module is enabled in the existing MFIB deployment and remains
opt-in for other installations. New portable deployments default
`ENABLE_PII_REDACTION` to false for safety; the MFIB environment explicitly sets
it to true on both the web application and Functions worker. Enable it only
after runtime, native dependencies, permissions, and privacy checks pass.

The default worker limit is 10 pages per document (`PII_MAX_PAGES`); the default
rendering resolution is 300 DPI (`REDACTION_RENDER_DPI`). These are application
limits, not evidence that larger workloads are supported. Originals are held in
memory while pages are rendered individually.

## Data flow and security boundaries

```mermaid
flowchart LR
  User[Authenticated user] -->|Configuration and review| Web[Next.js APIs]
  Web -->|Short-lived upload SAS| Staging[(Private staging blobs)]
  Web -->|Validated copy| Original[(Private original blobs)]
  Web -->|Owner and tenant scoped job| Queue[Storage Queue]
  Queue --> Worker[Azure Functions worker]
  Worker -->|Original document| CU[Content Understanding prebuilt-layout]
  CU -->|Text, spans and page coordinates| Review[(Private review artifacts)]
  Worker -->|Auto-detected language and text chunks| Language[Azure Language PII: All categories]
  Language --> Worker
  Worker -->|Explicit user identifiers only| Review
  Web -->|Authorized page preview and decisions| Review
  Worker -->|Rasterize and replace pixels| Candidate[(Private candidates)]
  Candidate -->|Second OCR and PII check| CU
  Worker -->|Validated, versioned artifacts| Outputs[(Private outputs)]
  Web -->|ETag-checked PDF, Markdown, reports or ZIP| User
```

Content Understanding provides OCR and spatial extraction; Azure Language is a
separate text PII API, not the redaction engine. Both can use the existing
multi-service Azure AI Services resource if it supports the required APIs and the
deployment identity has the correct data-plane role. The implementation uses
`prebuilt-layout` API `2026-06-01-preview` with UTF-16 offsets and geography
processing, and Language API `2026-05-01` with `Utf16CodeUnit`. Availability,
regional processing, and managed-identity permissions must be verified for each
customer deployment. A successful CLI-identity Language request is not proof that
the application managed identity is authorized.

The default flow detects the language of each chunk and requests all Azure
Language PII categories. Service categories and types are stored without mapping
them to a narrower internal allow-list. Local rules are used only for explicit
custom identifiers. Reliable, mapped detections are approved automatically;
low-confidence detections, OCR warnings, and failed coordinate mappings require
review. Text spans are mapped to OCR word polygons and page dimensions; geometry
inconsistent with the original fails closed. Review edits use blob leases and
ETags. The review endpoint does not return the source text.

Approved polygons are converted to raster pixel coordinates with a safety margin.
The output is a new image-only PDF: original text layers, annotations, attachments,
and original PDF objects are not copied. The worker checks page structure and
opacity, then performs a second OCR and PII pass. Safely mapped residual regions
are added to the redaction and retried automatically, up to a bounded number of
attempts. If the region cannot be mapped confidently, cannot be covered beyond
existing masks, or repeats after the retry limit, the candidate PDF and only the
new exceptions are shown for review instead of publishing the output. A technical
pass is not proof that all personal data was detected. Modifying the document
invalidates original digital signatures.

When the candidate preview is explicitly accepted, mapped pending exceptions are
approved, unmapped exceptions are rejected, and the candidate is finalized. The
worker rebuilds the accepted masks and performs structural validation without a
redundant Language `All` pass after the human sign-off.

For Markdown, approved spans and words intersecting approved visual regions are
replaced before export. An unmappable region blocks Markdown output. Optional
pseudonyms are consistent within the owner/tenant/job scope; the private mapping
is not exported. The implementation currently does **not** use Foundry to refine
the sanitized Markdown or to detect contextual information.

The web and worker check owner and tenant scope. Published PII outputs are served
only after technical validation and with their stored blob ETags; ZIP archives use
only permitted sanitized formats and identifiers rather than original filenames.
Review artifacts and pseudonym mappings remain in private storage and are not
included in reports or archives.

## Retention and operations

Session cleanup removes the user's originals, review artifacts, mappings, outputs,
archives, and metadata when no related operation is active. For anonymization
uploads it also waits until the upload SAS has expired, plus a two-minute buffer.
The UI exposes the remaining validity interval instead of presenting the live
upload token as an unexplained cleanup error.
Cancellation cannot guarantee that an OCR request already accepted by Azure has
stopped. Blob soft delete, versioning, backups, and service-side retention may
retain data after logical deletion; verify the policies in the target environment.

Do not log extracted text, filenames, tokens, SAS URLs, or raw service responses.
Use identifiers and error codes for diagnosis. An uncertain OCR or Language
submission must be investigated before retrying to avoid duplicate billable calls.
If a document is returned to review, inspect OCR quality, unmapped regions, and
the output before approving it again. A changed artifact ETag blocks download.

## Libraries and deployment considerations

The raster pipeline uses PDF.js (`pdfjs-dist`, Apache-2.0), `@napi-rs/canvas`
(MIT), `sharp` (Apache-2.0), and PDFKit (MIT). Native/transitive dependency
licenses and notices must also be checked in the distribution; this list is not
a legal opinion. No AGPL PDF engine is introduced.

The Linux web deployment and Windows Functions deployment require native binaries
for their respective platforms. CI verifies and packages the Linux PDF preview
dependencies (`sharp`, PDF.js and `@napi-rs/canvas`) and the Windows Functions
dependencies separately. The worker creates private page-preview PNGs once after
upload, so the review route does not rasterize the original PDF on every request;
the on-demand renderer remains as fallback for older artifacts. The Functions
worker loads PII processing code on demand, so a disabled module does not load
native image libraries at startup.

The direct web OCR path and queued Functions OCR path now share the same
Markdown refinement and OCR quality modules. This keeps table/header repair,
confidence validation, deterministic fallbacks, and LLM output checks aligned
regardless of which OCR execution path processes the document.

## Costs and limitations

An ordinary document incurs OCR for its original and for its redacted candidate,
plus language detection and PII requests for overlapping text chunks and for
validation. Markdown
adds another text validation pass. Retry and review cycles can increase usage;
storage and Functions execution also contribute. Calculate actual costs using the
target region, meter and observed volumes from the official
[Content Understanding](https://azure.microsoft.com/pricing/details/content-understanding/),
[Language](https://azure.microsoft.com/pricing/details/language/),
[Functions](https://azure.microsoft.com/pricing/details/functions/), and
[Storage](https://azure.microsoft.com/pricing/details/storage/blobs/) pricing
pages. No regional cost estimate has been validated for this implementation.

The existing digitization and anonymization flows do not yet share the same OCR
artifact, although they now share Markdown refinement and quality logic.
User-defined regular expressions, contextual Foundry detection, automatic
signature/photo detection, and dedicated cost telemetry are not implemented.
Mark visual regions manually. Large-volume
production support, live cross-tenant authorization, and complete malware or
prompt-injection testing remain unverified. Customers remain responsible for
choosing a disclosure policy and reviewing results.

## Local synthetic performance sample

The standalone raster engine and its structural validation were measured on
Windows with Node.js 22.23.5, using synthetic 2-by-2-inch PDF pages and one
redaction per page. These measurements exclude network, OCR, Language, queue,
storage, and human review. RSS is a sampled process peak, not a Functions
memory estimate.

| Pages | DPI | Rendering + structural validation | Output | Sampled peak RSS |
|---:|---:|---:|---:|---:|
| 1 | 300 | 4.72 s | 8,194 bytes | 114.0 MiB |
| 10 | 300 | 4.84 s | 75,491 bytes | 153.8 MiB |
| 100 | 72 | 8.53 s | 169,825 bytes | 141.5 MiB |
| 500 | 72 | 12.32 s | 850,843 bytes | 167.7 MiB |

The 100- and 500-page cases explicitly raised the engine limit for this small,
low-resolution synthetic benchmark; they do not validate the default 10-page
worker limit or production-sized documents. The 2,000-page case was not tested.

See the [Romanian user guide](./ghid-anonimizare.md) and
[deployment documentation](./deployment.md).
