# Arhitectura aplicației

## Scop

MFIB Document Processor este o aplicație Next.js + Azure Functions pentru două
fluxuri distincte: digitalizare și anonimizare. Ambele folosesc aceeași bază de
autentificare, stocare, ownership și artefacte, dar au lifecycle-uri separate.

## Componente

| Componentă | Responsabilitate |
|---|---|
| App Service / Next.js | Autentificare, UI, API-uri, upload SAS, review, download, ZIP |
| Azure Functions | Procesare OCR asincronă, PII, validare, arhive |
| Azure Content Understanding | OCR și coordonate document/pagină/cuvânt |
| Azure Language | Detectare limbă și PII `All categories` |
| Azure Storage | Blob private, Queue, Tables |
| Microsoft Graph | Numele utilizatorului autentificat |
| Application Insights | Telemetrie operațională fără conținutul documentelor |

```mermaid
flowchart TB
    subgraph Client
        B[Browser]
    end

    subgraph Portal[App Service Linux]
        N[Next.js UI + API]
    end

    subgraph Azure_Data[Stocare Azure]
        ST[(Staging)]
        IN[(Incoming)]
        RE[(Results)]
        OU[(Outputs)]
        TB[(Jobs / Documents / Archives)]
        QU[Queues]
    end

    subgraph Procesare
        FN[Functions Windows x64]
        CU[Content Understanding]
        LNG[Azure Language PII]
        LLM[Foundry OpenAI opțional]
    end

    B -->|Easy Auth| N
    N -->|SAS 15 min| ST
    N -->|metadate + ownership| TB
    N --> QU
    QU --> FN
    FN --> IN
    FN --> CU
    FN --> LNG
    FN --> LLM
    FN --> RE
    FN --> OU
    N -->|preview / download| B
```

## Fluxul digitalizării

1. Portalul creează un job și un SAS separat pentru fiecare fișier.
2. Utilizatorul încarcă direct în `staging`.
3. Finalizarea validează dimensiunea și semnătura fișierului, apoi copiază
   condiționat în `incoming`.
4. Jobul primește un lease/ETag înainte de procesare.
5. Pentru fișierele directe, portalul poate procesa OCR imediat; pentru loturi
   mari se folosește workerul asincron.
6. Markdown-ul este rafinat prin modulul comun
   `src/lib/markdown-refinement.ts`.
7. Calitatea OCR este evaluată prin modulul comun
   `src/lib/ocr-quality.ts`.
8. Workerul salvează `content.md`, metadatele și warning-urile.

```mermaid
stateDiagram-v2
    [*] --> uploading
    uploading --> finalizing
    finalizing --> processing
    finalizing --> failed
    processing --> completed
    processing --> review
    processing --> failed
    completed --> [*]
    review --> [*]
```

## Fluxul anonimizării

Fluxul complet, inclusiv sign-off-ul candidatului, este descris în
[anonimizarea documentelor](./anonymization-architecture.md).

## Izolare și ownership

Fiecare job/document este legat de:

- `OwnerId` = object ID-ul utilizatorului;
- `TenantId` = tenantul Entra;
- `JobId` și `DocumentId` generate server-side.

API-urile verifică ownership-ul înainte de citire, mutare, review, download sau
ștergere. Căile Blob se construiesc server-side și nu sunt folosite ca substitut
pentru autorizare.

## Curățarea sesiunii

```mermaid
sequenceDiagram
    participant U as UI
    participant A as API
    participant T as Tables
    participant B as Blob
    participant F as Worker

    U->>A: DELETE /api/jobs
    A->>T: Încarcă joburi și documente
    A->>A: Respinge lease activ / SAS valid
    A->>T: Schimbă jobul în cleaning cu ETag
    F--x A: Operațiile noi sunt oprite de fencing
    A->>B: Șterge staging/incoming/results/outputs
    A->>T: Șterge documente, joburi și arhive
    A-->>U: Rezumat cleanup
```

## Topologie portabilă

- App Service implicit `B1`; `S1` este configurabil.
- Functions Windows Consumption `Y1` pentru profilul standard.
- Profilul cu rețea privată poate folosi Functions Linux Elastic Premium.
- Binar-ele native se împachetează separat: portal Linux pe Ubuntu și Functions
  Windows x64 pe target Windows.
