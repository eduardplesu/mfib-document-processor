"use client";

/* eslint-disable @next/next/no-img-element */

import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { polygonBounds } from "@/lib/pii/geometry";
import { categoryLabel } from "./pii-ui";

type Detection = {
  id: string;
  pageNumber: number;
  category: string;
  confidenceScore?: number;
  detectionSource: "azure-language" | "custom-rule" | "manual" | "validation";
  polygons: number[][];
  mappingStatus: "mapped" | "unmapped";
  reviewRequired: boolean;
  status: "pending" | "approved" | "rejected";
};
type Page = { pageNumber: number; width: number; height: number; unit: string; reliable: boolean };
type ReviewData = {
  document: {
    originalName: string; status: string; warning?: string; outputs?: string[];
    humanReviewCompleted: boolean; technicalValidationPassed: boolean; hasValidationPreview?: boolean;
  };
  pages: Page[];
  hasOcrWarnings: boolean;
  detections: Detection[];
  etag: string;
};
type Rectangle = { left: number; top: number; width: number; height: number };
type Point = { x: number; y: number };
const statusLabels: Record<Detection["status"], string> = {
  pending: "În așteptare", approved: "Aprobat", rejected: "Respins"
};

function rectanglePolygon(rect: Rectangle): number[] {
  const left = rect.left / 100, top = rect.top / 100;
  const right = (rect.left + rect.width) / 100, bottom = (rect.top + rect.height) / 100;
  if ([left, top, right, bottom].some((value) => !Number.isFinite(value) || value < 0 || value > 1) ||
      right <= left || bottom <= top) throw new Error("Zona trebuie să fie în interiorul paginii și să aibă suprafață.");
  return [left, top, right, top, right, bottom, left, bottom];
}

function selectedRectangle(detection: Detection): Rectangle {
  if (!detection.polygons.length) return { left: 10, top: 10, width: 20, height: 10 };
  const bounds = detection.polygons.map(polygonBounds);
  const left = Math.floor(Math.min(...bounds.map((item) => item.left)) * 10000) / 100;
  const top = Math.floor(Math.min(...bounds.map((item) => item.top)) * 10000) / 100;
  const right = Math.ceil(Math.max(...bounds.map((item) => item.right)) * 10000) / 100;
  const bottom = Math.ceil(Math.max(...bounds.map((item) => item.bottom)) * 10000) / 100;
  return { left, top, width: right - left, height: bottom - top };
}

export function PiiReview({ documentId, onClose, onRefresh }: {
  documentId: string; onClose: () => void; onRefresh: () => Promise<void>;
}) {
  const [data, setData] = useState<ReviewData | null>(null);
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState("");
  const [category, setCategory] = useState("all");
  const [minimumConfidence, setMinimumConfidence] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [fitPage, setFitPage] = useState(false);
  const [sanitized, setSanitized] = useState(false);
  const [maskDetections, setMaskDetections] = useState(true);
  const [showAllDetections, setShowAllDetections] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [previewVersion, setPreviewVersion] = useState(0);
  const [manualMode, setManualMode] = useState(false);
  const [rectangle, setRectangle] = useState<Rectangle>({ left: 10, top: 10, width: 20, height: 10 });
  const [draft, setDraft] = useState<{ start: Point; end: Point } | null>(null);
  const dragStart = useRef<Point | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const response = await fetch(`/api/pii/documents/${documentId}`, { cache: "no-store" });
    const payload = await response.json() as ReviewData & { error?: string };
    if (!response.ok) throw new Error(payload.error ?? "Nu s-a putut încărca verificarea.");
    setData(payload);
    setPage((current) => Math.min(current, payload.pages.length));
    if (payload.document.hasValidationPreview) setSanitized(true);
  }, [documentId]);

  useEffect(() => {
    let active = true;
    load().catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : "Nu s-a putut încărca verificarea.");
    });
    return () => { active = false; };
  }, [load]);

  useEffect(() => {
    setPreviewError(false);
  }, [page, sanitized]);

  async function mutate(changes: unknown) {
    if (!data) return;
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/pii/documents/${documentId}`, {
        method: "PATCH", headers: { "content-type": "application/json", "if-match": data.etag },
        body: JSON.stringify(changes)
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Modificarea nu a fost salvată.");
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Modificarea nu a fost salvată.");
    } finally { setBusy(false); }
  }

  async function finalize(acceptCandidate = false) {
    if (!data) return;
    setBusy(true); setError("");
    try {
      let etag = data.etag;
      if (acceptCandidate && data.document.hasValidationPreview) {
        const approveCandidate = await fetch(`/api/pii/documents/${documentId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "if-match": etag },
          body: JSON.stringify({
            decisions: data.detections
              .filter((item) => item.status === "pending")
              .map((item) => ({
                id: item.id,
                status: item.mappingStatus === "mapped" ? "approved" : "rejected"
              }))
          })
        });
        const reviewPayload = await approveCandidate.json() as { etag?: string; error?: string };
        if (!approveCandidate.ok || !reviewPayload.etag) {
          throw new Error(reviewPayload.error ?? "Nu s-a putut accepta candidatul.");
        }
        etag = reviewPayload.etag;
        await load();
      }
      const response = await fetch(`/api/pii/documents/${documentId}/finalize`, {
        method: "POST", headers: { "if-match": etag }
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Nu s-a putut porni exportul.");
      await onRefresh();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Nu s-a putut porni exportul.");
    } finally { setBusy(false); }
  }

  function choose(detection: Detection) {
    setSelectedId(detection.id);
    setRectangle(selectedRectangle(detection));
    if (detection.pageNumber > 0) setPage(detection.pageNumber);
    setManualMode(false);
  }

  function point(event: PointerEvent<HTMLDivElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height))
    };
  }

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!manualMode || busy || sanitized || event.button !== 0) return;
    event.preventDefault();
    const start = point(event);
    dragStart.current = start;
    setDraft({ start, end: start });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    if (dragStart.current) setDraft({ start: dragStart.current, end: point(event) });
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    const start = dragStart.current;
    const end = point(event);
    dragStart.current = null;
    setDraft(null);
    const rect = {
      left: Math.min(start.x, end.x) * 100, top: Math.min(start.y, end.y) * 100,
      width: Math.abs(start.x - end.x) * 100, height: Math.abs(start.y - end.y) * 100
    };
    if (rect.width < 0.2 || rect.height < 0.2) {
      setError("Desenează o zonă mai mare.");
      return;
    }
    setRectangle(rect);
    void mutate({ manualRegions: [{ pageNumber: page, category: "Custom", polygon: rectanglePolygon(rect) }] });
  }

  function applyRectangle(asManual: boolean) {
    try {
      const polygon = rectanglePolygon(rectangle);
      if (asManual) {
        void mutate({ manualRegions: [{ pageNumber: page, category: "Custom", polygon }] });
      } else {
        const detection = data?.detections.find((item) => item.id === selectedId);
        if (detection) void mutate({ decisions: [{
          id: detection.id, status: detection.status, pageNumber: detection.pageNumber || page, polygons: [polygon]
        }] });
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Zona nu este validă.");
    }
  }

  const selected = data?.detections.find((item) => item.id === selectedId);
  const visible = data?.detections.filter((item) =>
    item.pageNumber === page && (category === "all" || item.category === category) &&
    (item.confidenceScore === undefined || item.confidenceScore >= minimumConfidence)) ?? [];
  const reviewItems = data?.detections.filter((item) =>
    (showAllDetections || item.status === "pending" || item.mappingStatus === "unmapped") &&
    (category === "all" || item.category === category) &&
    (item.confidenceScore === undefined || item.confidenceScore >= minimumConfidence)) ?? [];
  const unresolved = data?.detections.filter((item) => item.status === "pending") ?? [];
  const currentPage = data?.pages[page - 1];
  const editable = data?.document.status === "review";
  const canPreviewSanitized = data?.document.hasValidationPreview === true ||
    (data?.document.status === "completed" && data.document.technicalValidationPassed &&
      data.document.outputs?.includes("redacted.pdf"));
  const pageWidth = fitPage && currentPage
    ? `min(100%, ${Math.round(70 * currentPage.width / currentPage.height)}vh)` : `${zoom}%`;

  return <section className="pii-review" aria-label="Verificare anonimizare">
    <div className="toolbar">
      <strong>Verificare: {data?.document.originalName ?? "document"}</strong>
      {data?.document.hasValidationPreview && <button type="button" className="button"
        disabled={busy}
        onClick={() => void finalize(true)}>
        Acceptă candidatul și exportă
      </button>}
      {data?.document.status === "review" && <button type="button" className="button"
        disabled={busy || data.detections.some((item) => item.status === "pending")}
        onClick={() => void finalize()}>
        Finalizează și pregătește exportul
      </button>}
      <button type="button" className="button secondary" onClick={onClose}>Înapoi la documente</button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {!data ? <p role="status">Se încarcă verificarea...</p> : <>
      <div className="notice">
        Verificarea umană: {data.document.humanReviewCompleted ? "efectuată" : "neefectuată"} ·
        Validarea tehnică: {data.document.technicalValidationPassed ? "trecută" : "nefinalizată"}.
        Detectarea automată nu garantează eliminarea tuturor datelor personale.
      </div>
      {!data.document.hasValidationPreview && (data.hasOcrWarnings || data.document.warning) &&
        <div className="notice" role="status">
          OCR-ul a indicat zone care pot necesita poziționare manuală. Folosește preview-ul și
          corectează numai zonele vizibile.
        </div>}
      {data.document.hasValidationPreview && <div className="notice">
        Acesta este PDF-ul candidat deja redactat. Acceptă candidatul dacă arată corect;
        detecțiile cu coordonate sunt aprobate, iar cele fără coordonate sunt respinse.
      </div>}
      <div className="pii-review-grid">
        <div>
          <div className="pii-review-controls">
            <button type="button" className="button secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Pagina anterioară</button>
            <span>Pagina {page} / {data.pages.length}</span>
            <button type="button" className="button secondary" disabled={page >= data.pages.length} onClick={() => setPage(page + 1)}>Pagina următoare</button>
            <button type="button" className="button secondary" onClick={() => { setFitPage(false); setZoom(Math.max(50, zoom - 25)); }}>−</button>
            <span>{fitPage ? "Încadrare" : `${zoom}%`}</span>
            <button type="button" className="button secondary" onClick={() => { setFitPage(false); setZoom(Math.min(250, zoom + 25)); }}>+</button>
            <button type="button" className="button secondary" onClick={() => setFitPage(true)}>Încadrează pagina</button>
            <button type="button" className="button secondary" onClick={() => { setFitPage(false); setZoom(100); }}>Potrivește lățimea</button>
            {!sanitized && <button type="button" className="button secondary" onClick={() => setMaskDetections(!maskDetections)}>
              {maskDetections ? "Arată zonele de detectare" : "Previzualizează redactarea"}
            </button>}
            {canPreviewSanitized && <button type="button" className="button secondary" onClick={() => setSanitized(!sanitized)}>
              {sanitized ? "Vezi originalul" : "Previzualizează rezultatul"}
            </button>}
          </div>
          <div className="pii-page-scroll">
            <div className="pii-page" style={{ width: pageWidth }}>
              {previewError ? <div className="pii-preview-error" role="alert">
                <p>Previzualizarea paginii nu a putut fi încărcată.</p>
                <button type="button" className="button secondary"
                  onClick={() => { setPreviewError(false); setPreviewVersion((value) => value + 1); }}>
                  Încearcă din nou
                </button>
              </div> : <img key={`${page}-${sanitized}-${previewVersion}`}
                src={`/api/pii/documents/${documentId}/pages/${page}?v=${previewVersion}${sanitized ? "&sanitized=1" : ""}`}
                alt={`Pagina ${page} a documentului ${sanitized ? "anonimizat" : "original"}`} draggable={false}
                onError={() => setPreviewError(true)} />}
              {(!sanitized || data.document.hasValidationPreview) &&
                <div className={`pii-overlay ${manualMode ? "pii-drawing" : ""} ${maskDetections ? "pii-mask-preview" : ""}`}
                onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag}
                onPointerCancel={() => { dragStart.current = null; setDraft(null); }}>
                {visible.filter((item) => !sanitized ||
                  item.detectionSource === "validation" || item.detectionSource === "manual")
                  .flatMap((item) => item.polygons.map((polygon, index) => {
                  const bounds = polygonBounds(polygon);
                  return <button type="button" key={`${item.id}-${index}`} title={categoryLabel(item.category)}
                    aria-label={`${categoryLabel(item.category)}: ${statusLabels[item.status]}`}
                    className={`pii-region pii-region-${item.status} ${item.reviewRequired ? "pii-region-attention" : ""} ${item.detectionSource === "manual" ? "pii-region-manual" : ""} ${selectedId === item.id ? "pii-region-selected" : ""}`}
                    style={{ left: `${bounds.left * 100}%`, top: `${bounds.top * 100}%`,
                      width: `${(bounds.right - bounds.left) * 100}%`, height: `${(bounds.bottom - bounds.top) * 100}%` }}
                    onClick={() => choose(item)} />;
                }))}
                {draft && <div className="pii-region pii-region-draft" style={{
                  left: `${Math.min(draft.start.x, draft.end.x) * 100}%`,
                  top: `${Math.min(draft.start.y, draft.end.y) * 100}%`,
                  width: `${Math.abs(draft.end.x - draft.start.x) * 100}%`,
                  height: `${Math.abs(draft.end.y - draft.start.y) * 100}%`
                }} />}
              </div>}
            </div>
          </div>
          {editable && <div className="pii-manual">
            <button type="button" className="button secondary" disabled={busy || sanitized}
              onClick={() => { setManualMode(!manualMode); setSelectedId(""); }}>
              {manualMode ? "Oprește desenarea" : "Desenează o zonă manuală"}
            </button>
            <p className="intro">Poți desena pe pagină sau introduce coordonate procentuale. Semnăturile și fotografiile se marchează manual.</p>
            <div className="pii-rectangle-inputs">
              {(["left", "top", "width", "height"] as const).map((field) => <label key={field}>
                {{ left: "Stânga %", top: "Sus %", width: "Lățime %", height: "Înălțime %" }[field]}
                <input type="number" min="0" max="100" step="0.1" value={Number(rectangle[field].toFixed(2))}
                  onChange={(event) => setRectangle({ ...rectangle, [field]: Number(event.target.value) })} />
              </label>)}
            </div>
            <button type="button" className="button secondary" disabled={busy} onClick={() => applyRectangle(true)}>Adaugă zona manuală</button>
            {selected && <button type="button" className="button secondary" disabled={busy} onClick={() => applyRectangle(false)}>Redimensionează zona selectată</button>}
          </div>}
        </div>
        <aside className="pii-review-sidebar">
          <p><strong>{data.detections.length}</strong> detecții · <strong>{unresolved.length}</strong> nerezolvate</p>
          <label>Filtrează categoria
            <select value={category} onChange={(event) => setCategory(event.target.value)}>
              <option value="all">Toate categoriile</option>
              {[...new Set(data.detections.map((item) => item.category))].sort().map((key) =>
                <option value={key} key={key}>{categoryLabel(key)}</option>)}
            </select>
          </label>
          <label>Încredere minimă: {Math.round(minimumConfidence * 100)}%
            <input type="range" min="0" max="1" step="0.05" value={minimumConfidence}
              onChange={(event) => setMinimumConfidence(Number(event.target.value))} />
          </label>
          <button type="button" className="button secondary" disabled={!unresolved.length}
            onClick={() => choose(unresolved[0])}>Următoarea detecție nerezolvată</button>
          <button type="button" className="button secondary" onClick={() => setShowAllDetections(!showAllDetections)}>
            {showAllDetections ? "Arată doar excepțiile" : `Arată toate (${data.detections.length})`}
          </button>
          {editable && <button type="button" className="button secondary" disabled={busy || !unresolved.some((item) => item.mappingStatus === "mapped")}
            onClick={() => void mutate({ decisions: unresolved.filter((item) => item.mappingStatus === "mapped")
              .map((item) => ({ id: item.id, status: "approved" })) })}>Aprobă zonele poziționate</button>}
          <div className="pii-detection-list">
            {reviewItems.map((item) =>
              <div className={`pii-detection ${selectedId === item.id ? "pii-detection-selected" : ""}`} key={item.id}>
                <button type="button" className="output-link" onClick={() => choose(item)}>
                  {categoryLabel(item.category)} · {item.pageNumber ? `pagina ${item.pageNumber}` : "pagină neidentificată"}
                </button>
                <small>{statusLabels[item.status]}
                  {item.reviewRequired ? " · necesită atenție" : ""}{item.mappingStatus === "unmapped" ? " · zonă nepoziționată" : ""}
                  {item.confidenceScore !== undefined ? ` · ${Math.round(item.confidenceScore * 100)}%` : ""}</small>
                {editable && <div className="pii-actions">
                  <button type="button" className="button secondary" disabled={busy || item.mappingStatus !== "mapped"}
                    onClick={() => void mutate({ decisions: [{ id: item.id, status: "approved" }] })}>Aprobă</button>
                  <button type="button" className="button secondary" disabled={busy}
                    onClick={() => void mutate({ decisions: [{ id: item.id, status: "rejected" }] })}>Respinge</button>
                  {item.detectionSource === "manual" && <button type="button" className="button secondary" disabled={busy}
                    onClick={() => void mutate({ removeManualIds: [item.id] })}>Elimină</button>}
                </div>}
              </div>)}
          </div>
          {editable && <button type="button" className="button" disabled={busy || unresolved.length > 0}
            onClick={() => void finalize()}>Finalizează verificarea și validează exportul</button>}
        </aside>
      </div>
    </>}
  </section>;
}
