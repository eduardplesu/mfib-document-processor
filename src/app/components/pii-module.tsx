"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { piiProfiles, piiSettingsSchema, type PiiSettings } from "@/lib/pii/settings";
import { piiCategories, type PiiCategory } from "@/lib/pii/types";
import { PiiReview } from "./pii-review";
import { categoryLabels, type PiiDocument } from "./pii-ui";

type UploadIntent = {
  jobId: string; fingerprint: string; uploadExpiresAt: string;
  uploads: Array<{ documentId: string; url: string }>; uploaded: boolean[];
};
type Archive = { archiveId: string; status: string; downloadUrl?: string };

const categorySupport: Record<PiiCategory, string> = {
  Person: "Azure Language; etichete de act de identitate doar ca fallback",
  CNP: "Azure Language; regulă locală cu sumă de control ca fallback",
  Address: "Azure Language", PhoneNumber: "Azure Language; reguli locale ca fallback",
  Email: "Azure Language; reguli locale ca fallback",
  IBAN: "Azure Language; verificare locală a formatului/checksum",
  DateOfBirth: "Azure Language; reguli locale ca fallback contextual",
  DocumentExpiry: "Azure Language", IdentityCard: "Reguli locale pe baza contextului",
  Passport: "Azure Language; reguli locale ca fallback contextual",
  VehicleRegistration: "Azure Language; reguli locale ca fallback pentru formate românești",
  Custom: "Căutare literală, fără expresii regulate"
};
const stageLabels: Record<string, string> = {
  uploading: "Documente încărcate", queued: "În așteptare", extracting: "Extragere text",
  detecting: "Detectare date personale", awaiting_review: "Necesită verificare",
  redacting: "Anonimizare în curs", validating: "Validare rezultat",
  completed: "Finalizat", failed: "Eroare", cancelled: "Anulat"
};

export function PiiModule(props: {
  documents: PiiDocument[];
  enabled: boolean;
  refresh: () => Promise<void>;
  download: (url: string, name: string) => Promise<void>;
  clearSession: () => Promise<void>;
  canClearSession: boolean;
  clearing: boolean;
  sessionNotice: string;
  sessionError: string;
}) {
  const [settings, setSettings] = useState<PiiSettings>(() => ({
    ...piiProfiles.personal.settings, categories: [...piiProfiles.personal.settings.categories]
  }));
  const [profile, setProfile] = useState("personal");
  const [identifiers, setIdentifiers] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [intent, setIntent] = useState<UploadIntent | null>(null);
  const uploadAbort = useRef<AbortController | null>(null);
  const [uploadedCount, setUploadedCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [cancellingJobId, setCancellingJobId] = useState("");
  const [reviewId, setReviewId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [archive, setArchive] = useState<Archive | null>(null);
  const [archiving, setArchiving] = useState(false);
  const documents = useMemo(() => props.documents.filter((item) => item.mode === "anonymization"), [props.documents]);
  const ready = documents.filter((item) => item.status === "completed" && item.technicalValidationPassed);
  const active = documents.filter((item) => ["uploading", "queued", "processing"].includes(item.status) ||
    ["finalizing", "cancelling"].includes(item.jobStatus ?? ""));

  useEffect(() => {
    if (!archive || ["completed", "failed"].includes(archive.status)) return;
    const timer = setInterval(async () => {
      try {
        const response = await fetch(`/api/archives/${archive.archiveId}`, { cache: "no-store" });
        const next = await response.json() as Archive & { error?: string };
        if (!response.ok) throw new Error(next.error ?? "Nu s-a putut verifica arhiva.");
        setArchive(next);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Nu s-a putut verifica arhiva.");
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [archive]);

  function applyProfile(value: string) {
    setProfile(value);
    const preset = piiProfiles[value];
    if (preset) {
      setSettings({ ...preset.settings, categories: [...preset.settings.categories], customIdentifiers: [] });
      setIdentifiers("");
    }
  }

  function update(patch: Partial<PiiSettings>) {
    setProfile("custom");
    setSettings((current) => ({ ...current, ...patch }));
  }

  function toggleCategory(category: PiiCategory, checked: boolean) {
    update({ categories: checked ? [...settings.categories, category] : settings.categories.filter((item) => item !== category) });
  }

  async function upload() {
    const controller = new AbortController();
    uploadAbort.current = controller;
    setBusy(true); setError(""); setNotice("");
    try {
      if (!files.length) throw new Error("Selectează cel puțin un document.");
      const selectedSettings = piiSettingsSchema.safeParse({
        ...settings, customIdentifiers: identifiers.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
      });
      if (!selectedSettings.success) {
        throw new Error("Selectează o categorie și un format de document; identificatorii trebuie să aibă cel mult 128 de caractere.");
      }
      const fingerprint = JSON.stringify({
        files: files.map((file) => [file.name, file.size, file.lastModified]),
        settings: selectedSettings.data
      });
      let uploadIntent = intent;
      if (uploadIntent && (uploadIntent.fingerprint !== fingerprint ||
          Date.now() >= Date.parse(uploadIntent.uploadExpiresAt) - 30_000)) {
        throw new Error("Încărcarea începută trebuie anulată înainte de schimbarea setărilor sau după expirarea accesului.");
      }
      if (!uploadIntent) {
        const response = await fetch("/api/jobs", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "anonymization", pii: selectedSettings.data,
            files: files.map((file) => ({ name: file.name, size: file.size, contentType: file.type }))
          })
        });
        const payload = await response.json() as {
          jobId?: string; uploads?: UploadIntent["uploads"]; uploadExpiresAt?: string; error?: string
        };
        if (!response.ok || !payload.jobId || !payload.uploads || payload.uploads.length !== files.length ||
            !payload.uploadExpiresAt || !Number.isFinite(Date.parse(payload.uploadExpiresAt))) {
          throw new Error(payload.error ?? "Nu s-a putut crea procesarea.");
        }
        uploadIntent = {
          jobId: payload.jobId, fingerprint, uploadExpiresAt: payload.uploadExpiresAt,
          uploads: payload.uploads, uploaded: files.map(() => false)
        };
        setIntent(uploadIntent);
        await props.refresh();
      }
      setUploadedCount(uploadIntent.uploaded.filter(Boolean).length);
      for (let offset = 0; offset < files.length; offset += 3) {
        const indexes = Array.from({ length: Math.min(3, files.length - offset) }, (_, index) => offset + index)
          .filter((index) => !uploadIntent!.uploaded[index]);
        const results = await Promise.allSettled(indexes.map(async (index) => {
          let lastError: Error = new Error("Încărcarea a eșuat.");
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const response = await fetch(uploadIntent!.uploads[index].url, {
                method: "PUT", headers: { "x-ms-blob-type": "BlockBlob", "content-type": files[index].type || "application/octet-stream" },
                body: files[index], signal: controller.signal
              });
              if (!response.ok) throw new Error(`Încărcarea a eșuat (HTTP ${response.status}).`);
              uploadIntent!.uploaded[index] = true;
              setUploadedCount(uploadIntent!.uploaded.filter(Boolean).length);
              setIntent({ ...uploadIntent!, uploaded: [...uploadIntent!.uploaded] });
              return;
            } catch (failure) {
              controller.signal.throwIfAborted();
              lastError = failure instanceof Error ? failure : lastError;
              if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
            }
          }
          throw lastError;
        }));
        const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failure) throw failure.reason;
      }
      controller.signal.throwIfAborted();
      const response = await fetch(`/api/jobs/${uploadIntent.jobId}/finalize`, { method: "POST", signal: controller.signal });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Nu s-a putut porni procesarea.");
      setIntent(null); setFiles([]); setUploadedCount(0);
      await props.refresh();
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Procesarea nu a putut fi pornită.");
    } finally {
      if (uploadAbort.current === controller) uploadAbort.current = null;
      setBusy(false);
    }
  }

  async function cancelJob(jobId: string) {
    if (intent?.jobId === jobId) uploadAbort.current?.abort();
    setCancellingJobId(jobId); setError(""); setNotice("");
    try {
      const response = await fetch(`/api/jobs/${jobId}/cancel`, { method: "POST" });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Lotul nu a putut fi anulat.");
      if (intent?.jobId === jobId) {
        setIntent(null); setFiles([]); setUploadedCount(0);
      }
      setNotice("Anularea a fost solicitată. O cerere OCR deja trimisă poate continua, iar curățarea se face după expirarea accesului de încărcare.");
      await props.refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Lotul nu a putut fi anulat.");
    } finally {
      setCancellingJobId("");
    }
  }

  async function createArchive() {
    setArchiving(true); setError("");
    try {
      const response = await fetch("/api/archives", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentIds: selected })
      });
      const payload = await response.json() as Archive & { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Nu s-a putut pregăti arhiva.");
      setArchive(payload);
      if (payload.status === "completed" && payload.downloadUrl) {
        await props.download(payload.downloadUrl, `documente-anonimizate-${payload.archiveId.slice(0, 8)}.zip`);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Nu s-a putut pregăti arhiva.");
    } finally { setArchiving(false); }
  }

  if (reviewId) {
    return <PiiReview documentId={reviewId} onClose={() => setReviewId("")} onRefresh={props.refresh} />;
  }

  return <>
    <h1>Anonimizare documente</h1>
    <p className="intro">Identifică și elimină informațiile personale și sensibile din documente, păstrând aspectul, structura și formatarea documentelor originale.</p>
    <div className="notice">Verifică rezultatele înainte de distribuire. Detectarea automată nu garantează eliminarea tuturor datelor personale; alegerea politicii de divulgare îți aparține.</div>
    {!props.enabled && <div className="notice" role="status">Modulul de anonimizare nu este activat în această instalare.</div>}
    <section className="cards" aria-label="Statistici anonimizare">
      {[
        ["Documente încărcate", documents.length, "card-total"],
        ["În procesare", active.length, "card-processing"],
        ["Finalizate", ready.length, "card-completed"],
        ["Necesită verificare", documents.filter((item) => item.status === "review").length, "card-review"],
        ["Erori", documents.filter((item) => item.status === "failed").length, "card-failed"]
      ].map(([label, count, variant]) => <div className={`card ${variant}`} key={label}>
        <div className="card-label">{label}</div><div className="card-value">{count}</div>
      </div>)}
    </section>
    <fieldset className="pii-settings" disabled={!props.enabled || busy || !!intent}>
      <legend>Configurarea anonimizării</legend>
      <label>Profil
        <select value={profile} onChange={(event) => applyProfile(event.target.value)}>
          {Object.entries(piiProfiles).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
          <option value="custom">Profil personalizat</option>
        </select>
      </label>
      <div className="pii-categories">
        {piiCategories.map((item) => <label key={item} className="pii-category">
          <input type="checkbox" checked={settings.categories.includes(item)}
            onChange={(event) => toggleCategory(item, event.target.checked)} />
          <span>{categoryLabels[item]}<small>{categorySupport[item]}</small></span>
        </label>)}
      </div>
      {settings.categories.includes("Custom") && <label>Identificatori suplimentari, câte unul pe rând
        <textarea value={identifiers} maxLength={3225} rows={3}
          onChange={(event) => { setProfile("custom"); setIdentifiers(event.target.value); }} />
      </label>}
      <p className="intro">Detectarea automată a semnăturilor, fotografiilor și a informațiilor contextuale cu modelul generativ nu este disponibilă; marchează manual zonele vizuale sensibile.</p>
      <div className="pii-settings-row">
        <label>Prag de încredere: {Math.round(settings.confidenceThreshold * 100)}%
          <input type="range" min="0" max="1" step="0.05" value={settings.confidenceThreshold}
            onChange={(event) => update({ confidenceThreshold: Number(event.target.value) })} />
        </label>
        <label><input type="checkbox" checked={settings.requireManualReview}
          onChange={(event) => update({ requireManualReview: event.target.checked })} /> Verificare manuală înainte de export</label>
      </div>
      <p className="intro">Detecțiile incerte și problemele OCR necesită verificare chiar dacă această opțiune este dezactivată.</p>
      <div className="pii-settings-row">
        <label><input type="checkbox" checked={settings.exportPdf}
          onChange={(event) => update({ exportPdf: event.target.checked })} /> PDF redactat — păstrarea aspectului original</label>
        <label><input type="checkbox" checked={settings.exportMarkdown}
          onChange={(event) => update({ exportMarkdown: event.target.checked })} /> Markdown anonimizat</label>
        <label><input type="checkbox" checked={settings.exportReport}
          onChange={(event) => update({ exportReport: event.target.checked })} /> Raport de anonimizare</label>
      </div>
      {settings.exportMarkdown && <label>Înlocuire în Markdown
        <select value={settings.replacementStrategy}
          onChange={(event) => update({ replacementStrategy: event.target.value as PiiSettings["replacementStrategy"] })}>
          <option value="redact">Redactare</option><option value="pseudonymize">Pseudonimizare în lot</option>
        </select>
        <small>Pseudonimizarea nu este echivalentă cu anonimizarea ireversibilă.</small>
      </label>}
    </fieldset>
    <section className="upload">
      <strong>Selectează documentele de anonimizat</strong>
      <p className="intro">PDF, JPG, PNG sau TIFF; limita inițială este de 10 pagini pe document.</p>
      <input aria-label="Selectează documente pentru anonimizare" type="file" multiple
        accept=".pdf,.jpg,.jpeg,.png,.tif,.tiff" disabled={!props.enabled || busy || !!intent}
        onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
      {files.length > 0 && <div className="file-list">{files.map((file, index) =>
        <div className="file-row" key={`${file.name}-${index}`}><span>{file.name}</span>
          <span>{(file.size / 1024 / 1024).toFixed(2)} MB</span></div>)}</div>}
      {busy && <p role="status">Documente încărcate: {uploadedCount} din {files.length}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      <button type="button" className="button" disabled={!props.enabled || busy || files.length === 0 || (!settings.exportPdf && !settings.exportMarkdown)}
        onClick={() => void upload()}>{busy ? "Se încarcă..." : intent ? "Reîncearcă încărcarea" : "Începe anonimizarea"}</button>
      {intent && <button type="button" className="button secondary" disabled={!!cancellingJobId}
        onClick={() => void cancelJob(intent.jobId)}>Anulează încărcarea</button>}
    </section>
    <section style={{ marginTop: 28 }}>
      <div className="toolbar">
        <strong>Documente de anonimizat</strong>
        <button type="button" className="button secondary" disabled={!ready.length}
          onClick={() => setSelected(selected.length === ready.length ? [] : ready.map((item) => item.documentId))}>
          {selected.length === ready.length && ready.length ? "Deselectează toate" : "Selectează toate"}
        </button>
        <button type="button" className="button" disabled={!selected.length || archiving} onClick={() => void createArchive()}>
          {archiving ? "Se pregătește ZIP..." : `Descarcă selecția ca ZIP${selected.length ? ` (${selected.length})` : ""}`}
        </button>
        <button type="button" className="button secondary" disabled={!props.canClearSession || busy}
          onClick={() => void props.clearSession()}>{props.clearing ? "Se curăță..." : "Curăță sesiunea"}</button>
      </div>
      {props.sessionNotice && <div className="notice" role="status">{props.sessionNotice}</div>}
      {props.sessionError && <p className="error" role="alert">{props.sessionError}</p>}
      {archive && <div className="notice">{archive.status === "completed" && archive.downloadUrl
        ? <button type="button" className="output-link" onClick={() => void props.download(archive.downloadUrl!, `documente-anonimizate-${archive.archiveId.slice(0, 8)}.zip`)}>Descarcă arhiva pregătită</button>
        : archive.status === "failed" ? "Generarea arhivei a eșuat." : "Se pregătește arhiva..."}</div>}
      <div className="panel"><table><thead><tr><th>Selecție</th><th>Document</th><th>Pagini / detecții</th><th>Stare</th><th>Verificare și rezultate</th></tr></thead>
        <tbody>{documents.map((item) => <tr key={item.documentId}>
          <td><input type="checkbox" aria-label={`Selectează ${item.originalName}`}
            disabled={!ready.some((doc) => doc.documentId === item.documentId)}
            checked={selected.includes(item.documentId)}
            onChange={(event) => setSelected(event.target.checked ? [...selected, item.documentId] : selected.filter((id) => id !== item.documentId))} /></td>
          <td>{item.originalName}<small className="pii-table-detail">{(item.size / 1024 / 1024).toFixed(2)} MB</small></td>
          <td>{item.pageCount ?? "—"} / {item.detectionCount ?? "—"}</td>
          <td><span className={`status status-${item.status}`}>{item.jobStatus === "cancelling" ? "Se anulează" :
            stageLabels[item.stage ?? item.status] ?? stageLabels[item.status] ?? item.status}</span>
            {item.warning && <small className="pii-table-detail">{item.warning}</small>}</td>
          <td>{["review", "completed"].includes(item.status) && <button type="button" className="output-link" onClick={() => setReviewId(item.documentId)}>
            {item.status === "review" ? "Verifică" : "Previzualizează"}
          </button>}
          {item.status === "completed" && item.technicalValidationPassed && item.outputs?.map((format) =>
            <button type="button" key={format} className="output-link"
              onClick={() => void props.download(`/api/documents/${item.documentId}/download?format=${encodeURIComponent(format)}`, `${item.documentId}.${format}`)}>
              {format}
            </button>)}
          {["uploading", "finalizing", "queued", "processing", "review"].includes(item.jobStatus ?? "") &&
            <button type="button" className="output-link" disabled={!!cancellingJobId}
              onClick={() => void cancelJob(item.jobId)}>Anulează lotul</button>}</td>
        </tr>)}</tbody>
      </table>{!documents.length && <div className="empty">Nu există documente de anonimizat.</div>}</div>
    </section>
  </>;
}
