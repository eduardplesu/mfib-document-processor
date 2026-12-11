# Documentația MFIB Document Processor

Această pagină este indexul documentației oficiale a repository-ului. Limbajul de
bază este româna; denumirile serviciilor Azure și ale API-urilor rămân în forma
lor oficială.

## Pentru un cititor nou

1. [README principal](../README.md) — ce este produsul, modulele, arhitectura pe
   scurt, limitele și starea live.
2. [Arhitectura aplicației](./architecture.md) — componente, ownership, stocare,
   lifecycle și fluxul general.
3. [Arhitectura anonimizării](./anonymization-architecture.md) — Language PII,
   coordonate, PDF candidat, review și validare.
4. [Ghid utilizator anonimizare](./ghid-anonimizare.md) — pașii din interfață.

## Pentru deployment și operare

- [Instalare și deployment](./deployment.md);
- [Securitate](./security.md);
- [Operare și depanare](./operations.md);
- [Formate de date](./data-formats.md);
- [Starea implementării](./implementation-status.md).

## Surse de adevăr

- codul din `src/` și `functions/`;
- `infra/main.bicep`;
- `infra/azuredeploy.json` generat din Bicep;
- workflow-urile `.github/workflows/`;
- testele din `tests/unit/`;
- rapoartele de validare generate de aplicație.

Un fișier de cerințe sau o notă istorică nu are prioritate în fața codului,
testelor și stării live verificate.
