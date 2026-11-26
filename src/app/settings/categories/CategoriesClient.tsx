"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Check, GitMerge, Pencil, Plus, Trash2, X } from "lucide-react";
import { useToast } from "@/components/Toaster";
import { useConfirm } from "@/components/ConfirmDialog";
import { CATEGORY_KINDS, KIND_LABELS, type CategoryKind } from "@/lib/finance/categoryDefaults";

type Sub = { id: string; name: string; sortOrder: number };
type Node = { id: string; name: string; kind: CategoryKind; sortOrder: number; subcategories: Sub[] };
type Usage = { category: string; subcategory: string | null; count: number };

const KIND_HELP: Record<CategoryKind, string> = {
  spending: "Counts as living expenses.",
  saving: "Counts as money saved or invested, not spending.",
  income: "Counts as money coming in.",
  transfer: "Not counted anywhere: card payments, moves between your own accounts.",
};

async function call(url: string, method: string, body?: unknown) {
  const r = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await r.json().catch(() => ({}));
  return { ok: r.ok && json.ok !== false, json };
}

export function CategoriesClient({
  initialTree,
  initialUsage,
  initialAiOn,
}: {
  initialTree: Node[];
  initialUsage: Usage[];
  initialAiOn: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const [tree, setTree] = useState(initialTree);
  const [usage, setUsage] = useState(initialUsage);
  const [busy, setBusy] = useState(false);
  const [newCat, setNewCat] = useState({ name: "", kind: "spending" as CategoryKind });
  const [aiOn, setAiOn] = useState(initialAiOn);

  const toggleAi = async (on: boolean) => {
    setBusy(true);
    const { ok } = await call("/api/settings/categories/ai", "PUT", { aiCategorization: on });
    setBusy(false);
    if (!ok) {
      toast.error("Not saved", "Try again.");
      return;
    }
    setAiOn(on);
    toast.success(on ? "AI categorization on" : "AI categorization off");
  };

  const count = (c: string, s?: string | null) =>
    usage.filter((u) => u.category === c && (s === undefined || u.subcategory === s)).reduce((n, u) => n + u.count, 0);
  const unlisted = useMemo(() => {
    const names = new Set(tree.map((c) => c.name));
    const m = new Map<string, number>();
    for (const u of usage) if (!names.has(u.category)) m.set(u.category, (m.get(u.category) ?? 0) + u.count);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [tree, usage]);
  const targets = useMemo(
    () => tree.flatMap((c) => [{ category: c.name, subcategory: null as string | null }, ...c.subcategories.map((s) => ({ category: c.name, subcategory: s.name as string | null }))]),
    [tree],
  );

  const reload = async () => {
    const r = await fetch("/api/settings/categories");
    if (r.ok) {
      const j = await r.json();
      setTree(j.tree);
      setUsage(j.usage);
    }
    router.refresh();
  };

  const run = async (url: string, method: string, body?: unknown, done?: string) => {
    setBusy(true);
    try {
      const { ok, json } = await call(url, method, body);
      if (!ok) {
        toast.error("Not saved", json.error ?? "Something went wrong. Try again.");
        return false;
      }
      const moved = typeof json.updatedTransactions === "number" && json.updatedTransactions > 0
        ? ` ${json.updatedTransactions} transactions updated.` : "";
      toast.success(done ?? json.message ?? "Saved", moved.trim() || undefined);
      await reload();
      return true;
    } finally {
      setBusy(false);
    }
  };

  const move = async (ids: string[], index: number, delta: number) => {
    const next = [...ids];
    const j = index + delta;
    if (j < 0 || j >= next.length) return;
    [next[index], next[j]] = [next[j], next[index]];
    await run("/api/settings/categories/order", "PUT", { ids: next }, "Order saved");
  };

  const remove = async (id: string, label: string) => {
    const yes = await confirm({ title: `Remove ${label}?`, body: "Only unused entries can be removed. Merge one that's in use instead.", confirmLabel: "Remove" });
    if (yes) await run(`/api/settings/categories/${id}`, "DELETE");
  };

  return (
    <div className="space-y-6">
      <section className="card-elevated mfade mfade-1">
        <h2 className="title-l">How categories work</h2>
        <p className="body-m mt-1 max-w-[70ch] text-on-surface-variant">
          Every transaction gets a category and, where one fits, a subcategory from this list. The AI categorizer, your rules,
          budgets, charts and the MCP tools all use it. Each category has a kind that decides how it counts. Renaming or merging
          updates every transaction that uses it.
        </p>
        <ul className="body-s mt-3 grid gap-1 text-on-surface-variant md:grid-cols-2">
          {CATEGORY_KINDS.map((k) => (
            <li key={k}><span className="font-medium text-on-surface">{KIND_LABELS[k]}:</span> {KIND_HELP[k]}</li>
          ))}
        </ul>
      </section>

      <section className="card-elevated mfade mfade-1" id="automatic">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-[70ch]">
            <h2 className="title-l">Automatic categorization</h2>
            <p className="body-m mt-1 text-on-surface-variant">
              {aiOn
                ? "On: the AI categorizes payees you haven't categorized yet, and copies earlier picks for repeat payees."
                : "Off: the AI is never used. A new transaction from a payee you've categorized before gets your last category for that payee; anything else waits for you. Payees set to always need review are never filled in."}
            </p>
            <p className="body-s mt-2 text-on-surface-variant">
              Categories the AI assigned earlier stay as unreviewed placeholders until you change them.
            </p>
          </div>
          <label className="flex items-center gap-3" htmlFor="ai-toggle">
            <span className="body-m">Use AI</span>
            <input
              id="ai-toggle"
              type="checkbox"
              role="switch"
              aria-checked={aiOn}
              checked={aiOn}
              disabled={busy}
              onChange={(e) => toggleAi(e.target.checked)}
              className="h-5 w-5 accent-[hsl(var(--md-primary))]"
            />
          </label>
        </div>
      </section>

      {unlisted.length > 0 && (
        <section className="card-elevated mfade mfade-2" id="unlisted">
          <h2 className="title-l">Names not on the list</h2>
          <p className="body-m mt-1 text-on-surface-variant">
            These come from before the list existed or from your bank. Move each to a category so totals group correctly.
          </p>
          <div className="mt-4 divide-y divide-outline-variant/40">
            {unlisted.map(([name, n]) => (
              <UnlistedRow key={name} name={name} count={n} targets={targets} disabled={busy}
                onMove={(t) => run("/api/settings/categories", "PUT", { name, ...t })} />
            ))}
          </div>
        </section>
      )}

      <section className="card-elevated mfade mfade-2" id="categories">
        <h2 className="title-l">Your categories</h2>
        <div className="mt-4 space-y-4">
          {tree.map((c, ci) => (
            <div key={c.id} className="rounded-2xl border border-outline-variant/50 p-4" id={`cat-${c.id}`}>
              <div className="flex flex-wrap items-center gap-2">
                <EditableName value={c.name} disabled={busy} className="title-m"
                  onSave={(name) => run(`/api/settings/categories/${c.id}`, "PATCH", { name })} />
                <span className="body-s text-on-surface-variant">{count(c.name)} transactions</span>
                <div className="ml-auto flex flex-wrap items-center gap-1">
                  <label className="sr-only" htmlFor={`kind-${c.id}`}>How {c.name} counts</label>
                  <select id={`kind-${c.id}`} className="tf py-1 text-sm" value={c.kind} disabled={busy}
                    onChange={(e) => run(`/api/settings/categories/${c.id}`, "PATCH", { kind: e.target.value })}>
                    {CATEGORY_KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
                  </select>
                  <IconButton label="Move up" disabled={busy || ci === 0} onClick={() => move(tree.map((x) => x.id), ci, -1)}><ArrowUp size={16} /></IconButton>
                  <IconButton label="Move down" disabled={busy || ci === tree.length - 1} onClick={() => move(tree.map((x) => x.id), ci, 1)}><ArrowDown size={16} /></IconButton>
                  <MergeButton label={c.name} disabled={busy} targets={targets.filter((t) => t.category !== c.name)}
                    onMerge={(t) => run(`/api/settings/categories/${c.id}`, "PATCH", { mergeInto: t })} />
                  <IconButton label={`Remove ${c.name}`} disabled={busy} onClick={() => remove(c.id, c.name)} danger><Trash2 size={16} /></IconButton>
                </div>
              </div>
              {count(c.name, null) > 0 && (
                <p className="body-s mt-1 text-on-surface-variant">{count(c.name, null)} without a subcategory</p>
              )}
              <ul className="mt-3 space-y-1 border-l border-outline-variant/50 pl-4">
                {c.subcategories.map((s, si) => (
                  <li key={s.id} className="flex flex-wrap items-center gap-2" id={`sub-${s.id}`}>
                    <EditableName value={s.name} disabled={busy} className="body-m"
                      onSave={(name) => run(`/api/settings/categories/${s.id}`, "PATCH", { name })} />
                    <span className="body-s text-on-surface-variant">{count(c.name, s.name)}</span>
                    <div className="ml-auto flex items-center gap-1">
                      <IconButton label="Move up" disabled={busy || si === 0} onClick={() => move(c.subcategories.map((x) => x.id), si, -1)}><ArrowUp size={14} /></IconButton>
                      <IconButton label="Move down" disabled={busy || si === c.subcategories.length - 1} onClick={() => move(c.subcategories.map((x) => x.id), si, 1)}><ArrowDown size={14} /></IconButton>
                      <MergeButton label={`${c.name} › ${s.name}`} disabled={busy}
                        targets={targets.filter((t) => !(t.category === c.name && t.subcategory === s.name))}
                        onMerge={(t) => run(`/api/settings/categories/${s.id}`, "PATCH", { mergeInto: t })} />
                      <IconButton label={`Remove ${s.name}`} disabled={busy} onClick={() => remove(s.id, `${c.name} › ${s.name}`)} danger><Trash2 size={14} /></IconButton>
                    </div>
                  </li>
                ))}
                <li><AddInline placeholder={`Add a subcategory to ${c.name}`} disabled={busy}
                  onAdd={(name) => run("/api/settings/categories", "POST", { name, parent: c.id })} /></li>
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section className="card-elevated mfade mfade-3" id="add-category">
        <h2 className="title-l">Add a category</h2>
        <form className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-[1fr_220px_auto]"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!newCat.name.trim()) return;
            if (await run("/api/settings/categories", "POST", newCat)) setNewCat({ name: "", kind: "spending" });
          }}>
          <label className="sr-only" htmlFor="new-cat-name">Category name</label>
          <input id="new-cat-name" className="tf" placeholder="Category name" value={newCat.name}
            onChange={(e) => setNewCat({ ...newCat, name: e.target.value })} />
          <label className="sr-only" htmlFor="new-cat-kind">How it counts</label>
          <select id="new-cat-kind" className="tf" value={newCat.kind}
            onChange={(e) => setNewCat({ ...newCat, kind: e.target.value as CategoryKind })}>
            {CATEGORY_KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
          </select>
          <button type="submit" className="btn btn-filled" disabled={busy}><Plus size={18} strokeWidth={2} /> Add</button>
        </form>
      </section>
    </div>
  );
}

function IconButton({ label, onClick, disabled, danger, children }: {
  label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode;
}) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} disabled={disabled}
      className={`btn ${danger ? "btn-text-error" : "btn-text"} px-2 py-1 disabled:opacity-40`}>
      {children}
    </button>
  );
}

function EditableName({ value, onSave, disabled, className }: {
  value: string; onSave: (name: string) => Promise<boolean>; disabled?: boolean; className?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  if (!editing) {
    return (
      <span className={`inline-flex items-center gap-1 ${className ?? ""}`}>
        {value}
        <IconButton label={`Rename ${value}`} disabled={disabled} onClick={() => { setDraft(value); setEditing(true); }}>
          <Pencil size={13} />
        </IconButton>
      </span>
    );
  }
  return (
    <form className="inline-flex items-center gap-1"
      onSubmit={async (e) => { e.preventDefault(); if (await onSave(draft)) setEditing(false); }}>
      <label className="sr-only" htmlFor={`rename-${value}`}>New name for {value}</label>
      <input id={`rename-${value}`} className="tf py-1 text-sm" value={draft} autoFocus onChange={(e) => setDraft(e.target.value)} />
      <button type="submit" className="btn btn-text px-2 py-1" aria-label="Save name" disabled={disabled}><Check size={14} /></button>
      <button type="button" className="btn btn-text px-2 py-1" aria-label="Cancel" onClick={() => setEditing(false)}><X size={14} /></button>
    </form>
  );
}

function AddInline({ placeholder, onAdd, disabled }: { placeholder: string; onAdd: (name: string) => Promise<boolean>; disabled?: boolean }) {
  const [name, setName] = useState("");
  return (
    <form className="mt-1 flex items-center gap-1"
      onSubmit={async (e) => { e.preventDefault(); if (name.trim() && (await onAdd(name))) setName(""); }}>
      <label className="sr-only" htmlFor={`add-${placeholder}`}>{placeholder}</label>
      <input id={`add-${placeholder}`} className="tf py-1 text-sm" placeholder={placeholder} value={name} onChange={(e) => setName(e.target.value)} />
      <button type="submit" className="btn btn-text px-2 py-1" disabled={disabled || !name.trim()} aria-label="Add subcategory"><Plus size={14} /></button>
    </form>
  );
}

type Target = { category: string; subcategory: string | null };
const targetKey = (t: Target) => `${t.category}\u0000${t.subcategory ?? ""}`;
const targetLabel = (t: Target) => (t.subcategory ? `${t.category} › ${t.subcategory}` : t.category);

function TargetSelect({ id, targets, value, onChange }: { id: string; targets: Target[]; value: string; onChange: (v: string) => void }) {
  return (
    <select id={id} className="tf py-1 text-sm" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose where they go…</option>
      {targets.map((t) => <option key={targetKey(t)} value={targetKey(t)}>{targetLabel(t)}</option>)}
    </select>
  );
}

function MergeButton({ label, targets, onMerge, disabled }: {
  label: string; targets: Target[]; onMerge: (t: Target) => Promise<boolean>; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  if (!open) {
    return <IconButton label={`Merge ${label} into another`} disabled={disabled} onClick={() => setOpen(true)}><GitMerge size={15} /></IconButton>;
  }
  const t = targets.find((x) => targetKey(x) === choice);
  return (
    <span className="inline-flex items-center gap-1">
      <label className="sr-only" htmlFor={`merge-${label}`}>Merge {label} into</label>
      <TargetSelect id={`merge-${label}`} targets={targets} value={choice} onChange={setChoice} />
      <button type="button" className="btn btn-tonal px-2 py-1 text-sm" disabled={!t || disabled}
        onClick={async () => { if (t && (await onMerge(t))) { setOpen(false); setChoice(""); } }}>Merge</button>
      <button type="button" className="btn btn-text px-2 py-1" aria-label="Cancel" onClick={() => setOpen(false)}><X size={14} /></button>
    </span>
  );
}

function UnlistedRow({ name, count, targets, onMove, disabled }: {
  name: string; count: number; targets: Target[]; onMove: (t: Target) => Promise<boolean>; disabled?: boolean;
}) {
  const [choice, setChoice] = useState("");
  const t = targets.find((x) => targetKey(x) === choice);
  return (
    <div className="flex flex-wrap items-center gap-2 py-2">
      <span className="body-m">{name}</span>
      <span className="body-s text-on-surface-variant">{count} transactions</span>
      <span className="ml-auto inline-flex items-center gap-1">
        <label className="sr-only" htmlFor={`move-${name}`}>Move {name} to</label>
        <TargetSelect id={`move-${name}`} targets={targets} value={choice} onChange={setChoice} />
        <button type="button" className="btn btn-tonal px-2 py-1 text-sm" disabled={!t || disabled}
          onClick={async () => { if (t && (await onMove(t))) setChoice(""); }}>Move</button>
      </span>
    </div>
  );
}
