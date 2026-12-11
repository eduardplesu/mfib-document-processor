# Document Processor — Portal OCR & Extracție Structurată în Markdown (Azure Content Understanding + Foundry LLM)

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Feduardplesu%2Fmfib-document-processor%2Fmain%2Finfra%2Fazuredeploy.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Portal web securizat (Next.js 15 + Azure Functions Serverless + **Azure Content Understanding `prebuilt-layout` (`2026-06-01-preview`)** + **Foundry OpenAI `gpt-5.6-terra`**) pentru procesarea OCR de înaltă precizie a documentelor scanate (chiar și de **sute de pagini**, până la 2.000 pagini/document) și a capturilor de ecran (PDF, JPG, PNG, TIFF), cu detectarea automată a tipului fiecărei pagini și reconstrucția fidelă în **Markdown (`content.md`)**, descărcare individuală sau ca arhivă **ZIP** și curățare completă a sesiunii de lucru.

## Starea deploymentului MFIB

- `main` și CI sunt sursa curentă de adevăr; codul live este publicat din
  artefactul Linux verificat pentru App Service și artefactul Windows x64 pentru
  Functions.
- Instanța MFIB folosește App Service `B1`, Functions Consumption `Y1`, Node.js
  24 x64 și PII activ la limita de 10 pagini/document, 300 DPI.
- Accesul cere rol explicit în Enterprise Application; `Processor.User` /
  `Processor.Admin` este obligatoriu.
- Raportul de validare al unui export apare numai după semnarea umană și
  validarea tehnică; un export reușit are `technicalValidationPassed=true` și
  `residualDetections=0`.

Modulul **Anonimizare documente** este activ în instanța MFIB existentă și
folosește Azure Content Understanding pentru OCR/coordonate și Azure Language
PII cu detectarea automată a limbii și catalogul complet de categorii. Pentru
alte instalări, rămâne opt-in (`ENABLE_PII_REDACTION=true`) și are limita
inițială de 10 pagini/document la 300 DPI. Detecțiile sigur mapate sunt aprobate
automat, iar candidatul final poate fi acceptat într-o singură acțiune; limitele
și operațiunile sunt documentate în
[arhitectura de anonimizare](./docs/anonymization-architecture.md) și
[ghidul utilizatorului](./docs/ghid-anonimizare.md). Limita de 2.000 de pagini
menționată mai sus se referă la digitalizare, nu la anonimizare.

> **Notă importantă privind acuratețea OCR și licențierea:** Rezultatele OCR sunt un instrument de pre-procesare și pot conține erori în funcție de calitatea scanării. Verificați manual valorile financiare sau juridice critice. Acest software este oferit sub licența **MIT**, **„AS IS” (ca atare), fără nicio garanție expresă sau implicită** — vezi [LICENSE](./LICENSE).

---

## Funcționalități principale

- **Ecran dedicat de autentificare (Auth Gate)** înainte de intrarea în aplicație, integrat cu **Microsoft Entra ID** (App Service Easy Auth v2 fără client secret, folosind *User-Assigned Managed Identity* + *Federated Identity Credential*) și afișarea numelui complet din **Microsoft Graph** (`/v1.0/me`), cu suport și pentru utilizatori **B2B Guest**. Enterprise Application cere explicit `Processor.User` / `Processor.Admin`; utilizatorilor tenantului nu li se mai atribuie implicit acces.
- **Izolare strictă per utilizator și tenant (`OwnerId` + `TenantId`)**: fiecare utilizator autentificat își vede, procesează, descarcă și șterge exclusiv propriile documente. Niciun utilizator nu poate accesa documentele altui coleg.
- **Upload direct în Azure Blob Storage** prin URL-uri SAS de delegare cu durată scurtă (*User Delegation SAS*), fără expunerea cheilor de stocare (`allowSharedKeyAccess: false`, `allowBlobPublicAccess: false`).
- **Motor hibrid fără pierdere de conținut pe documente mari (până la 2.000 pagini/fișier)**:
  - **Extracție completă multi-pagină (`prebuilt-layout:analyzeBinary`, API `2026-06-01-preview`)**: extrage integral toate paginile PDF-urilor mari (fără trunchierea la 5 pagini specifică apelurilor inline) și procesează fiecare secțiune/pagină individual.
  - **Detectare automată a tipului de document pe fiecare pagină (`src/lib/page-types.ts`)**:
    - **Facturi (`invoice`)**: structurează Furnizorul și Clientul în tabel pe 2 coloane, extrage metadatele facturii, curăță tabelul de produse/servicii și aliniază totalurile fără/cu TVA.
    - **Centralizatoare (`centralizator`)**: reconstruiește automat în interiorul tabelului rândurile desprinse optic de sub antet.
    - **Rapoarte Cumulative (`raport_cumulativ` — Formular RC)**: repară indecșii ierarhici trunchiați la marginea paginii (`.1` → `1.1`, `.1.1` → `1.1.1`) și păstrează toate cele 11 coloane financiare.
    - **Devize de lucrări (`deviz_f3` — Formular F3 & Recapitulație)**: reunește descrierile de articole sparte pe sub-rândurile `material:` / `manopera:` / `utilaj:` / `transport:` în celula principală `<td rowspan="5">` și păstrează toate semnele negative (`-`) la stornări.
    - **Liste de resurse (`resurse_c6_c9` — Formulare C6, C7, C8, C9)**: repară numerotarea secvențială a rândurilor și curăță artefactele din celulele numerice.
  - **Verificare anti-pierdere (`isLlmPageOutputComplete`)**: garantează că niciun rând și nicio valoare numerică nu sunt omise la rafinarea cu `gpt-5.6-terra`.
- **Exportul digitalizării în Markdown (`content.md`)**: ușor de citit, analizat sau importat ulterior, fără generarea de sute de foi Excel fragmentate.
- **Descărcare în masă (`Selectează toate` + `Descarcă selecția ca ZIP`)**: generare rapidă a arhivei ZIP și declanșare automată a descărcării în browser.
- **Curățare sesiune (`Curăță sesiunea`)**: șterge toate fișierele și înregistrările utilizatorului, cu fencing ETag/lease și reluare idempotentă. Pentru a preveni recrearea unui blob printr-un SAS încă valid, butonul devine disponibil după expirarea SAS-ului de 15 minute + 2 minute de siguranță; UI arată timpul rămas.
- **Anonimizare PII orientată pe Azure Language**: limba și toate categoriile PII sunt detectate automat; preview-ul candidat folosește măști negre, iar **Acceptă candidatul și exportă** finalizează rezultatul fără o nouă rundă redundantă PII după sign-off.
- **Indicatori vizuali de stare colorați**:
  - **Finalizat** (verde), **În curs de procesare / În așteptare** (mov), **Necesită verificare** (galben/ambră), **Eroare** (roșu), **Se încarcă** (albastru).

---

## Arhitectură

```mermaid
flowchart LR
  Browser -->|Autentificare Entra ID| App[Next.js App Service B1]
  App -->|Profil /v1.0/me| Graph[Microsoft Graph]
  App -->|User Delegation SAS| Blob[(Private Blob Storage)]
  App -->|OwnerId + TenantId| Tables[(Azure Table Storage)]
  App -->|Content Understanding 2026-06-01-preview + gpt-5.6-terra| AI[Microsoft Foundry AIServices S0]
  App -->|Loturi mari| Queue[Azure Storage Queue]
  Queue --> Worker[Azure Functions Y1 Serverless Worker]
  Worker -->|Managed Identity| AI
  AI -->|Managed Identity| Blob
  App -->|content.md / ZIP| Browser
  App -. telemetrie .-> Insights[Application Insights]
  Worker -. telemetrie .-> Insights
```

### Resurse Azure provizionate automat (ARM / Bicep)

| Resursă | Serviciu Azure | Configurație / SKU |
|---|---|---|
| Portal Web & API | Azure App Service (Linux) | Plan implicit `B1`; `S1` configurabil prin `appServiceSkuName`, runtime `NODE\|24-lts` |
| Worker Asincron | Azure Functions (Serverless) | Plan Consumption `Y1` (`Dynamic` — 0 € cost fix lunar, pay-per-execution; trece pe `EP1` doar dacă `enablePrivateNetworking = true`) |
| Stocare Documente | Azure Storage Account | `Standard_LRS`, containere private (`staging`, `incoming`, `results`, `outputs`, `function-packages`), cozi (`document-jobs`, `archive-jobs`), tabele (`Jobs`, `Documents`, `Archives`) |
| Motor OCR & LLM | Microsoft Foundry (`AIServices`) | `AIServices` SKU `S0`, Content Understanding `prebuilt-layout` (`2026-06-01-preview`) + deployment OpenAI **`gpt-5.6-terra`** (`GlobalStandard`) |
| Identitate Auth | User-Assigned Managed Identity | Folosită ca *Federated Credential* pentru Entra Easy Auth (fără client secret) |
| Monitorizare | Log Analytics + Application Insights | Workspace-based |
| Autorizare Date | Azure RBAC Role Assignments | `Cognitive Services User`, `Cognitive Services OpenAI User` și rolurile Storage pe Managed Identity |

---

## Ghid de instalare rapidă pentru clienți (Pas cu Pas)

Orice organizație poate instala o instanță complet independentă în propriul tenant Microsoft Entra ID și propriul abonament Azure folosind **fie șablonul ARM precompilat (`infra/azuredeploy.json`)**, **fie scripturile PowerShell + Bicep**.

### Cerințe preliminare

- Un abonament Azure activ cu permisiuni de creare resurse și atribuire roluri RBAC (`Owner` sau `Contributor` + `User Access Administrator`).
- Permisiuni în Microsoft Entra ID pentru a înregistra o aplicație (*Application Developer* / *Cloud Application Administrator*).
- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), [PowerShell 7+](https://learn.microsoft.com/powershell/) și [Node.js 24 LTS](https://nodejs.org/) (pentru compilarea și publicarea codului aplicației).

---

### Pasul 1: Crearea înregistrării aplicației în Microsoft Entra ID

Autentificați-vă în Azure CLI și creați înregistrarea aplicației single-tenant:

```powershell
az login --tenant <TENANT_ID>
az account set --subscription <SUBSCRIPTION_ID>

$clientId = az ad app create `
  --display-name "Document Processor" `
  --sign-in-audience AzureADMyOrg `
  --enable-id-token-issuance true `
  --query appId -o tsv

Write-Host "Entra Application (Client) ID: $clientId"
```

---

### Pasul 2: Instalarea infrastructurii Azure (3 opțiuni)

#### Opțiunea A — Instalare vizuală 1-Click în Portalul Azure (ARM Template)

1. Apăsați butonul de mai jos pentru a deschide șablonul ARM [infra/azuredeploy.json](./infra/azuredeploy.json) direct în Azure Portal:

   [![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Feduardplesu%2Fmfib-document-processor%2Fmain%2Finfra%2Fazuredeploy.json)

2. Selectați **Subscription**, creați sau alegeți un **Resource group** (de exemplu `rg-document-processor`) și regiunea dorită (de exemplu `West Europe`).
3. Completați parametrul **`Entra Application Client Id`** cu valoarea `$clientId` obținută la Pasul 1 (și opțional `Organization Name` / `App Display Name`).
4. Apăsați **Review + create** → **Create**.
5. La finalizarea deploymentului, deschideți secțiunea **Outputs** a deploymentului și notați valorile:
   - `portalUrl`
   - `appName`
   - `functionAppName`
   - `storageAccountName`
   - `authManagedIdentityPrincipalId`

#### Opțiunea B — Instalare din linia de comandă cu ARM Template (`infra/azuredeploy.json`)

Dacă preferați instalarea din CLI fără a folosi Bicep, utilizați direct fișierul ARM [infra/azuredeploy.json](./infra/azuredeploy.json) (puteți porni și de la [infra/azuredeploy.parameters.example.json](./infra/azuredeploy.parameters.example.json)):

```powershell
$rg = "rg-document-processor"
$location = "westeurope"
$tenantId = az account show --query tenantId -o tsv

az group create --name $rg --location $location

az deployment group create `
  --resource-group $rg `
  --template-file .\infra\azuredeploy.json `
  --parameters `
    environmentName=prod `
    location=$location `
    resourcePrefix=docproc `
    tenantId=$tenantId `
    entraApplicationClientId=$clientId `
    appDisplayName="Document Processor" `
    organizationName="Numele Organizației" `
    brandingMode=custom
```

#### Opțiunea C — Instalare automată cu scriptul PowerShell și Bicep (`scripts/deploy.ps1`)

Scriptul [scripts/deploy.ps1](./scripts/deploy.ps1) validează șablonul, rulează `what-if` și provizionează infrastructura când primiți flagul `-ConfirmDeployment`:

```powershell
.\scripts\deploy.ps1 `
  -SubscriptionId <SUBSCRIPTION_ID> `
  -TenantId <TENANT_ID> `
  -EnvironmentName prod `
  -Location westeurope `
  -ResourceGroupName rg-document-processor `
  -EntraApplicationClientId $clientId `
  -ConfirmDeployment
```

---

### Pasul 3: Configurarea autentificării Entra ID (fără Client Secret)

Rulați scriptul [scripts/setup-entra.ps1](./scripts/setup-entra.ps1) folosind output-urile `portalUrl` și `authManagedIdentityPrincipalId` rezultate la Pasul 2. Acesta configurează automat:
- Redirect URI-ul Easy Auth (`https://<portal>/ .auth/login/aad/callback`)
- Rolurile aplicației (`Processor.User` și `Processor.Admin`)
- Permisiunea delegată Microsoft Graph `User.Read`
- *Federated Identity Credential* pentru identitatea administrată a App Service-ului (fără niciun secret care să expire)

```powershell
.\scripts\setup-entra.ps1 `
  -TenantId <TENANT_ID> `
  -AppDisplayName "Document Processor" `
  -ExistingClientId $clientId `
  -PortalUrl <PORTAL_URL> `
  -AuthManagedIdentityPrincipalId <AUTH_MANAGED_IDENTITY_PRINCIPAL_ID>
```

Apoi, în **Azure Portal → Microsoft Entra ID → Enterprise applications → Document Processor → Users and groups**, atribuiți utilizatorilor (atât membri interni, cât și utilizatori externi invitați ca **B2B Guest**) sau grupurilor dorite rolul **`Processor User`** (sau `Processor Admin`). Scriptul acordă și *tenant-wide admin consent* pentru `User.Read`, astfel încât utilizatorii **Guest** să se poată autentifica direct, fără ecran de aprobare administrativă.

Scriptul setează și `appRoleAssignmentRequired=true`. Verificați o atribuire
`Processor.User`/`Processor.Admin` existentă înainte de a rula bootstrap-ul pe o
instanță activă; membrii tenantului fără rol nu mai primesc acces implicit.

---

### Pasul 4: Compilarea și publicarea codului aplicației

După provizionarea infrastructurii, compilați și publicați aplicația Next.js și workerul Azure Functions (fie manual din CLI, fie prin workflow-ul GitHub Actions [.github/workflows/deploy.yml](./.github/workflows/deploy.yml)):

```powershell
npm ci
npm run build --workspace @mfib/document-functions
npm run build
```

Pentru detalii suplimentare despre arhitectură, securitate și operare, consultați:
- [docs/architecture.md](./docs/architecture.md)
- [docs/deployment.md](./docs/deployment.md)
- [docs/security.md](./docs/security.md)

---

## Dezvoltare locală și testare

1. Copiați `.env.example` în `.env.local` și configurați un cont Azure Storage de dezvoltare (sau Azurite), plus `DEV_AUTH_ENABLED=true` și `DEV_USER_ID=local-dev-user` (activ doar când `NODE_ENV !== "production"`).
2. Instalați dependențele și rulați verificările:

```powershell
npm install
npm test
npm run typecheck
npm run lint
npm run build --workspace @mfib/document-functions
npm run build
```

---

## Licență și declinarea responsabilității (MIT — „AS IS”)

Acest proiect este distribuit sub **Licența MIT** ([LICENSE](./LICENSE)).

Codul sursă, șabloanele de infrastructură (ARM / Bicep), scripturile și documentația sunt furnizate **„CA ATARE” („AS IS”)**, fără nicio garanție, expresă sau implicită, inclusiv, dar fără a se limita la, garanțiile de vandabilitate, adecvare pentru un anumit scop și neîncălcare a drepturilor. În niciun caz autorii nu vor fi răspunzători pentru nicio pretenție, daună sau altă răspundere rezultată din utilizarea acestui software.

