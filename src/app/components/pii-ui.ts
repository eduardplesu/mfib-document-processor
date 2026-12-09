import type { PiiCategory } from "@/lib/pii/types";

export interface PiiDocument {
  documentId: string;
  jobId: string;
  originalName: string;
  size: number;
  status: string;
  createdAt: string;
  mode?: "digitization" | "anonymization";
  jobStatus?: string;
  uploadExpiresAt?: string;
  stage?: string;
  warning?: string;
  pageCount?: number;
  detectionCount?: number;
  outputs?: string[];
  humanReviewCompleted?: boolean;
  technicalValidationPassed?: boolean;
}

export const categoryLabels: Record<PiiCategory, string> = {
  Person: "Nume și prenume",
  CNP: "Cod numeric personal (CNP)",
  Address: "Adrese personale",
  PhoneNumber: "Numere de telefon",
  Email: "Adrese de e-mail",
  IBAN: "IBAN și conturi bancare",
  DateOfBirth: "Date de naștere",
  DocumentExpiry: "Date de expirare a actelor",
  IdentityCard: "Serie și număr act de identitate",
  Passport: "Numere de pașaport",
  VehicleRegistration: "Numere de înmatriculare",
  Custom: "Identificatori definiți de utilizator"
};

const azureCategoryLabels: Record<string, string> = {
  ROPersonalNumericalCode: "Cod numeric personal (CNP)",
  EUNationalIdentificationNumber: "Identificator național european",
  InternationalBankingAccountNumber: "IBAN și cont bancar",
  PassportNumber: "Număr de pașaport",
  LicensePlate: "Număr de înmatriculare",
  DateOfBirth: "Dată de naștere",
  ExpirationDate: "Dată de expirare",
  DateTime: "Dată",
  PersonType: "Rol / calitate persoană",
  Organization: "Organizație",
  Location: "Locație",
  PhoneNumber: "Număr de telefon",
  Email: "Adresă de e-mail",
  Address: "Adresă",
  Person: "Nume și prenume"
};

export function categoryLabel(category: string): string {
  if (category in azureCategoryLabels) return azureCategoryLabels[category];
  if (category in categoryLabels) return categoryLabels[category as PiiCategory];
  return category
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim();
}
