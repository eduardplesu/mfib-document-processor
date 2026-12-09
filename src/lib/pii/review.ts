import { randomUUID } from "node:crypto";
import { z } from "zod";
import { polygonBounds } from "./geometry";
import type { DocumentLayout } from "./layout";
import { piiCategories, type PiiDetection } from "./types";

const polygonSchema = z.array(z.number().finite().min(0).max(1)).length(8);
const mutationSchema = z.object({
  decisions: z.array(z.object({
    id: z.string().min(1).max(128),
    status: z.enum(["pending", "approved", "rejected"]),
    pageNumber: z.number().int().positive().optional(),
    polygons: z.array(polygonSchema).min(1).max(100).optional()
  }).strict()).max(5000).default([]),
  manualRegions: z.array(z.object({
    pageNumber: z.number().int().positive(),
    category: z.enum(piiCategories),
    polygon: polygonSchema
  }).strict()).max(1000).default([]),
  removeManualIds: z.array(z.string().min(1).max(128)).max(1000).default([])
}).strict();

export function updateReview(
  layout: DocumentLayout,
  current: readonly PiiDetection[],
  input: unknown
): PiiDetection[] {
  const changes = mutationSchema.parse(input);
  const ids = new Set(current.map((item) => item.id));
  if (ids.size !== current.length || current.some((item) => item.documentId !== layout.documentId)) {
    throw new Error("Stored redaction decisions are invalid.");
  }
  const decisionIds = changes.decisions.map((decision) => decision.id);
  const removedIds = new Set(changes.removeManualIds);
  if (new Set(decisionIds).size !== decisionIds.length ||
      changes.removeManualIds.length !== removedIds.size ||
      decisionIds.some((id) => !ids.has(id) || removedIds.has(id)) ||
      changes.removeManualIds.some((id) => !ids.has(id))) {
    throw new Error("Redaction changes contain unknown or duplicate identifiers.");
  }
  const decisions = new Map(changes.decisions.map((item) => [item.id, item]));
  const updated = current.flatMap((item): PiiDetection[] => {
    if (removedIds.has(item.id)) {
      if (item.detectionSource !== "manual") throw new Error("Detected entities can be rejected but not deleted.");
      return [];
    }
    const change = decisions.get(item.id);
    if (!change) return [{ ...item }];
    const polygons = change.polygons ?? item.polygons;
    const pageNumber = change.pageNumber ?? item.pageNumber;
    if (change.pageNumber !== undefined && change.pageNumber !== item.pageNumber &&
        item.mappingStatus === "mapped" && item.detectionSource !== "manual") {
      throw new Error("A mapped detection cannot be moved to another page.");
    }
    for (const polygon of polygons) polygonBounds(polygon);
    if (change.polygons && item.detectionSource !== "manual" && item.mappingStatus === "mapped") {
      const newBounds = change.polygons.map(polygonBounds);
      for (const original of item.polygons.map(polygonBounds)) {
        if (!newBounds.some((replacement) =>
          replacement.left <= original.left && replacement.top <= original.top &&
          replacement.right >= original.right && replacement.bottom >= original.bottom
        )) {
          throw new Error("A resized detection must continue to cover the original detected region.");
        }
      }
    }
    const mapped = polygons.length > 0 && layout.pages.some((page) => page.pageNumber === pageNumber) &&
      (item.mappingStatus === "mapped" || change.polygons !== undefined);
    if (change.status === "approved" && !mapped) throw new Error("Approved redaction requires valid page coordinates.");
    return [{ ...item, pageNumber, polygons, mappingStatus: mapped ? "mapped" : "unmapped", status: change.status }];
  });
  for (const manual of changes.manualRegions) {
    if (!layout.pages.some((page) => page.pageNumber === manual.pageNumber)) {
      throw new Error("Manual redaction references an unknown page.");
    }
    polygonBounds(manual.polygon);
    updated.push({
      id: randomUUID(), documentId: layout.documentId, pageNumber: manual.pageNumber,
      category: manual.category, detectionSource: "manual", polygons: [manual.polygon],
      mappingStatus: "mapped", reviewRequired: false, status: "approved"
    });
  }
  return updated;
}

export function assertReviewComplete(layout: DocumentLayout, detections: readonly PiiDetection[]): void {
  if (detections.some((item) => item.documentId !== layout.documentId ||
      !["approved", "rejected"].includes(item.status) ||
      (item.status === "approved" && (item.mappingStatus !== "mapped" || !item.polygons.length ||
        !layout.pages.some((page) => page.pageNumber === item.pageNumber))))) {
    throw new Error("All detections must be reviewed and approved regions must have valid coordinates.");
  }
  for (const detection of detections.filter((item) => item.status === "approved")) {
    for (const polygon of detection.polygons) polygonBounds(polygon);
  }
}
