# Operations

For the deployed PII worker, validation/sign-off flow, preview behavior, cleanup
fencing, and remaining privacy limitations, see
[anonymization-architecture.md](./anonymization-architecture.md).

Monitor App Service and Functions through Application Insights. Use job/document IDs as correlation identifiers; do not log document text, access tokens, or SAS URLs.

The queue worker claims jobs before submitting OCR to avoid duplicate paid requests. A missing operation location or uncertain POST outcome is marked for manual review rather than automatically resubmitted. A rejected request is visible as a failed job/document; automatic per-document retry is not yet implemented.

The timer polls pending operations and removes expired completed archives. The
Blob lifecycle policy deletes abandoned staging uploads after two days and input,
OCR result, and generated output blobs after `documentRetentionDays`; confirm these
retention periods are appropriate before deployment. Archive expiry is controlled
independently by `archiveRetentionHours`.

Session cleanup now fences the job before deleting data. Upload authorization is
15 minutes with a two-minute safety buffer; the UI reports the remaining time and
retries are idempotent. A valid SAS is not silently revoked because a still-valid
client token could recreate an orphan blob.

For private mode, confirm DNS resolution from both App Service and Functions and ensure users have private network access to Blob Storage. For queue backlogs, inspect Function host health, queue role assignments, Table state, and Functions logs. Do not reprocess an uncertain OCR submission until its operation status has been checked in Azure.
