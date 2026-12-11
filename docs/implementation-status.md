# Starea implementării și a deploymentului

## Livrat și verificat

- [x] Portal Next.js 15 și două module: digitalizare și anonimizare.
- [x] Entra Easy Auth, roluri explicite și izolare owner/tenant.
- [x] Blob/Queue/Table private și roluri Managed Identity.
- [x] Content Understanding și fallback Document Intelligence.
- [x] Markdown comun pentru portal și Functions.
- [x] Control calitate OCR comun.
- [x] Arhive ZIP transmise prin stream, cu ETag și cleanup la eroare.
- [x] Bicep/ARM, bootstrap Entra, script deploy și workflow CI.
- [x] Azure Language cu toate categoriile și detectarea automată a limbii.
- [x] Preview candidat negru, review al excepțiilor și acceptare într-un clic.
- [x] Export PDF rasterizat, Markdown opțional și rapoarte.
- [x] Cleanup cu numărătoare inversă SAS, ETag și lease.
- [x] 101+ teste unitare/integrate și CI pe GitHub.
- [x] Publicare live în `mfib-ops`.

## Mediul MFIB curent

| Componentă | Stare |
|---|---|
| App Service | Linux `B1`, Node.js 24 |
| Functions | Windows `Y1`, Node.js 24 x64 |
| PII | Activ |
| Limită PII | 10 pagini/document |
| DPI | 300 |
| Roluri | `Processor.User` / `Processor.Admin` obligatorii |
| Cleanup | SAS 15 min + buffer 2 min |

## Hardening rămas

- [ ] CSP și rate limiting;
- [ ] decizie și activare Defender for Storage;
- [ ] teste E2E în browser pentru review candidat, mobil și cleanup;
- [ ] cost regional PII măsurat pe volume;
- [ ] validare private DNS/VPN pentru profil privat.

Un raport de validare cu `technicalValidationPassed=true` și
`residualDetections=0` confirmă exportul respectiv, nu o garanție juridică globală.
