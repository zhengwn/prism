import { useCallback, useEffect, useRef, useState } from "react";
import type { Note, NoteDraft } from "@/types";

export const noteFields = ["title", "project", "problem", "practice", "conditions", "result"] as const;
const empty: NoteDraft = {
  title: "", body: "", project: "", problem: "", practice: "", conditions: "", result: "",
  tags: [], materials: [], extensions: {},
};

interface Snapshot {
  draft: NoteDraft;
  tags: string; // Preserve unfinished separators and spaces until the user saves.
  revision: number;
  updatedAt: string;
}

function parseSnapshot(raw: string): Snapshot {
  const value = JSON.parse(raw);
  const d = value?.draft;
  if (!d || typeof d.body !== "string" || !noteFields.every(field => typeof d[field] === "string")
    || typeof value.tags !== "string" || !Number.isInteger(value.revision) || typeof value.updatedAt !== "string"
    || !Array.isArray(d.tags) || !d.tags.every((tag: unknown) => typeof tag === "string")
    || !Array.isArray(d.materials) || !d.materials.every((m: NoteDraft["materials"][number]) =>
      m && ["memo", "task", "conversation"].includes(m.kind) && typeof m.source === "string" && typeof m.text === "string")
    || !d.extensions || typeof d.extensions !== "object" || Array.isArray(d.extensions)) {
    throw new Error("Invalid note draft");
  }
  return value;
}

function read(key: string | null) {
  try {
    const raw = key ? localStorage.getItem(key) : null;
    return { raw, snapshot: raw ? parseSnapshot(raw) : null, unavailable: !key };
  } catch {
    // Never replace an unreadable draft on the next input.
    return { raw: null, snapshot: null, unavailable: true };
  }
}

export function useNoteDraft(dbPath: string | undefined, note?: Note) {
  // Freeze the storage scope and base revision for the lifetime of this editor.
  const [session] = useState(() => {
    const key = dbPath ? "prism.note-draft.v1:" + JSON.stringify([dbPath, note?.id ?? null]) : null;
    const saved = read(key);
    const original: NoteDraft = note ? {
      body: note.body, title: note.title, project: note.project, problem: note.problem,
      practice: note.practice, conditions: note.conditions, result: note.result,
      tags: note.tags, materials: note.materials, extensions: note.extensions,
    } : empty;
    const base = { revision: note?.revision ?? 0, updatedAt: note?.updatedAt ?? "" };
    const initial = { draft: original, tags: original.tags.join(", "), ...base };
    return { key, saved, initial: saved.snapshot ?? initial, baseline: JSON.stringify(initial) };
  });
  const { key, initial, saved, baseline } = session;
  const [draft, setDraft] = useState(initial.draft);
  const [tags, setTags] = useState(initial.tags);
  const last = useRef(saved.raw);
  const [unavailable, setUnavailable] = useState(saved.unavailable);
  const stale = !!note && (note.revision !== initial.revision || note.updatedAt !== initial.updatedAt);
  const current = JSON.stringify({ ...initial, draft, tags });
  const dirty = current !== baseline;

  const persist = useCallback((raw: string | null) => {
    if (!key || saved.unavailable) return false;
    try {
      // Another window may have edited the same draft since we opened it.
      if (localStorage.getItem(key) !== last.current) return false;
      if (raw !== last.current) {
        if (raw === null) localStorage.removeItem(key);
        else localStorage.setItem(key, raw);
        last.current = raw;
      }
      return true;
    } catch {
      return false;
    }
  }, [key, saved.unavailable]);

  useEffect(() => {
    setUnavailable(!persist(dirty ? current : null));
  }, [current, dirty, persist]);

  useEffect(() => {
    if (!dirty || !unavailable) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, unavailable]);

  function keep() {
    const ok = persist(current);
    setUnavailable(!ok);
    return ok;
  }
  return {
    draft, setDraft, tags, setTags, dirty, stale, recovered: !!saved.snapshot, unavailable,
    keep, clear: () => persist(null),
  };
}
