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
