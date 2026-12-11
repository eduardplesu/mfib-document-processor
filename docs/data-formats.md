# Formate de date

## Digitalizare

Pentru fiecare document valid:

```text
{jobId}/{documentId}/document.content.md
```

`document.content.md` conține textul extras și structurat. Textul negativ,
localizat și valorile numerice nu sunt rotunjite automat. Tabelele rămân separate
dacă serviciul OCR le raportează ca tabele separate.

## Anonimizare

Artefactele interne:

```text
results/{jobId}/{documentId}/pii/review.json
results/{jobId}/{documentId}/pii/layout.json
results/{jobId}/{documentId}/pii/preview-{page}.png
results/{jobId}/{documentId}/pii/exports/{attempt}/candidate.pdf
```

Output-uri publicabile:

```text
outputs/{jobId}/{documentId}/document.redacted.pdf
outputs/{jobId}/{documentId}/document.redacted.md
outputs/{jobId}/{documentId}/document.redaction-report.json
outputs/{jobId}/{documentId}/document.validation-report.json
```

## Rapoarte

Raportul de validare pentru un export reușit conține:

- `documentId`;
- `pageCount`;
- `technicalValidationPassed: true`;
- `humanReviewCompleted: true`;
- `residualDetections: 0`;
- notă privind limitele validării automate.

Raportul nu conține valorile PII originale.

## Arhivă ZIP

Arhiva folosește un director sigur pentru fiecare document. Numele de fișier și
textul OCR sunt tratate ca input neîncredere; căile sunt generate din identificatori
și basename-uri sanitizate.
