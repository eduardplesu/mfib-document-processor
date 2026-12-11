# Arhitectura anonimizării

## Stare

Anonimizarea este activă în instanța MFIB. Pentru instalări noi rămâne opt-in:
`ENABLE_PII_REDACTION=false`. Limita implicită este 10 pagini/document, cu
redactare la 300 DPI.

## Separarea responsabilităților

| Componentă | Responsabilitate |
|---|---|
| Content Understanding | OCR, dimensiuni, cuvinte și coordonate |
| Azure Language | Limbă, categorii PII, tip, offset, lungime, încredere |
| Funcția PII | Mapare geometrică, generare candidat, validare, publicare |
| Portal | Previziualizare, decizii, semn-off și download |
| Storage | Artefacte private, candidat, output-uri și ETag-uri |

Azure Language detectează datele; nu redactează pagina. Redactarea se face local,
prin înlocuirea pixelilor din regiunile aprobate.

```mermaid
flowchart LR
    U[Utilizator] --> W[Portal]
    W --> S[(Staging)]
    W --> Q[Job PII]
    Q --> F[Worker PII]
    F --> CU[Content Understanding]
    CU -->|text UTF-16 + coordonate| F
    F --> LANG[Azure Language]
    LANG -->|entități PII| F
    F --> R[(Artefact review)]
    W --> R
    F --> P[(PDF candidat)]
    P --> CU
    F --> O[(Output-uri validate)]
    W --> O
```

## Fluxul PII

1. Workerul citește documentul original și verifică hash-ul/dimensiunea.
2. Content Understanding produce textul și coordonatele paginilor.
3. Limbajul este detectat separat pentru fiecare chunk.
4. Azure Language primește toate categoriile PII (`["All"]`).
5. Categoriile native returnate de Azure sunt păstrate, fără mapare la o listă
   internă restrânsă.
6. Entitățile se aliniază cu cuvintele OCR și se transformă în poligoane
   normalizate.
7. Detecțiile sigur mapate sunt aprobate automat; excepțiile ajung în review.

## Preview și review

- Preview-ul original și candidatul sunt legate de documentul autorizat.
- Preview-ul candidat este folosit când validarea secundară a găsit excepții.
- Măștile negre arată rezultatul, iar modul „zone de detectare” arată contururile.
- **Acceptă candidatul și exportă** este o acțiune finală:
  - aprobă intrările mapate;
  - respinge intrările fără coordonate;
  - reîncarcă ETag-ul;
  - finalizează candidatul fără o nouă clasificare Language redundantă.

```mermaid
sequenceDiagram
    actor U as Utilizator
    participant W as Portal
    participant F as Worker PII
    participant A as Azure AI
    participant R as Results

    U->>W: Încarcă documentul
    W->>F: Job
    F->>A: OCR + limbă + PII
    F->>R: Review artifact
    U->>W: Ajustează excepțiile
    W->>F: Finalizează review
    F->>F: Rasterizează + maschează
    F->>A: OCR candidat + validare
    A-->>F: Layout candidat
    alt Reziduuri mapabile
        F->>F: Extinde masca, maxim două reluări
    else Are nevoie de decizie
        F->>R: Candidat + excepții
        U->>W: Acceptă candidatul
        W->>F: Sign-off final
    end
    F->>R: Output-uri validate
```

## PDF redactat

PDF-ul de ieșire este un document nou, image-only:

- stratul text original nu se copiază;
- anexele și obiectele PDF ascunse nu se copiază;
- regiunile aprobate sunt înlocuite cu pixeli opaci negri;
- semnăturile digitale ale originalului nu rămân valide;
- hash-ul candidatului și ETag-ul sunt verificate înainte de publicare.

## Validare

După rasterizare:

1. se verifică numărul și structura paginilor;
2. se rulează OCR al candidatului;
3. se verifică dacă reziduurile sunt în afara măștilor;
4. regiunile sigur mapabile pot fi extinse automat, de maximum două ori;
5. reziduurile incerte apar în preview-ul candidat;
6. după semn-off, candidatul este regenerat și validat structural fără o nouă
   clasificare PII redundantă.

Un export reușit are:

```json
{
  "technicalValidationPassed": true,
  "humanReviewCompleted": true,
  "residualDetections": 0
}
```

## Markdown și pseudonimizare

- intervalele aprobate sunt eliminate și din Markdown;
- o regiune care nu se poate asocia cu textul blochează exportul Markdown;
- pseudonimele sunt consistente în lot, dar nu sunt anonimizare ireversibilă;
- maparea pseudonimelor rămâne privată și nu intră în ZIP/raport.

## Curățare și retenție

Curățarea are următorul comportament:

1. blochează joburile/lease-urile active;
2. așteaptă expirarea SAS-ului de 15 minute și buffer-ul de 2 minute;
3. marchează jobul `cleaning` cu ETag;
4. șterge artefactele private și output-urile;
5. șterge metadatele;
6. permite reluare idempotentă după un cleanup întrerupt.

Politicile Azure de soft delete, backup și retenție pot păstra copii serviciu-side
după ștergerea logică.

## Limite cunoscute

- 10 pagini/document și 300 DPI implicit;
- fotografii și semnături: marcaj manual;
- un review uman nu garantează toate cazurile;
- costurile regionale trebuie măsurate pe volume reale;
- profilul privat necesită DNS/VPN și testare separată.
