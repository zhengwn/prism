import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { PenLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/hooks/useLanguage";
import { noteFields as fields, useNoteDraft } from "@/hooks/useNoteDraft";
import { api, PrismAPIError } from "@/lib/api";
import type { Note, NoteMaterial } from "@/types";

const input = "mt-1 block w-full rounded-md border bg-background p-2 text-sm";

export function QuickNote({ inline = false }: { inline?: boolean }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved || inline) return;
    const timer = window.setTimeout(() => setSaved(false), 3500);
    return () => window.clearTimeout(timer);
  }, [saved, inline]);
  return (
    <div className={inline ? "flex flex-wrap items-center gap-3" : "relative"}>
      <Button size="sm" variant={inline ? "default" : "outline"} onClick={() => setOpen(true)}>
        <PenLine className="h-4 w-4" />{t(inline ? "guide.write" : "notes.create")}
      </Button>
      {saved && inline && <div role="status" className="text-xs text-muted-foreground">
        {t("guide.saved")}{" "}
        <Link className="text-primary underline underline-offset-2" to="/knowledge#notes">{t("guide.viewNotes")}</Link>
      </div>}
      {saved && !inline && <span role="status" className="absolute right-0 top-10 z-50 w-56 rounded-md border bg-card p-3 text-xs shadow-md">{t("notes.saved")}</span>}
      {open && <NoteDialog close={(ok) => { setOpen(false); if (ok) setSaved(true); }} />}
    </div>
  );
}

export function NoteList({ query }: { query: string }) {
  const { t } = useLanguage();
  const [selected, select] = useState<Note>();
  const list = useInfiniteQuery({
    queryKey: ["notes", "list", query],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.listNotes(query, pageParam, 6),
    getNextPageParam: (rows, _, offset) => rows.length === 6 ? offset + rows.length : undefined,
  });
  const notes = list.data?.pages.flat() ?? [];
  return (
    <section className="mb-6 space-y-3 border-b pb-5">
      <h2 className="text-lg font-semibold">{t("notes.tab")}</h2>
      {list.isError ? <Button variant="outline" onClick={() => void list.refetch()}>{t("knowledge.retry")}</Button>
        : !notes.length && <p className="text-sm text-muted-foreground">{t(list.isPending ? "units.loading" : query ? "notes.none" : "notes.empty")}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        {notes.map((note) => (
          <button key={note.id} className="min-w-0 space-y-1 rounded-lg border bg-card p-4 text-left hover:bg-accent" onClick={() => select(note)}>
            <span className="block truncate text-sm font-semibold">{note.title || note.body.trim().split("\n")[0]}</span>
            <span className="line-clamp-2 break-words text-sm text-muted-foreground">{note.conditions || note.practice || note.body}</span>
            <span className="block truncate text-xs text-muted-foreground">{t("notes.self")} · {new Date(note.updatedAt).toLocaleString()} · v{note.revision}</span>
          </button>
        ))}
      </div>
      {list.hasNextPage && <Button size="sm" variant="outline" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>{t("notes.more")}</Button>}
      {selected && <NoteDialog note={selected} close={() => select(undefined)} />}
    </section>
  );
}

// Render a small Markdown subset using text nodes only. Never fetch embedded media.
function Markdown({ body }: { body: string }) {
  const blocks = [];
  let code: string[] | undefined;
  for (const [i, line] of body.split(/\r?\n/).entries()) {
    if (line.startsWith("```")) {
      if (code) blocks.push(<pre key={i} className="overflow-auto rounded bg-muted p-3">{code.join("\n")}</pre>);
      code = code ? undefined : [];
    } else if (code) code.push(line);
    else if (/^#{1,6} /.test(line)) blocks.push(<h3 key={i} className="text-base font-semibold">{line.replace(/^#+ /, "")}</h3>);
    else blocks.push(<div key={i} className="min-h-5">{line.replace(/^[-*] /, "• ").split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, j) =>
      j % 2 === 0 ? part : part.startsWith("`") ? <code key={j} className="bg-muted">{part.slice(1,-1)}</code> : <strong key={j}>{part.slice(2,-2)}</strong>
    )}</div>);
  }
  return <div className="select-text whitespace-pre-wrap break-words">{blocks}{code && <pre>{code.join("\n")}</pre>}</div>;
}

function ReadNote({ note }: { note: Note }) {
  const { t } = useLanguage();
  return (
    <div className="space-y-3 break-words rounded-lg border p-4">
      <p className="text-xs text-muted-foreground">{t("notes.self")} · {new Date(note.createdAt).toLocaleString()} · v{note.revision} · {new Date(note.updatedAt).toLocaleString()}</p>
      <Markdown body={note.body} />
      {fields.map((key) => note[key] && <p key={key} className="whitespace-pre-wrap"><b>{t(`notes.${key}`)} </b>{note[key]}</p>)}
      {!!note.tags.length && <p>{note.tags.join(" · ")}</p>}
      {note.materials.map((m,i) => <blockquote key={i} className="whitespace-pre-wrap border-l-2 pl-3"><b>{t(`notes.${m.kind}`)} · {m.source}</b>{"\n"}{m.text}</blockquote>)}
    </div>
  );
}

type EditorProps = { note?: Note; close: (saved: boolean) => void };

export function NoteDialog(props: EditorProps) {
  const { data, isPending } = useQuery({ queryKey: ["health"], queryFn: api.health });
  if (isPending) return null;
  return <NoteEditor {...props} dbPath={data?.dbPath} />;
}

function NoteEditor({ note, close, dbPath }: EditorProps & { dbPath?: string }) {
  const { t } = useLanguage();
  const client = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const local = useNoteDraft(dbPath, note);
  const { draft, setDraft, tags, setTags } = local;
  const [editing, setEditing] = useState(!note || local.recovered);
  const [confirming, setConfirming] = useState(false);
  const [conflict, setConflict] = useState<Note | undefined>(local.stale ? note : undefined);
  const history = useQuery({
    queryKey: ["notes", "history", note?.id],
    queryFn: () => api.noteHistory(note!.id),
    enabled: !!note && note.revision > 1,
  });
  const save = useMutation({
    mutationFn: (action: number | "save" | "copy") => {
      if (typeof action === "number") return api.restoreNote(note!, action);
      const values = tags === draft.tags.join(", ") ? draft.tags : tags.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      return api.saveNote({ ...draft, tags: values }, action === "copy" ? undefined : note);
    },
    onSuccess: () => { local.clear(); void client.invalidateQueries({ queryKey: ["notes"] }); close(true); },
    onError: (error) => {
      if (error instanceof PrismAPIError && error.status === 409) {
        setConflict(JSON.parse(error.message).detail);
        void client.invalidateQueries({ queryKey: ["notes"] });
      }
    },
  });
  function requestClose() {
    if (save.isPending) return;
    if (local.dirty) setConfirming(value => !value);
    else close(false);
  }
  function changeMaterial(index: number, patch: Partial<NoteMaterial>) {
    setDraft({ ...draft, materials: draft.materials.map((m, i) => i === index ? { ...m, ...patch } : m) });
  }
  const valid = draft.body.trim() && draft.materials.every(m => m.source.trim() && m.text.trim());
  return (
    <dialog ref={dialog} aria-labelledby="note-heading" onCancel={e => { e.preventDefault(); requestClose(); }}
      className="m-auto max-h-[90vh] w-[min(40rem,94vw)] overflow-auto rounded-xl border bg-card p-5 text-sm text-card-foreground shadow-xl backdrop:bg-foreground/30">
      <h2 id="note-heading" className="mb-4 text-base font-semibold">{t(note ? "notes.tab" : "notes.create")}</h2>
      {confirming ? <div className="space-y-4">
        <p>{t("notes.unsaved")}</p>
        <p className="text-sm text-muted-foreground">{t("notes.draftPrivacy")}</p>
        {local.unavailable && <p role="alert" className="text-destructive">{t("notes.unavailable")}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="destructive" onClick={() => { local.clear(); close(false); }}>{t("notes.discard")}</Button>
          <Button autoFocus variant="outline" onClick={() => setConfirming(false)}>{t("notes.continue")}</Button>
          <Button onClick={() => { if (local.keep()) close(false); }}>{t("notes.keep")}</Button>
        </div>
      </div> : <fieldset className="min-w-0 space-y-4" disabled={save.isPending}>
        <p className="text-xs text-muted-foreground">{t("notes.privacy")}</p>
        {editing && <p className="text-xs text-muted-foreground">{t("notes.draftPrivacy")}</p>}
        {editing && local.unavailable && <p role="alert" className="text-destructive">{t("notes.unavailable")}</p>}
        {local.recovered && <p role="status" className="text-sm">{t("notes.recovered")}</p>}
        {editing ? <>
          <label className="block">{t("notes.body")}
            <textarea autoFocus rows={8} maxLength={500000} className={input} value={draft.body}
              onChange={e => setDraft({ ...draft, body: e.target.value })} />
          </label>
          <details className="space-y-3">
            <summary className="cursor-pointer font-medium">{t("notes.optional")}</summary>
            {fields.map(key => <label key={key} className="block">{t(`notes.${key}`)}
              <textarea className={input} rows={key === "title" || key === "project" ? 1 : 2}
                maxLength={key === "title" ? 200 : undefined} value={draft[key]} onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
            </label>)}
            <label className="block">{t("notes.tags")}<input className={input} value={tags} onChange={e => setTags(e.target.value)} /></label>
            {draft.materials.map((m,i) => <div key={i} className="space-y-2 rounded-lg border p-3">
              <select className={input} aria-label={t("notes.kind")} value={m.kind} onChange={e => changeMaterial(i,{kind:e.target.value as NoteMaterial["kind"]})}>
                {["memo","task","conversation"].map(kind => <option key={kind} value={kind}>{t(`notes.${kind}`)}</option>)}
              </select>
              <label className="block">{t("notes.source")}<input maxLength={500} className={input} value={m.source} onChange={e => changeMaterial(i,{source:e.target.value})} /></label>
              <label className="block">{t("notes.text")}<textarea maxLength={100000} className={input} value={m.text} onChange={e => changeMaterial(i,{text:e.target.value})} /></label>
              <Button size="sm" variant="ghost" onClick={() => setDraft({...draft,materials:draft.materials.filter((_,j) => j !== i)})}>{t("notes.remove")}</Button>
            </div>)}
            <Button variant="outline" size="sm" onClick={() => setDraft({...draft,materials:[...draft.materials,{kind:"memo",source:"",text:""}]})}>{t("notes.add")}</Button>
          </details>
        </> : note && <>
          <ReadNote note={note} />
          {history.isError && <Button variant="outline" onClick={() => void history.refetch()}>{t("knowledge.retry")}</Button>}
          {history.data?.filter(old => old.revision < note.revision).map(old => (
            <details key={old.revision} className="space-y-2">
              <summary className="cursor-pointer">{t("notes.history")} · v{old.revision} · {new Date(old.updatedAt).toLocaleString()}</summary>
              <ReadNote note={old} />
              <Button size="sm" variant="outline" disabled={!!conflict} onClick={() => save.mutate(old.revision)}>{t("notes.restore")}</Button>
            </details>
          ))}
        </>}
        {conflict ? <div role="alert" className="space-y-2">
          <p>{t("notes.conflict")}</p><ReadNote note={conflict} />
        </div> : save.isError && <p role="alert" className="text-destructive">{t("notes.error")}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={requestClose}>{t("notes.close")}</Button>
          {editing ? <Button disabled={!valid} onClick={() => save.mutate(conflict ? "copy" : "save")}>{t(conflict ? "notes.copy" : "notes.save")}</Button>
            : !conflict && <Button onClick={() => setEditing(true)}>{t("notes.edit")}</Button>}
        </div>
      </fieldset>}
    </dialog>
  );
}
