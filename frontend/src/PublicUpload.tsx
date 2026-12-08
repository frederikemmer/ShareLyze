import { useId, useRef, useState } from "react";
import { CloudUpload, FilePlus, FolderUp, Trash2 } from "lucide-react";
import { isUploadIgnored, type UploadSettings } from "../../shared/upload-filter";

type Upload = { file: File; path: string };
type Row = { id: number; path: string; size: number; sent: number; state: "waiting" | "sending" | "failed"; error?: string };
type Received = Pick<Row, "id" | "path" | "size"> & { receipt: string };

function bytes(size: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${size.toLocaleString("de-DE", { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]}`;
}

function eta(size: number, rate: number) {
  if (!rate) return "Restzeit wird geschätzt";
  const seconds = Math.ceil(size / rate);
  if (seconds >= 3600) return `ca. ${Math.floor(seconds / 3600)} h ${Math.ceil(seconds % 3600 / 60)} min`;
  if (seconds >= 60) return `ca. ${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  return `ca. ${seconds} s`;
}

async function readDrop(items: DataTransferItem[], files: File[], filter: UploadSettings) {
  const entries = items.filter(item => item.kind === "file").map(item => item.webkitGetAsEntry?.());
  const uploads: Upload[] = [];
  let ignored = 0;
  let visited = 0;

  async function visit(entry: FileSystemEntry, parents: string[], depth: number) {
    if (++visited > 10000 || depth > 32) throw new Error("Die Ordnerauswahl ist zu groß oder zu tief verschachtelt.");
    const path = [...parents, entry.name].join("/");
    if (isUploadIgnored(path, filter)) { ignored++; return; }
    if (entry.isFile) {
      if (uploads.length >= 500) throw new Error("Bitte höchstens 500 Dateien je Auswahl hochladen.");
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      uploads.push({ file, path });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await visit(child, [...parents, entry.name], depth + 1);
      }
    }
  }

  if (entries.length && entries.every(entry => entry != null)) {
    for (const entry of entries) if (entry) await visit(entry, [], 1);
    return { uploads, ignored };
  }
  return { uploads: files.map(file => ({ file, path: file.name })), ignored };
}

function sendFile(url: string, file: File, onProgress: (sent: number) => void): Promise<{ status: number; receipt?: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          const result = JSON.parse(xhr.responseText);
          if (xhr.status === 200 && result.skipped === true) { resolve({ status: 200 }); return; }
          if (xhr.status === 201 && result.uploaded === true && typeof result.receipt === "string") {
            resolve({ status: 201, receipt: result.receipt });
            return;
          }
          throw new Error();
        } catch { reject(new Error("Der Server hat den Upload nicht bestätigt.")); return; }
      }
      resolve({ status: xhr.status });
    };
    xhr.onerror = xhr.onabort = () => reject(new Error("Die Verbindung wurde unterbrochen."));
    xhr.send(file);
  });
}

export function PublicUpload({ slug, filter }: { slug: string; filter: UploadSettings }) {
  const heading = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [queue, setQueue] = useState<Row[]>([]);
  const [received, setReceived] = useState<Received[]>([]);
  const [removing, setRemoving] = useState<string | null>(null);
  const [rate, setRate] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const nextId = useRef(0);
  const endpoint = `/api/public/${encodeURIComponent(slug)}/upload`;

  async function upload(prepare: () => { uploads: Upload[]; ignored: number } | Promise<{ uploads: Upload[]; ignored: number }>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setQueue([]);
    setRate(0);
    setNotice("");
    setError("");
    let saved = 0;
    let ignored = 0;
    try {
      const selection = await prepare();
      const uploads = selection.uploads.filter(({ path }) => !isUploadIgnored(path, filter));
      ignored = selection.ignored + selection.uploads.length - uploads.length;
      if (uploads.length > 500) throw new Error("Bitte höchstens 500 Dateien je Auswahl hochladen.");
      if (!uploads.length && !ignored) throw new Error("Die Auswahl enthält keine Dateien.");
      const rows: Row[] = uploads.map(({ file, path }) => ({ id: ++nextId.current, path, size: file.size, sent: 0, state: "waiting" }));
      setQueue(rows);
      for (const [index, { file }] of uploads.entries()) {
        const row = rows[index];
        const changeRow = (change: Partial<Row>) => setQueue(current => current.map(item => item.id === row.id ? { ...item, ...change } : item));
        changeRow({ state: "sending" });
        const started = performance.now();
        const { status, receipt } = file.size > 10 * 1024 ** 3 ? { status: 413 } : await sendFile(
          `${endpoint}?path=${encodeURIComponent(row.path)}`, file, sent => {
            changeRow({ sent });
            if (sent > 0) setRate(sent / Math.max((performance.now() - started) / 1000, 0.1));
          },
        );
        if (receipt) {
          saved++;
          setReceived(current => [...current, { id: row.id, path: row.path, size: row.size, receipt }]);
        } else if (status === 200) ignored++;
        else if (status === 404) throw new Error("Der Upload ist nicht mehr verfügbar. Öffne den Link erneut.");
        else if (status === 429 || status === 503) throw new Error("Der Upload ist gerade ausgelastet. Versuche es später erneut.");
        else {
          const message = status === 409 ? "Bereits eingegangen" : status === 413 ? "Überschreitet 10 GiB" : "Upload fehlgeschlagen";
          changeRow({ state: "failed", error: message });
          continue;
        }
        setQueue(current => current.filter(item => item.id !== row.id));
      }
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "Die Auswahl konnte nicht hochgeladen werden.";
      setError(message);
      setQueue(current => current.map(row => row.state === "failed" ? row : { ...row, state: "failed", error: "Übertragung nicht abgeschlossen" }));
    } finally {
      running.current = false;
      setBusy(false);
      setNotice([saved ? `${saved} ${saved === 1 ? "Datei" : "Dateien"} hochgeladen.` : "", ignored ? `${ignored} gemäß Upload-Filter übersprungen.` : ""].filter(Boolean).join(" "));
    }
  }

  async function remove(file: Received) {
    if (removing) return;
    setRemoving(file.receipt);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: file.receipt }),
      });
      if (!response.ok) throw new Error(response.status === 404 ? "Diese Datei kann in dieser Sitzung nicht mehr entfernt werden." : "Die Datei konnte nicht entfernt werden.");
      setReceived(current => current.filter(item => item.id !== file.id));
      setNotice(`„${file.path}“ wurde entfernt.`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Die Datei konnte nicht entfernt werden.");
    } finally { setRemoving(null); }
  }

  const pick = (files: FileList | null) => {
    const uploads = Array.from(files ?? [], file => ({ file, path: file.webkitRelativePath || file.name }));
    if (uploads.length) void upload(() => ({ uploads, ignored: 0 }));
  };

  return <div className="public-upload">
    <div className="public-dropzone" data-dragging={dragging}
      onDragEnter={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        dragDepth.current++;
        setDragging(!running.current);
      }}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = running.current ? "none" : "copy";
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDrop={event => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        const items = Array.from(event.dataTransfer.items);
        const files = Array.from(event.dataTransfer.files);
        void upload(() => readDrop(items, files, filter));
      }}>
      <CloudUpload size={30} aria-hidden="true" />
      <h2 id={heading}>Dateien hochladen</h2>
      <p>Dateien oder Ordner hier ablegen. Die Eingänge sind nur für die Person sichtbar, die diese Freigabe verwaltet.</p>
      <div className="public-upload-actions" role="group" aria-labelledby={heading}>
        <button type="button" disabled={busy} onClick={() => fileInput.current?.click()}><FilePlus size={17} aria-hidden="true" /> Dateien auswählen</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => folderInput.current?.click()}><FolderUp size={17} aria-hidden="true" /> Ordner auswählen</button>
      </div>
      <input hidden ref={fileInput} type="file" multiple onChange={event => { pick(event.currentTarget.files); event.currentTarget.value = ""; }} />
      <input hidden ref={input => { folderInput.current = input; input?.setAttribute("webkitdirectory", ""); }} type="file" multiple onChange={event => { pick(event.currentTarget.files); event.currentTarget.value = ""; }} />
      {busy && !queue.length && <span role="status">Upload wird vorbereitet</span>}
    </div>
    {!!queue.length && <div className="public-upload-detail">
      <h3>Upload-Warteschlange</h3>
      <ul className="public-upload-list">
        {queue.map(row => <li key={row.id}>
          <div className="public-upload-row">
            <strong title={row.path}>{row.path}</strong><span>{bytes(row.size)}</span>
          </div>
          {row.state === "sending" && <progress max={Math.max(1, row.size)} value={row.sent} aria-label={`Fortschritt für ${row.path}`} />}
          <small>{row.state === "failed" ? row.error
            : row.state === "waiting" ? rate ? `Wartet · ${eta(row.size, rate)} Uploadzeit` : "Wartet"
            : row.sent >= row.size ? "Wartet auf Bestätigung"
            : `${bytes(row.sent)} übertragen · ${rate ? `${bytes(rate)}/s · ` : ""}${eta(row.size - row.sent, rate)}`}</small>
        </li>)}
      </ul>
      {busy && rate > 0 && <p className="public-upload-total">Alle verbleibenden Dateien · {eta(queue.reduce((total, row) => total + (row.state === "failed" ? 0 : row.size - row.sent), 0), rate)}</p>}
    </div>}
    <div className="public-upload-result">
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    {!!received.length && <div className="public-upload-detail">
      <h3>In dieser Sitzung hochgeladen</h3>
      <ul className="public-upload-list">
        {received.map(file => <li key={file.id} className="public-upload-row">
          <strong title={file.path}>{file.path}</strong><span>{bytes(file.size)}</span>
          <button type="button" className="share-action delete-action" disabled={removing !== null}
            title="Datei entfernen" aria-label={`${file.path} entfernen`} onClick={() => void remove(file)}>
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </li>)}
      </ul>
    </div>}
  </div>;
}
