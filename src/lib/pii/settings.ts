import { z } from "zod";
import { piiCategories, type PiiCategory } from "./types";

export const piiSettingsSchema = z.object({
  categories: z.array(z.enum(piiCategories)).min(1).max(piiCategories.length)
    .refine((values) => new Set(values).size === values.length, "Duplicate PII categories are not allowed."),
  customIdentifiers: z.array(z.string().trim().min(1).max(128)).max(25).default([]),
  confidenceThreshold: z.number().finite().min(0).max(1).default(0.8),
  exportPdf: z.boolean().default(true),
  exportMarkdown: z.boolean().default(false),
  exportReport: z.boolean().default(true),
  replacementStrategy: z.enum(["redact", "pseudonymize"]).default("redact"),
  requireManualReview: z.boolean().default(false)
}).strict().refine((settings) => settings.exportPdf || settings.exportMarkdown, {
  message: "Select at least one document output."
}).refine((settings) => !settings.customIdentifiers.length || settings.categories.includes("Custom"), {
  message: "Custom identifiers require the Custom category."
});

export type PiiSettings = z.infer<typeof piiSettingsSchema>;

export const defaultPiiSettings: PiiSettings = {
  categories: [...piiCategories] as PiiCategory[],
  customIdentifiers: [],
  confidenceThreshold: 0.8,
  exportPdf: true,
  exportMarkdown: false,
  exportReport: true,
  replacementStrategy: "redact",
  requireManualReview: false
};
