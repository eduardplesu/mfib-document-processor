# Operare și depanare

## Monitorizare

Folosește Application Insights și identificatorii `jobId` / `documentId`.
Nu căuta textul documentului sau URL-uri SAS în loguri.

```mermaid
flowchart LR
    Q[Queue backlog] --> F{Function activ?}
    F -->|Nu| H[Host / runtime / pachet]
    F -->|Da| T{Job status?}
    T -->|queued| S[Queue send / lease]
    T -->|processing| A[Operation-Location / AI API]
    T -->|review| R[Preview + review artifact]
    T -->|failed| E[Warning + Application Insights]
```

## Probleme frecvente

### Cleanup disabled sau token încă activ

SAS-ul de upload este valid 15 minute. Curățarea apare ca indisponibilă încă 2
minute după expirare. UI arată timpul rămas. După expirare:

1. `Curăță sesiunea`;
2. așteaptă ștergerea blob-urilor și Table Storage;
3. reîncearcă dacă răspunsul semnalează o schimbare ETag.

Un job `cleaning` poate fi reluat idempotent.

### Jobul rămâne în `review`

- verifică dacă este review inițial sau preview candidat;
- pe preview candidat, folosește **Acceptă candidatul și exportă**;
- detecțiile cu coordonate se aprobă, cele fără coordonate se resping;
- nu porni manual același candidate Language pass din nou.

### Job blocat în `processing`

Verifică:

1. Function host;
2. trigger sync;
3. rolurile Queue/Table/Storage;
4. `Operation-Location` stocat;
5. stare AI în Azure, nu doar Table Storage.

Nu retrimite automat o cerere OCR cu rezultat incert; risc de dublă facturare.

### Preview lipsă sau eroare

- CI trebuie să publice artefactul Linux x64;
- portalul trebuie să conțină `pdfjs-dist`, Sharp Linux și Canvas Linux;
- workerul trebuie să conțină binarele Windows x64;
- după upload, preview-ul nou este salvat în `results`.

## Arhive

Arhivele se procesează separat prin `archive-jobs`. Stream-ul se oprește la eroare
și candidatul ZIP este șters înainte de publicare.

## Performanță

Limitele PII sunt 10 pagini/document și 300 DPI. Benchmark-urile sintetice nu
demonstrează capacitate de producție pentru documente mari. Înainte de creșterea
limitei, măsoară memorie, durată, cost Language/Content Understanding și
concurența workerului.
