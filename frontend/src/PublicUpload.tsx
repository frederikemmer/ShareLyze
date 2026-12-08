import { useId, useRef, useState } from "react";
import { CloudUpload, FilePlus, FolderUp } from "lucide-react";
import { isUploadIgnored, type UploadSettings } from "../../shared/upload-filter";

type Upload = { file: File; path: string };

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

function sendFile(url: string, file: File, onProgress: (sent: number) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onload = () => {
      if (xhr.status === 200 || xhr.status === 201) {
        try {
          const result = JSON.parse(xhr.responseText);
          if (!(xhr.status === 200 ? result.skipped === true : result.uploaded === true)) throw new Error();
        } catch { reject(new Error("Der Server hat den Upload nicht bestätigt.")); return; }
      }
      resolve(xhr.status);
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
  const [progress, setProgress] = useState<{ completed: number; total: number; percent: number } | null>(null);
  const [result, setResult] = useState<{ summary: string; errors: string[] } | null>(null);

  async function upload(prepare: () => { uploads: Upload[]; ignored: number } | Promise<{ uploads: Upload[]; ignored: number }>) {
    if (running.current) return;
    running.current = true;
    setProgress({ completed: 0, total: 0, percent: 0 });
    setResult(null);
    const errors: string[] = [];
    let saved = 0;
    let ignored = 0;
    try {
      const selection = await prepare();
      const uploads = selection.uploads.filter(({ path }) => !isUploadIgnored(path, filter));
      ignored = selection.ignored + selection.uploads.length - uploads.length;
      if (uploads.length > 500) throw new Error("Bitte höchstens 500 Dateien je Auswahl hochladen.");
      if (!uploads.length && !ignored) throw new Error("Die Auswahl enthält keine Dateien.");
      const totalBytes = uploads.reduce((sum, { file }) => sum + file.size, 0);
      let processedBytes = 0;
      for (const [index, { file, path }] of uploads.entries()) {
        const updateProgress = (sent: number) => setProgress({
          completed: index, total: uploads.length, percent: totalBytes ? (processedBytes + sent) / totalBytes * 100 : index / uploads.length * 100,
        });
        updateProgress(0);
        const status = file.size > 10 * 1024 ** 3 ? 413 : await sendFile(
          `/api/public/${encodeURIComponent(slug)}/upload?path=${encodeURIComponent(path)}`, file, updateProgress,
        );
        if (status === 201) saved++;
        else if (status === 200) ignored++;
        else if (status === 409) errors.push(`„${path}“ ist bereits eingegangen.`);
        else if (status === 413) errors.push(`„${path}“ überschreitet 10 GiB.`);
        else if (status === 404) throw new Error("Der Upload ist nicht mehr verfügbar. Öffne den Link erneut.");
        else if (status === 429 || status === 503) throw new Error("Der Upload ist gerade ausgelastet. Versuche es später erneut.");
        else errors.push(`„${path}“ konnte nicht hochgeladen werden.`);
        processedBytes += file.size;
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "Die Auswahl konnte nicht hochgeladen werden.");
    } finally {
      running.current = false;
      setProgress(null);
      setResult({ summary: [saved ? `${saved} ${saved === 1 ? "Datei" : "Dateien"} hochgeladen.` : "", ignored ? `${ignored} gemäß Upload-Filter übersprungen.` : ""].filter(Boolean).join(" "), errors });
    }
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
        <button type="button" disabled={!!progress} onClick={() => fileInput.current?.click()}><FilePlus size={17} aria-hidden="true" /> Dateien auswählen</button>
        <button type="button" className="secondary" disabled={!!progress} onClick={() => folderInput.current?.click()}><FolderUp size={17} aria-hidden="true" /> Ordner auswählen</button>
      </div>
      <input hidden ref={fileInput} type="file" multiple onChange={event => { pick(event.currentTarget.files); event.currentTarget.value = ""; }} />
      <input hidden ref={input => { folderInput.current = input; input?.setAttribute("webkitdirectory", ""); }} type="file" multiple onChange={event => { pick(event.currentTarget.files); event.currentTarget.value = ""; }} />
      {progress && <div className="public-upload-progress">
        <progress max={100} value={progress.total ? progress.percent : undefined} aria-label="Upload-Fortschritt" />
        <span role="status">{progress.total ? `Datei ${progress.completed + 1} von ${progress.total}` : "Upload wird vorbereitet"}</span>
      </div>}
    </div>
    {result && <div className="public-upload-result">
      {result.summary && <p role="status">{result.summary}</p>}
      {result.errors.length > 0 && <div role="alert">
        <p>{result.errors.length === 1 ? result.errors[0] : `${result.errors.length} Upload-Fehler`}</p>
        {result.errors.length > 1 && <details><summary>Details anzeigen</summary><ul>{result.errors.map((error, index) => <li key={index}>{error}</li>)}</ul></details>}
      </div>}
    </div>}
  </div>;
}
