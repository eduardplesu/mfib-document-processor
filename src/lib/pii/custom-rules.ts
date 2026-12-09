import { deduplicateSpans, type PiiCategory, type PiiSpan } from "./types";

const cnpWeights = "279146358279";
const counties = [
  "AB", "AR", "AG", "BC", "BH", "BN", "BT", "BV", "BR", "BZ", "CS", "CL", "CJ", "CT", "CV",
  "DB", "DJ", "GL", "GR", "GJ", "HR", "HD", "IL", "IS", "IF", "MM", "MH", "MS", "NT", "OT",
  "PH", "SM", "SJ", "SB", "SV", "TR", "TM", "TL", "VS", "VL", "VN", "B"
];

export function isPlausibleCnp(value: string): boolean {
  if (!/^[1-8]\d{12}$/.test(value)) return false;
  const sex = Number(value[0]);
  const yearPart = Number(value.slice(1, 3));
  const month = Number(value.slice(3, 5));
  const day = Number(value.slice(5, 7));
  const county = Number(value.slice(7, 9));
  if (!((county >= 1 && county <= 52) || county === 99)) return false;
  const centuries = sex <= 2 ? [1900] : sex <= 4 ? [1800] : sex <= 6 ? [2000] : [1900, 2000];
  return centuries.some((century) => {
    const date = new Date(Date.UTC(century + yearPart, month - 1, day));
    return date.getUTCFullYear() === century + yearPart &&
      date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  });
}

export function isValidCnp(value: string): boolean {
  if (!isPlausibleCnp(value)) return false;
  const sum = Array.from(cnpWeights).reduce((total, weight, index) =>
    total + Number(weight) * Number(value[index]), 0);
  const remainder = sum % 11;
  return Number(value[12]) === (remainder === 10 ? 1 : remainder);
}

export function isValidIban(value: string): boolean {
  const compact = value.replace(/\s/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  let remainder = 0;
  for (const character of compact.slice(4) + compact.slice(0, 4)) {
    const digits = /[A-Z]/.test(character) ? String(character.charCodeAt(0) - 55) : character;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function hasContext(text: string, offset: number, pattern: RegExp): boolean {
  return pattern.test(text.slice(Math.max(0, offset - 64), offset));
}

export function detectCustomPii(
  text: string,
  categories: readonly PiiCategory[],
  customIdentifiers: readonly string[] = []
): PiiSpan[] {
  if (customIdentifiers.length > 25 ||
      customIdentifiers.some((value) => !value.trim() || value.length > 128)) {
    throw new Error("Custom identifiers must contain 1–128 characters, with at most 25 entries.");
  }
  const selected = new Set(categories);
  const spans: PiiSpan[] = [];
  const add = (category: PiiCategory, offset: number, length: number, reviewRequired = false) => {
    spans.push({ category, offset, length, detectionSource: "custom-rule", reviewRequired });
  };

  if (selected.has("Person")) {
    const word = String.raw`\p{Lu}[\p{Ll}\p{Lu}\p{M}'’.-]*`;
    const patterns = [
      new RegExp(
        `(?:^|[\\r\\n])\\s*(?:Nume|NUME|Nom|NOM|Surname|SURNAME)(?:\\s*\\/\\s*(?:Nom|Name|Surname))?\\s*[:#-]?\\s+(${word}(?:[ \\t]+${word}){0,3})`,
        "gu"
      ),
      new RegExp(
        `(?:^|[\\r\\n])\\s*(?:Prenume|PRENUME|Prénom|Given[ \\t]+names?)(?:\\s*\\/\\s*(?:Prénom|Given[ \\t]+names?))?\\s*[:#-]?\\s+(${word}(?:[ \\t]+${word}){0,3})`,
        "gu"
      )
    ];
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const value = match[1];
        add("Person", match.index + match[0].lastIndexOf(value), value.length, true);
      }
    }
  }

  if (selected.has("CNP")) {
    for (const match of text.matchAll(/(?<!\d)\d{13}(?!\d)/g)) {
      const value = match[0];
      const labelled = hasContext(text, match.index, /(?:\bCNP|cod\s+numeric\s+personal)\s*[:#-]?\s*$/iu);
      if (isPlausibleCnp(value) || labelled) add("CNP", match.index, value.length, !isValidCnp(value));
    }
  }

  if (selected.has("IBAN")) {
    const patterns = [
      /(?<![\p{L}\d])RO\d{2}(?:[ ]?[A-Z0-9]){20}(?![\p{L}\d])/giu,
      /(?<![\p{L}\d])[A-Z]{2}\d{2}[A-Z0-9]{11,30}(?![\p{L}\d])/giu
    ];
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const valid = isValidIban(match[0]);
        const labelled = hasContext(text, match.index, /\bIBAN\s*[:#-]?\s*$/iu);
        if (valid || labelled || /^RO/i.test(match[0])) add("IBAN", match.index, match[0].length, !valid);
      }
    }
  }

  if (selected.has("Email")) {
    for (const match of text.matchAll(/(?<![\p{L}\d._%+-])[\p{L}\d._%+-]+@[\p{L}\d-]+(?:\.[\p{L}\d-]+)+(?![\p{L}\d_-])/giu)) {
      add("Email", match.index, match[0].length);
    }
  }

  if (selected.has("PhoneNumber")) {
    for (const match of text.matchAll(/(?<!\d)(?:\+40|0040|0)[ .-]?[237]\d(?:[ .-]?\d){7}(?!\d)/g)) {
      add("PhoneNumber", match.index, match[0].length);
    }
  }

  if (selected.has("IdentityCard")) {
    const pattern = /(?:\bCI\b|\bBI\b|carte(?:a)?\s+de\s+identitate|act(?:ul)?\s+de\s+identitate|serie(?:\s+și\s+număr)?)\s*[:#-]?\s*([A-Z]{2}[ -]?\d{6})(?!\d)/giu;
    for (const match of text.matchAll(pattern)) {
      const value = match[1];
      add("IdentityCard", match.index + match[0].lastIndexOf(value), value.length, true);
    }
  }

  if (selected.has("Passport")) {
    const pattern = /(?:pa[șs]aport|passport)\s*(?:nr\.?|num[ăa]r(?:ul)?)?\s*[:#-]?\s*(\d{8,9})(?!\d)/giu;
    for (const match of text.matchAll(pattern)) {
      const value = match[1];
      add("Passport", match.index + match[0].lastIndexOf(value), value.length, true);
    }
  }

  if (selected.has("VehicleRegistration")) {
    const pattern = new RegExp(`(?<![\\p{L}\\d])(?:${counties.join("|")})[ -]?\\d{2,3}[ -]?[A-Z]{3}(?![\\p{L}\\d])`, "giu");
    for (const match of text.matchAll(pattern)) add("VehicleRegistration", match.index, match[0].length, true);
  }

  if (selected.has("DateOfBirth")) {
    const pattern = /(?:data\s+na[șs]terii|n[ăa]scut(?:ă|a)?\s+(?:la|pe))\s*[:#-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})(?!\d)/giu;
    for (const match of text.matchAll(pattern)) {
      const value = match[1];
      add("DateOfBirth", match.index + match[0].lastIndexOf(value), value.length, true);
    }
  }

  if (selected.has("Custom")) {
    for (const identifier of new Set(customIdentifiers.map((value) => value.trim()))) {
      const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const match of text.matchAll(new RegExp(escaped, "giu"))) {
        add("Custom", match.index, match[0].length, true);
      }
    }
  }

  return deduplicateSpans(spans);
}
