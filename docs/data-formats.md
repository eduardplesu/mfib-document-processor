# Data formats

Each successful document has one private Blob output under `{jobId}/{documentId}/`:

- `document.content.md` — complete, cleaned Markdown content from Content Understanding or Document Intelligence.

An archive contains a collision-safe directory per document. OCR text and filenames are untrusted input, so archive paths are created from sanitized basenames rather than source paths.

Negative and localized number text is not normalized or rounded. Page-spanning tables remain separate unless the source service itself reports them as one table. Searchable PDF is not generated.
