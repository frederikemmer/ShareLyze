import { useState } from "react";
import { File, Folder, X } from "lucide-react";

export const uploadSource = "sharelyze-uploads";
export type UploadEntry = { name: string; kind: "file" | "directory" };
export type UploadSelectionItem = { sourceId: string; path: string; kind: UploadEntry["kind"] };
export type UploadTransfer = { path: string; percent: number; status: "waiting" | "sending" | "saved" | "skipped" | "failed" };

const transferLabels = {
  waiting: "Wartet",
  sending: "Wird hochgeladen",
  saved: "Hochgeladen",
  skipped: "Übersprungen",
  failed: "Fehlgeschlagen",
};

export function UploadTransfers({ transfers }: { transfers: UploadTransfer[] }) {
  return <ul className="upload-file-list" aria-label="Upload-Fortschritt">
    {transfers.map(({ path, percent, status }, index) => <li key={index}>
      <div className="upload-file-row">
        <File size={14} aria-hidden="true" />
        <span>{path}</span>
        {status === "sending" && <progress max={100} value={percent} aria-label={`Upload von ${path}`} />}
        <small>{status === "sending" ? `${percent} %` : transferLabels[status]}</small>
      </div>
    </li>)}
  </ul>;
}

type Node = { path: string; kind: UploadEntry["kind"]; children: Map<string, Node> };
type Replace = (path: string, replacements: UploadSelectionItem[]) => void;
type Browse = (path: string) => Promise<UploadEntry[]>;

function UploadNode({ node, browse, replace, disabled }: { node: Node; browse: Browse; replace: Replace; disabled: boolean }) {
  const { path, kind, children } = node;
  const [loaded, setLoaded] = useState<Node[]>();
  const [status, setStatus] = useState("");
  const name = path.split("/").at(-1);
  const remove = <button type="button" className="share-action" disabled={disabled}
    aria-label={`${name} aus Auswahl entfernen`} title="Aus Auswahl entfernen"
    onClick={() => replace(path, [])}><X size={15} aria-hidden="true" /></button>;
  if (kind === "file") return <li className="upload-file-row"><File size={14} aria-hidden="true" /><span>{name}</span>{remove}</li>;
  const entries = children.size ? [...children.values()] : loaded ?? [];
  return <li>
    <div className="upload-folder">
      <details onToggle={async event => {
        if (!event.currentTarget.open || children.size || loaded || status === "Wird geladen …") return;
        setStatus("Wird geladen …");
        try {
          setLoaded((await browse(path)).map(entry => ({ path: `${path}/${entry.name}`, kind: entry.kind, children: new Map() })));
          setStatus("");
        } catch { setStatus("Ordnerinhalt konnte nicht geladen werden."); }
      }}>
        <summary><Folder size={14} aria-hidden="true" />{name}</summary>
        {status && <small role="status">{status}</small>}
        {entries.length > 0 && <ul>
          {entries.map(child => <UploadNode key={child.path} node={child} browse={browse} disabled={disabled}
            replace={children.size ? replace : (removed, replacements) => {
              replace(path, [
                ...entries.filter(entry => removed !== entry.path && !removed.startsWith(`${entry.path}/`))
                  .map(entry => ({ sourceId: uploadSource, path: entry.path, kind: entry.kind })),
                ...replacements,
              ]);
            }} />)}
        </ul>}
      </details>
      {remove}
    </div>
  </li>;
}

export function UploadSelection({ items, browse, replace, disabled }: { items: UploadSelectionItem[]; browse: Browse; replace: Replace; disabled: boolean }) {
  const tree = new Map<string, Node>();
  const selected = new Set(items.map(item => item.path));
  for (const item of items) {
    const parts = item.path.split("/");
    let children = tree;
    for (let index = 1; index < parts.length; index++) {
      const path = parts.slice(0, index + 1).join("/");
      if (index < parts.length - 1 && selected.has(path)) break;
      const node = children.get(path) ?? { path, kind: index === parts.length - 1 ? item.kind : "directory", children: new Map() };
      children.set(path, node);
      children = node.children;
    }
  }
  return <ul className="upload-file-list" aria-label="Ausgewählte Uploads">
    {[...tree.values()].map(node => <UploadNode key={node.path} node={node} browse={browse} replace={replace} disabled={disabled} />)}
  </ul>;
}
