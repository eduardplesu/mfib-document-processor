# Securitate

## Autentificare și roluri

- App Service Authentication validează principalul Entra.
- Enterprise Application are `appRoleAssignmentRequired=true`.
- Aplicația cere explicit `Processor.User` sau `Processor.Admin`.
- Nu există fallback implicit pentru membrii tenantului.
- `GET /api/health` și resursele statice sunt excepții publice; API-urile de date
  cer autentificare.

## Izolare date

Toate citirile și mutațiile de job/document/arhivă verifică:

- `OwnerId`;
- `TenantId`;
- job/document ID;
- ETag acolo unde există concurență.

`OwnerId` și `TenantId` sunt filtre de ownership; căile Blob nu sunt token-uri de
autorizare.

## Upload și SAS

- SAS per blob, HTTPS, create/write, 15 minute.
- Cheile Storage partajate sunt dezactivate.
- Containerele sunt private.
- Finalizarea verifică dimensiunea și semnătura reală a fișierului.
- MIME trimis de browser nu este dovadă suficientă.
- Copierea în `incoming` este condiționată și apoi începe OCR.

## Cleanup și concurență

```mermaid
flowchart LR
    A[DELETE session] --> B{Proces activ sau SAS valid?}
    B -->|Da| C[409 + retry-after + timp rămas]
    B -->|Nu| D[Job -> cleaning cu ETag]
    D --> E[Ștergere blobs]
    E --> F[Ștergere Tables]
```

- jobul este blocat înainte de ștergere;
- lease-urile active blochează cleanup-ul;
- after SAS expiry + 2 minute, cleanup-ul poate continua;
- operația este idempotentă și suportă reluare;
- erorile interne nu sunt returnate clientului ca mesaje Azure brute.

## PII

- Azure Language returnează entitățile; categoriile native sunt păstrate.
- Sign-off-ul candidatelor este separat de prima detecție.
- PDF-ul publicat este image-only, cu pixeli opaci.
- Download-ul verifică ETag-ul stocat.
- Rapoartele nu conțin valorile originale redactate.
- Documentul original și preview-ul candidat rămân private.

## Identități și RBAC

- Portalul și Functions folosesc Managed Identity.
- Storage folosește roluri data-plane.
- Functions are rolul Blob Data Owner necesar host-ului.
- Portalul și workerul au acces Cognitive Services User la resursa AI.
- Nu se stochează chei în cod sau documentație.

## Rețea și telemetrie

- Portalul și Functions folosesc HTTPS.
- Request-urile mutabile verifică aceeași origine.
- Telemetria conține ID-uri și coduri de eroare, nu text de document.
- Modul privat cere DNS/VPN și conectivitate de la serviciile Azure.
