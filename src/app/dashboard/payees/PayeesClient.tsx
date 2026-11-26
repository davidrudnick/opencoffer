"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ExternalLink, Pencil, X } from "lucide-react";
import { Amount } from "@/components/Amount";
import { useToast } from "@/components/Toaster";
import { useConfirm } from "@/components/ConfirmDialog";
import type { PayeeRow } from "@/lib/finance/payees";

type CategoryOption = { name: string; kind: string; subcategories: string[] };
type Show = "attention" | "done" | "review" | "all";

const SHOW_LABELS: Record<Show, string> = {
  attention: "Needs attention",
  review: "Always review",
  done: "Done",
  all: "All",
};

const PAGE = 50;

export function PayeesClient({
  initial,
  defaultSince,
  categories,
}: {
  initial: { total: number; payees: PayeeRow[] };
  defaultSince: string;
  categories: CategoryOption[];
}) {
  const [show, setShow] = useState<Show>("attention");
  const [since, setSince] = useState(defaultSince);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState(initial.payees);
  const [total, setTotal] = useState(initial.total);
  const [loading, setLoading] = useState(false);
  const first = useRef(true);

  const load = async (offset: number) => {
    setLoading(true);
    const qs = new URLSearchParams({ show, limit: String(PAGE), offset: String(offset) });
    if (since) qs.set("since", since);
    if (query.trim()) qs.set("q", query.trim());
    const r = await fetch(`/api/payees?${qs}`);
    setLoading(false);
    if (!r.ok) return;
    const j = (await r.json()) as { total: number; payees: PayeeRow[] };
    setTotal(j.total);
    setRows((prev) => (offset === 0 ? j.payees : [...prev, ...j.payees]));
  };

  // Reload when filters change (debounced for typing); the first render uses server data.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const t = setTimeout(() => load(0), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, since, query]);

  const updateRow = (key: string, patch: Partial<PayeeRow> | null) =>
    setRows((rs) => (patch === null ? rs.filter((r) => r.key !== key) : rs.map((r) => (r.key === key ? { ...r, ...patch } : r))));

  return (
    <div className="space-y-4">
      <section className="card-elevated mfade mfade-1" id="payee-filters">
        <p className="body-m max-w-[75ch] text-on-surface-variant">
          Pick a category for a payee and apply it to all of its transactions. It becomes your choice, and new transactions from
          that payee get it too. For payees whose category varies, like Amazon or Zelle to different people, turn on{" "}
          <span className="font-medium text-on-surface">Always review</span> and categorize their transactions one at a time.
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label="Which payees" className="flex flex-wrap gap-1">
            {(Object.keys(SHOW_LABELS) as Show[]).map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={show === k}
                onClick={() => setShow(k)}
                className={`btn ${show === k ? "btn-tonal" : "btn-text"} px-3 py-1.5 text-sm`}
              >
                {SHOW_LABELS[k]}
              </button>
            ))}
          </div>
          <label className="sr-only" htmlFor="payee-since">Period</label>
          <select id="payee-since" className="tf w-auto py-1.5 text-sm" value={since} onChange={(e) => setSince(e.target.value)}>
            <option value={defaultSince}>Since Jan 2025</option>
            <option value="">All time</option>
          </select>
          <label className="sr-only" htmlFor="payee-search">Search payees</label>
          <input
            id="payee-search"
            className="tf min-w-0 flex-1 py-1.5 text-sm"
            placeholder="Search payees or notes"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <p className="body-s mt-3 text-on-surface-variant" aria-live="polite">
          {loading ? "Loading…" : `${total.toLocaleString()} payee${total === 1 ? "" : "s"}`}
        </p>
      </section>

      <ul className="space-y-3" id="payee-list">
        {rows.map((p) => (
          <PayeeCard key={p.key} payee={p} categories={categories} show={show} onChange={updateRow} />
        ))}
        {rows.length === 0 && !loading && (
          <li className="card-elevated body-m py-10 text-center text-on-surface-variant">
            {show === "attention" ? "Nothing needs attention here. Every payee in this view has your categories." : "No payees match."}
          </li>
        )}
      </ul>
      {rows.length < total && (
        <div className="flex justify-center">
          <button type="button" className="btn btn-tonal" disabled={loading} onClick={() => load(rows.length)}>
            Show more
          </button>
        </div>
      )}
    </div>
  );
}

function PayeeCard({
  payee,
  categories,
  show,
  onChange,
}: {
  payee: PayeeRow;
  categories: CategoryOption[];
  show: Show;
  onChange: (key: string, patch: Partial<PayeeRow> | null) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const top = payee.categories[0];
  const known = (c: string | null) => (c && categories.some((x) => x.name === c) ? c : "");
  const [cat, setCat] = useState(known(top?.category ?? null));
  const [sub, setSub] = useState(known(top?.category ?? null) ? top?.subcategory ?? "" : "");
  const [busy, setBusy] = useState(false);
  const current = categories.find((c) => c.name === cat);
  const mixed = payee.categories.length > 1;
  const idBase = `payee-${payee.key.replace(/[^a-z0-9]+/g, "-").slice(0, 60)}`;

  const apply = async () => {
    if (!cat) return;
    if (payee.manual > 0 && mixed) {
      const yes = await confirm({
        title: `Set all ${payee.count} transactions?`,
        body: `${payee.manual} of them already have a category you set, and this payee has more than one category. All of them will become ${cat}${sub ? ` › ${sub}` : ""}.`,
        confirmLabel: "Set all",
      });
      if (!yes) return;
    }
    setBusy(true);
    const r = await fetch("/api/payees/categorize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payeeKey: payee.key, category: cat, subcategory: sub || null }),
    });
    setBusy(false);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      toast.error("Not saved", j.error ?? "Try again.");
      return;
    }
    toast.success(`${payee.name}: ${j.category}${j.subcategory ? ` › ${j.subcategory}` : ""}`, `${j.updated} transactions set.`);
    const done = { manual: payee.count, unreviewed: 0, needs: 0, lastChoice: 0, categories: [{ category: j.category, subcategory: j.subcategory, count: payee.count }] };
    onChange(payee.key, show === "attention" ? null : done);
  };

  const toggleReview = async (on: boolean) => {
    setBusy(true);
    const r = await fetch("/api/payees/review", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payeeKey: payee.key, alwaysReview: on }),
    });
    setBusy(false);
    if (!r.ok) {
      toast.error("Not saved", "Try again.");
      return;
    }
    const leaves = (show === "attention" && on) || (show === "review" && !on);
    onChange(payee.key, leaves ? null : { alwaysReview: on });
    if (on) toast.success(`${payee.name} always needs review`, "Its new transactions will wait for you.");
  };

  return (
    <li className="card-elevated" id={idBase}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="title-m truncate text-on-surface" title={payee.name}>{payee.name}</h2>
          <div className="body-s mt-0.5 text-on-surface-variant">
            {payee.count} transaction{payee.count === 1 ? "" : "s"} · {payee.firstDate === payee.lastDate ? payee.firstDate : `${payee.firstDate} to ${payee.lastDate}`}
          </div>
          <NoteField payee={payee} onSaved={(note) => onChange(payee.key, { note })} />
        </div>
        <div className="shrink-0 text-right">
          {payee.outflow > 0 && (
            <div className="title-m font-mono tabular-nums text-on-surface">
              <Amount value={-payee.outflow} signed />
            </div>
          )}
          {payee.inflow > 0 && (
            <div className="body-m font-mono tabular-nums text-success">
              <Amount value={payee.inflow} signed />
            </div>
          )}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Current categories">
        {payee.categories.slice(0, 4).map((c) => (
          <span key={`${c.category}|${c.subcategory}`} className={`badge ${c.category ? "badge-primary" : "badge-error"}`}>
            {c.category ? `${c.category}${c.subcategory ? ` › ${c.subcategory}` : ""}` : "No category"} · {c.count}
          </span>
        ))}
        {payee.categories.length > 4 && <span className="badge">+{payee.categories.length - 4} more</span>}
        {payee.unreviewed > 0 && <span className="badge">{payee.unreviewed} unreviewed</span>}
        {payee.needs > 0 && <span className="badge badge-error">{payee.needs} need a category</span>}
        {payee.lastChoice > 0 && <span className="badge">{payee.lastChoice} from last choice</span>}
        {payee.alwaysReview && <span className="badge">always review</span>}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <label className="block" htmlFor={`${idBase}-cat`}>
          <span className="eyebrow">Category</span>
          <select id={`${idBase}-cat`} className="tf" value={cat} disabled={busy}
            onChange={(e) => { setCat(e.target.value); setSub(""); }}>
            <option value="">Choose a category</option>
            {categories.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
          </select>
        </label>
        <label className="block" htmlFor={`${idBase}-sub`}>
          <span className="eyebrow">Subcategory</span>
          <select id={`${idBase}-sub`} className="tf" value={sub} disabled={busy || !current || current.subcategories.length === 0}
            onChange={(e) => setSub(e.target.value)}>
            <option value="">None</option>
            {current?.subcategories.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <button type="button" className="btn btn-filled" disabled={busy || !cat} onClick={apply}>
          Apply to all {payee.count}
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2" htmlFor={`${idBase}-review`}>
          <input id={`${idBase}-review`} type="checkbox" checked={payee.alwaysReview} disabled={busy}
            onChange={(e) => toggleReview(e.target.checked)} className="h-5 w-5 accent-[hsl(var(--md-primary))]" />
          <span className="body-m">Always review</span>
          <span className="body-s text-on-surface-variant">(category varies; categorize each transaction)</span>
        </label>
        <Link href={`/dashboard/transactions?q=${encodeURIComponent(payee.name)}`} className="btn btn-text px-2 py-1 text-sm">
          See transactions <ExternalLink size={14} />
        </Link>
      </div>
    </li>
  );
}

function NoteField({ payee, onSaved }: { payee: PayeeRow; onSaved: (note: string | null) => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(payee.note ?? "");
  const id = `note-${payee.key.replace(/[^a-z0-9]+/g, "-").slice(0, 60)}`;
  if (!editing) {
    return (
      <button type="button" className="body-s mt-1 inline-flex items-center gap-1 text-left text-on-surface-variant hover:text-on-surface"
        onClick={() => { setDraft(payee.note ?? ""); setEditing(true); }}>
        {payee.note ? <span className="italic">{payee.note}</span> : <span>Add a note about this payee</span>}
        <Pencil size={12} />
      </button>
    );
  }
  return (
    <form className="mt-1 flex items-center gap-1"
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await fetch("/api/payees/note", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ payeeKey: payee.key, note: draft.trim() || null }),
        });
        if (!r.ok) { toast.error("Note not saved", "Try again."); return; }
        onSaved(draft.trim() || null);
        setEditing(false);
      }}>
      <label className="sr-only" htmlFor={id}>Note about {payee.name}</label>
      <input id={id} className="tf py-1 text-sm" autoFocus maxLength={500} value={draft}
        placeholder="e.g. kids' piano teacher" onChange={(e) => setDraft(e.target.value)} />
      <button type="submit" className="btn btn-text px-2 py-1" aria-label="Save note"><Check size={14} /></button>
      <button type="button" className="btn btn-text px-2 py-1" aria-label="Cancel" onClick={() => setEditing(false)}><X size={14} /></button>
    </form>
  );
}
