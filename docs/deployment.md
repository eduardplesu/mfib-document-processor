# Instalare și deployment în Azure

## Ce pregătește deployment-ul

Soluția folosește Bicep ca sursă de adevăr și generează ARM în
`infra/azuredeploy.json`. Deployment-ul creează/actualizează portalul, workerul,
Storage, AI Services, monitorizarea, identitățile și rolurile.

## Cerințe

- Azure CLI și Bicep;
- PowerShell 7;
- Node.js 24;
- drepturi de creare resurse și RBAC;
- administrator Entra pentru roluri și consent;
- abonamentul/tenantul verificat înainte de provisioning.

## Verificări locale

```powershell
npm ci
npm test
npm run typecheck
npm run lint
npm run build
npm run build --workspace @mfib/document-functions
az bicep build --file .\infra\main.bicep
az bicep lint --file .\infra\main.bicep
az bicep build-params --file .\infra\parameters\example.bicepparam
```

## 1. Context Azure

```powershell
az login --tenant <TENANT_ID>
az account set --subscription <SUBSCRIPTION_ID>
```

Confirmă abonamentul, tenantul, regiunea, resource group-ul și costurile înainte
de `what-if`.

## 2. Înregistrarea Entra

```powershell
$clientId = az ad app create `
  --display-name "Document Processor" `
  --sign-in-audience AzureADMyOrg `
  --enable-id-token-issuance true `
  --query appId -o tsv
```

## 3. Infrastructura

### Script PowerShell portabil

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

Fără `-ConfirmDeployment`, scriptul validează și afișează `what-if`, dar nu
provisionază.

### Parametri importanți

| Parametru | Implicit | Explicație |
|---|---:|---|
| `appServiceSkuName` | `B1` | Poate fi `B1` sau `S1` |
| `enablePiiRedaction` | `false` | Activează modulul PII |
| `piiMaxPages` | `10` | Limita PII |
| `redactionRenderDpi` | `300` | Rezoluția rasterizării |
| `enablePrivateNetworking` | `false` | VNet, endpoint-uri private, DNS |
| `enableMalwareScanning` | `false` | Flag rezervat; necesită activare/cost separat |

Instalările noi păstrează PII dezactivat. Instanța MFIB activă îl setează explicit
la `true`.

## 4. Configurarea Entra

```powershell
.\scripts\setup-entra.ps1 `
  -TenantId <TENANT_ID> `
  -AppDisplayName "Document Processor" `
  -ExistingClientId $clientId `
  -PortalUrl <PORTAL_URL> `
  -AuthManagedIdentityPrincipalId <IDENTITY_PRINCIPAL_ID>
```

Scriptul configurează:

- redirect URI;
- `Processor.User` și `Processor.Admin`;
- Microsoft Graph `User.Read`;
- federated credential pentru App Service;
- `appRoleAssignmentRequired=true`.

Înainte de enforcement pe o instanță existentă, verifică cel puțin o atribuire
validă de rol.

## 5. Publicarea codului

```powershell
npm ci
npm run build
npm run build --workspace @mfib/document-functions
```

Workflow-ul GitHub `.github/workflows/deploy.yml`:

- rulează testele și build-urile;
- verifică pachetul Linux x64 al portalului;
- verifică pachetul Windows x64 al Functions;
- rulează `what-if` pentru infrastructură;
- publică portalul și workerul;
- sincronizează trigger-ele.

Portalul Windows nu trebuie împachetat pe Linux local și invers. CI este sursa
recomandată pentru artefactele cu binare native.

## 6. Verificare după deployment

```text
GET https://<portal>/api/health -> 200 {"status":"ok"}
GET /api/me fără autentificare -> 401
```

Verifică și:

- `ENABLE_PII_REDACTION`;
- Node.js 24 x64 și trigger-ele Functions;
- rolurile Storage/Cognitive Services;
- un upload sintetic și un export complet;
- un cleanup după expirarea SAS-ului.

## Rollback

1. Redeployează artefactul anterior validat.
2. Restartează App Service și Functions.
3. Reexecută trigger sync.
4. Nu restaura metadate sau blob-uri manual fără a verifica owner/tenant.
5. Dacă PII provoacă regresie, setează `ENABLE_PII_REDACTION=false` pe ambele
   componente și verifică health-ul.
