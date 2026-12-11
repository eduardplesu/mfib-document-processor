# MFIB Document Processor

Portal Azure pentru digitalizarea, structurarea și anonimizarea documentelor.
Aplicația oferă două module distincte:

1. **Digitalizare documente** — OCR, extragere tabelară și export Markdown/ZIP.
2. **Anonimizare documente** — detectare PII cu Azure Language, revizuire și
   export PDF redactat/Markdown anonimizat.

Ultima revizie live, detaliile de mediu și pașii de operare sunt descrise în
[starea implementării](./docs/implementation-status.md).

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Feduardplesu%2Fmfib-document-processor%2Fmain%2Finfra%2Fazuredeploy.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

## Ce face aplicația

### Digitalizare documente

- Acceptă PDF, JPG/JPEG, PNG și TIFF.
- Procesează loturi și pagini multiple prin Azure Content Understanding /
  Document Intelligence.
- Produce Markdown (`content.md`) și păstrează formatarea tabelelor.
- Repară determinist și verifică textul cu logica comună folosită atât de
  portal, cât și de worker.
- Poate rafina Markdown-ul cu deployment-ul Foundry configurat.
- Permite descărcare individuală sau ZIP.

### Anonimizare documente

- Extrage OCR și coordonate spațiale cu `prebuilt-layout`.
- Detectează automat limba și solicită Azure Language PII cu toate categoriile.
- Păstrează categoria și tipul nativ returnate de Azure; nu le filtrează printr-o
  listă internă limitată.
- Aprobă automat detecțiile mapate sigur; trimite în review numai excepțiile.
- Afișează măști negre pe preview-ul candidat.
- Permite **Acceptă candidatul și exportă**: zonele mapate sunt aprobate, cele
  fără coordonate sunt respinse, iar apoi candidatul este finalizat fără o rundă
  redundantă Language PII.
- Generează PDF rasterizat ireversibil, Markdown opțional și rapoarte JSON.
- Validează rezultatul înainte de publicare.

## Starea instanței MFIB

Instanța curentă folosește:

- Azure App Service Linux, plan `B1`, Node.js 24;
- Azure Functions Windows Consumption `Y1`, Node.js 24 x64;
- Azure AI Services S0 pentru Content Understanding, Language PII și modelul
  Foundry configurat;
- Private Azure Blob/Queue/Table Storage cu Managed Identity;
- anonimizare activată, limită curentă 10 pagini/document, 300 DPI;
- acces cu rol Entra explicit `Processor.User` sau `Processor.Admin`.

Instalările noi sunt portabile: PII este dezactivat implicit și poate fi activat
prin `ENABLE_PII_REDACTION=true`/`enablePiiRedaction=true`.

## Arhitectura în 30 de secunde

```mermaid
flowchart LR
    U[Utilizator] -->|Entra ID| WEB[Next.js App Service]
    WEB -->|User Delegation SAS| SAS[Staging Blob]
    WEB -->|metadate job/document| TAB[(Azure Tables)]
    WEB -->|mesaj| Q[Storage Queue]
    Q --> FN[Azure Functions]
    FN -->|document original| AI[Azure AI Services]
    AI -->|OCR, coordonate, PII| FN
    FN --> RES[(Results)]
    FN --> OUT[(Outputs)]
    WEB -->|preview / download / ZIP| U
    WEB -.-> INS[Application Insights]
    FN -.-> INS
    WEB -->|profil| GRAPH[Microsoft Graph]
```

### Fluxul de digitalizare

```mermaid
sequenceDiagram
    actor U as Utilizator
    participant W as Portal
    participant S as Blob Storage
    participant Q as Queue
    participant F as Functions
    participant A as Azure AI

    U->>W: Selectează documentele
    W->>S: Creează SAS de upload de 15 minute
    U->>S: Încarcă fișierele direct
    W->>S: Validează semnătura și copiază originalul
    W->>Q: Trimite jobul
    F->>A: Content Understanding / Document Intelligence
    A-->>F: Markdown, pagini și tabele
    F->>F: Rafinare comună și control calitate
    F->>S: Salvează content.md și metadate
    W-->>U: Download individual sau ZIP
```

### Fluxul de anonimizare

```mermaid
flowchart TD
    A[Upload document] --> B[OCR + coordonate]
    B --> C[Detectare limbă]
    C --> D[Azure Language PII - toate categoriile]
    D --> E[Mapare pe cuvinte și pagini]
    E --> F{Detecții sigure?}
    F -->|Da| G[Auto-aprobare]
    F -->|Nu| H[Review excepții]
    G --> I[Generare PDF candidat + Markdown]
    H --> H1[Previzualizare / ajustare / aprobare]
    H1 --> I
    I --> J[OCR al candidatului + validare structurală]
    J --> K{Reziduuri reale în afara măștilor?}
    K -->|Da și mapabile| L[Extindere automată, max. 2 încercări]
    L --> I
    K -->|Necesită decizie| M[Preview candidat + acceptare explicită]
    M --> N[Reconstruire candidat aprobat]
    K -->|Nu| O[Publicare output-uri cu ETag]
    N --> O
```

## Model de securitate

- Microsoft Entra ID + App Service Easy Auth.
- `Processor.User` sau `Processor.Admin` este obligatoriu; nu există rol implicit.
- Izolare prin `OwnerId` + `TenantId` la toate API-urile.
- Storage privat, Blob public dezactivat, chei Storage partajate dezactivate.
- Uploadurile folosesc SAS per blob, HTTPS, valid 15 minute.
- Curățarea așteaptă SAS-ul plus 2 minute, apoi schimbă jobul atomic în
  `cleaning` cu ETag/lease înainte de ștergere.
- Descărcările PII verifică ETag-ul.
- Nu se loghează textul documentului, tokenuri sau URL-uri SAS.

Detalii: [docs/security.md](./docs/security.md).

## Structura repository-ului

| Director | Rol |
|---|---|
| `src/app` | Portal Next.js, API routes și componentele de review |
| `src/lib` | Logică comună OCR, PII, securitate, ownership, Markdown |
| `functions` | Azure Functions pentru joburi, arhive și OCR asincron |
| `infra` | Bicep, ARM generat și parametri |
| `scripts` | Deploy și bootstrap Entra |
| `tests/unit` | Teste PII, OCR, securitate, cleanup și export |
| `docs` | Documentația oficială a aplicației |

## Instalare și deployment

Cerințe:

- Node.js 24;
- Azure CLI și Bicep;
- PowerShell 7 pentru scripturile Windows;
- permisiuni Azure pentru resurse/RBAC;
- administrator Entra pentru roluri și consent.

Comenzi locale:

```powershell
npm ci
npm test
npm run typecheck
npm run lint
npm run build
npm run build --workspace @mfib/document-functions
az bicep build --file .\infra\main.bicep
```

Pașii completați și configurațiile portabile sunt în
[docs/deployment.md](./docs/deployment.md).

## Limitări cunoscute

- Digitalizarea și anonimizarea au limite diferite; 2.000 de pagini se referă
  la digitalizare, nu la PII.
- PII este limitat implicit la 10 pagini/document și 300 DPI.
- Detectarea automată nu garantează conformitatea GDPR sau eliminarea tuturor
  datelor sensibile din orice document.
- Semnăturile digitale și fotografiile nu sunt identificate automat.
- PDF-ul redactat este un document derivat rasterizat; semnăturile digitale ale
  originalului nu rămân valide.

## Documentație

- [Indexul documentației](./docs/README.md)
- [Arhitectura aplicației](./docs/architecture.md)
- [Arhitectura anonimizării](./docs/anonymization-architecture.md)
- [Ghid utilizator anonimizare](./docs/ghid-anonimizare.md)
- [Deployment Azure](./docs/deployment.md)
- [Securitate](./docs/security.md)
- [Operare și troubleshooting](./docs/operations.md)
- [Formate de date](./docs/data-formats.md)
- [Starea implementării](./docs/implementation-status.md)

## Licență

Codul este distribuit sub [licența MIT](./LICENSE), „AS IS”, fără garanție
explicită sau implicită.
