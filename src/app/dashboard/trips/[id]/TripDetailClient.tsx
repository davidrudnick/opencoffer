"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, ExternalLink, Search, Trash2 } from "lucide-react";
import { Amount } from "@/components/Amount";
import { useToast } from "@/components/Toaster";
import { useConfirm } from "@/components/ConfirmDialog";
import type { TripSummary, TripTransaction } from "@/lib/finance/trips";
import { dateRange } from "../TripsClient";

type Trip = TripSummary & { transactions: TripTransaction[] };

export function TripDetailClient({ trip }: { trip: Trip }) {
  const router = useRouter();
  const toast = useToast();
  const confirm = useConfirm();
  const [name, setName] = useState(trip.name);
  const [startDate, setStartDate] = useState(trip.startDate ?? "");
  const [endDate, setEndDate] = useState(trip.endDate ?? "");
  const [notes, setNotes] = useState(trip.notes ?? "");
  const [saving, setSaving] = useState(false);
  const dirty = name !== trip.name || startDate !== (trip.startDate ?? "") || endDate !== (trip.endDate ?? "") || notes !== (trip.notes ?? "");

  const save = async () => {
    setSaving(true);
    const r = await fetch(`/api/trips/${trip.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, startDate: startDate || null, endDate: endDate || null, notes: notes || null }),
    });
    setSaving(false);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      toast.error("Not saved", j.error ?? "Try again.");
      return;
    }
    toast.success("Trip saved");
    router.refresh();
  };

  const remove = async () => {
    const yes = await confirm({
      title: `Delete “${trip.name}”?`,
      body: `Its ${trip.count} charge${trip.count === 1 ? "" : "s"} stay as they are and just lose the trip tag.`,
      confirmLabel: "Delete trip",
    });
    if (!yes) return;
    const r = await fetch(`/api/trips/${trip.id}`, { method: "DELETE" });
    if (!r.ok) {
      toast.error("Not deleted", "Try again.");
      return;
    }
    router.push("/dashboard/trips");
    router.refresh();
  };

  const tag = async (tripId: string | null, ids: string[]) => {
    if (ids.length === 0) return false;
    const r = await fetch("/api/trips/tag", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tripId, transactionIds: ids }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      toast.error("Not saved", j.error ?? "Try again.");
      return false;
    }
    toast.success(tripId ? `Added ${j.updated} to ${trip.name}` : `Removed ${j.updated} from ${trip.name}`);
    router.refresh();
    return true;
  };

  return (
    <div className="space-y-4">
      <Link href="/dashboard/trips" className="btn btn-text -ml-3">
        <ArrowLeft size={16} strokeWidth={2} />
        All trips
      </Link>

      <section className="card-elevated">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="eyebrow">Trip total</div>
            <div className="display-s font-mono tabular-nums text-on-surface">
              <Amount value={trip.spend} />
            </div>
            <div className="body-s mt-1 text-on-surface-variant">
              {trip.count} charge{trip.count === 1 ? "" : "s"}
              {trip.firstDate && ` · ${dateRange(trip.firstDate, trip.lastDate)}`} · money out minus refunds, transfers left out
            </div>
          </div>
          <Link href={`/dashboard/transactions?trip=${trip.id}`} className="btn btn-outlined">
            <ExternalLink size={16} strokeWidth={2} />
            View in Transactions
          </Link>
        </div>
        {trip.byCategory.length > 0 && (
          <table className="mt-4 w-full text-sm">
            <tbody>
              {trip.byCategory.map((c) => (
                <tr key={`${c.category}›${c.subcategory ?? ""}`} className="border-t border-outline-variant">
                  <td className="py-1.5 pr-3 text-on-surface">
                    {c.category}
                    {c.subcategory ? <span className="text-on-surface-variant"> › {c.subcategory}</span> : null}
                  </td>
                  <td className="py-1.5 pr-3 text-right text-on-surface-variant">{c.count}</td>
                  <td className="py-1.5 text-right font-mono tabular-nums">
                    <Amount value={c.spend} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card-elevated">
        <h2 className="title-m">Details</h2>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="block min-w-[14rem] flex-1">
            <span className="eyebrow">Name</span>
            <input className="tf" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
          </label>
          <label className="block w-full sm:w-[10.5rem]">
            <span className="eyebrow">Starts</span>
            <input type="date" className="tf" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </label>
          <label className="block w-full sm:w-[10.5rem]">
            <span className="eyebrow">Ends</span>
            <input type="date" className="tf" value={endDate} min={startDate || undefined} onChange={(e) => setEndDate(e.target.value)} />
          </label>
        </div>
        <label className="mt-3 block">
          <span className="eyebrow">Notes</span>
          <textarea className="tf" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </label>
        <div className="mt-3 flex flex-wrap justify-between gap-2">
          <button type="button" onClick={remove} className="btn btn-text text-error">
            <Trash2 size={16} strokeWidth={2} />
            Delete trip
          </button>
          <button type="button" onClick={save} disabled={!dirty || saving || !name.trim()} className="btn btn-filled">
            Save
          </button>
        </div>
      </section>

      <TaggedList trip={trip} onUntag={(ids) => tag(null, ids)} />
      <Suggestions trip={trip} onTag={(ids) => tag(trip.id, ids)} />
    </div>
  );
}

function TaggedList({ trip, onUntag }: { trip: Trip; onUntag: (ids: string[]) => Promise<boolean> }) {
  const [sel, setSel] = useState<Set<string>>(new Set());
  return (
    <section className="card-elevated">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="title-m">On this trip</h2>
        <button
          type="button"
          className="btn btn-outlined"
          disabled={sel.size === 0}
          onClick={async () => (await onUntag([...sel])) && setSel(new Set())}
        >
          Remove {sel.size || ""} from trip
        </button>
      </div>
      {trip.transactions.length === 0 ? (
        <p className="body-m mt-3 text-on-surface-variant">Nothing tagged yet. Pick charges from the suggestions below.</p>
      ) : (
        <TxTable rows={trip.transactions} selected={sel} onToggle={(id) => setSel(toggle(sel, id))} />
      )}
    </section>
  );
}

function Suggestions({ trip, onTag }: { trip: Trip; onTag: (ids: string[]) => Promise<boolean> }) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<TripTransaction[] | null>(null);
  const [windowLabel, setWindowLabel] = useState<string | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const hasDates = Boolean(trip.startDate || trip.endDate);

  useEffect(() => {
    if (!query.trim() && !hasDates) {
      setRows(null);
      return;
    }
    const t = setTimeout(async () => {
      setLoading(true);
      const qs = new URLSearchParams();
      if (query.trim()) qs.set("q", query.trim());
      const r = await fetch(`/api/trips/${trip.id}/candidates?${qs}`);
      setLoading(false);
      if (!r.ok) return;
      const j = (await r.json()) as { transactions: TripTransaction[]; window: { from: string | null; to: string | null } };
      setRows(j.transactions.filter((x) => x.tripId !== trip.id));
      setWindowLabel(query.trim() ? null : dateRange(j.window.from, j.window.to));
      setSel(new Set());
    }, query ? 300 : 0);
    return () => clearTimeout(t);
  }, [query, hasDates, trip.id, trip.startDate, trip.endDate, trip.count]);

  const untagged = rows?.filter((x) => !x.tripId && !x.isTransfer) ?? [];

  return (
    <section className="card-elevated">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="title-m">Add charges</h2>
          <p className="body-s text-on-surface-variant">
            {query.trim()
              ? "Search results from any date — useful for flights and hotels booked ahead."
              : hasDates
                ? `Charges from ${windowLabel ?? "the trip's dates"} (a day either side) that aren't on this trip.`
                : "Add start and end dates above to see that week's charges here, or search for a charge."}
          </p>
        </div>
        <div className="flex gap-2">
          {untagged.length > 0 && sel.size === 0 && (
            <button type="button" className="btn btn-text" onClick={() => setSel(new Set(untagged.map((x) => x.id)))}>
              Select all untagged
            </button>
          )}
          <button
            type="button"
            className="btn btn-filled"
            disabled={sel.size === 0}
            onClick={async () => (await onTag([...sel])) && setSel(new Set())}
          >
            Add {sel.size || ""} to trip
          </button>
        </div>
      </div>
      <div className="relative mt-3">
        <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-on-surface-variant" />
        <input
          className="tf pl-9"
          placeholder="Search merchant, description or note across all dates"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search for charges to add"
        />
      </div>
      {loading && <p className="body-s mt-3 text-on-surface-variant">Loading…</p>}
      {rows && rows.length === 0 && !loading && <p className="body-m mt-3 text-on-surface-variant">No other charges found.</p>}
      {rows && rows.length > 0 && <TxTable rows={rows} selected={sel} onToggle={(id) => setSel(toggle(sel, id))} showTrip />}
    </section>
  );
}

function TxTable({
  rows,
  selected,
  onToggle,
  showTrip = false,
}: {
  rows: TripTransaction[];
  selected: Set<string>;
  onToggle: (id: string) => void;
  showTrip?: boolean;
}) {
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-sm">
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={`border-t border-outline-variant ${r.isTransfer ? "opacity-60" : ""}`}>
              <td className="w-8 py-1.5">
                <input
                  type="checkbox"
                  checked={selected.has(r.id)}
                  onChange={() => onToggle(r.id)}
                  aria-label={`Select ${r.merchant} on ${r.date}`}
                  className="h-4 w-4 accent-[hsl(var(--md-primary))]"
                />
              </td>
              <td className="whitespace-nowrap py-1.5 pr-3 font-mono text-on-surface-variant">{r.date}</td>
              <td className="py-1.5 pr-3">
                <div className="max-w-[40ch] truncate text-on-surface">{r.merchant}</div>
                <div className="body-s text-on-surface-variant">
                  {r.category ?? "Uncategorized"}
                  {r.subcategory ? ` › ${r.subcategory}` : ""}
                  {r.accountName ? ` · ${r.accountName}` : ""}
                  {r.isTransfer && <span className="badge ml-2">transfer</span>}
                  {showTrip && r.tripName && <span className="badge ml-2">on {r.tripName}</span>}
                </div>
              </td>
              <td className="whitespace-nowrap py-1.5 text-right font-mono tabular-nums">
                <Amount value={r.amount} signed />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function toggle(set: Set<string>, id: string): Set<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}
