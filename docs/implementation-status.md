# Implementation and deployment status

## Delivered in this repository

- [x] Next.js/TypeScript portal foundation and Romanian dashboard.
- [x] App Service Authentication configuration, role checks, owner checks, and local-only development identity.
- [x] Private Blob/Queue/Table resources, Managed Identity roles, short-lived blob upload SAS, and file signature checks.
- [x] Persistent job/document metadata and a queue/timer Azure Functions worker.
- [x] Content Understanding `2026-06-01-preview` and Document Intelligence fallback for OCR.
- [x] Shared Markdown refinement and OCR quality modules used by both direct and queued processing.
- [x] Markdown content, structural warnings, ETag-checked downloads, and streamed ZIP archives.
- [x] Asynchronous streamed ZIP creation and configured archive expiry.
- [x] Bicep resources for standard and private-endpoint profiles, Entra bootstrap, deployment scripts, CI, and manual deployment workflow.
- [x] Language-first anonymization with automatic language detection, `All` PII categories, mapped auto-approval, black candidate previews, and one-click candidate sign-off.
- [x] Session cleanup fencing with ETag/lease checks, legacy upload recovery, and SAS-expiry countdown.
- [x] Explicit Entra app-role enforcement and removal of the unused group-setting control.
- [x] 101 focused unit/integration/security tests and GitHub Actions validation.
- [x] Deployed to the existing MFIB `mfib-ops` resources and verified live.

## Remaining production hardening

- [ ] Validate private DNS, VPN access, and Document Intelligence access to private Storage when hardened mode is enabled.
- [ ] Expand browser end-to-end coverage for candidate review, cleanup countdown, and mobile upload.
- [ ] Verify CSP, rate limits, malware-scanning decision, storage lifecycle, and security/dependency scans.
- [ ] Establish regional PII cost estimates from measured production-like volumes.

The current MFIB deployment uses B1 App Service and Y1 Windows Functions, with
PII enabled at 10 pages/document and 300 DPI. New portable deployments default PII
off. The tagged validation report is expected to show zero residual detections for
a successfully published candidate.
