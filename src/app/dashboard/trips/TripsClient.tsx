"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Amount } from "@/components/Amount";
import { useToast } from "@/components/Toaster";
import type { TripSummary } from "@/lib/finance/trips";

export function TripsClient({ initial }: { initial: TripSummary[] }) {
  const router = useRouter();
  const toast = useToast();
  const [name, setName] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [busy, setBusy] = useState(false);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    const r = await fetch("/api/trips", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, startDate: startDate || null, endDate: endDate || null }),
    });
    setBusy(false);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      toast.error("Trip not added", j.error ?? "Try again.");
      return;
    }
    router.push(`/dashboard/trips/${j.trip.id}`);
  };

  const total = initial.reduce((s, t) => s + t.spend, 0);

  return (
    <div className="space-y-4">
      <section className="card-elevated mfade mfade-1">
        <h2 className="title-m">New trip</h2>
        <p className="body-s mt-1 max-w-[75ch] text-on-surface-variant">
          Name it so it sorts, like <span className="font-medium text-on-surface">2026-11 NYC</span>. The dates are optional; with
          them, the trip&apos;s page lists the charges from those days so you can tag them in one step.
        </p>
        <form onSubmit={create} className="mt-4 flex flex-wrap items-end gap-3">
          <label className="block min-w-[14rem] flex-1">
            <span className="eyebrow">Name</span>
            <input className="tf" value={name} onChange={(e) => setName(e.target.value)} placeholder="2026-11 NYC" maxLength={80} />
          </label>
          <label className="block w-full sm:w-[10.5rem]">
            <span className="eyebrow">Starts</span>
            <input type="date" className="tf" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </label>
          <label className="block w-full sm:w-[10.5rem]">
            <span className="eyebrow">Ends</span>
            <input type="date" className="tf" value={endDate} min={startDate || undefined} onChange={(e) => setEndDate(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-filled" disabled={busy || !name.trim()}>
            <Plus size={16} strokeWidth={2} />
            Add trip
          </button>
        </form>
      </section>

      {initial.length === 0 ? (
        <div className="card-elevated body-m py-10 text-center text-on-surface-variant">No trips yet.</div>
      ) : (
        <>
          <p className="body-s text-on-surface-variant">
            {initial.length} trip{initial.length === 1 ? "" : "s"} · <Amount value={total} /> in all. Totals are money out minus refunds;
            transfers and card payments are left out.
          </p>
          <ul className="space-y-3">
            {initial.map((t) => (
              <li key={t.id} className="card-elevated">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <Link href={`/dashboard/trips/${t.id}`} className="title-m text-on-surface hover:underline">
                      {t.name}
                    </Link>
                    <div className="body-s mt-1 text-on-surface-variant">
                      {dateRange(t.startDate, t.endDate) ?? "No dates"} · {t.count} charge{t.count === 1 ? "" : "s"}
                    </div>
                  </div>
                  <div className="title-m font-mono tabular-nums text-on-surface">
                    <Amount value={t.spend} />
                  </div>
                </div>
                {t.byCategory.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {topCategories(t).map((c) => (
                      <span key={c.category} className="badge">
                        {c.category} <Amount value={c.spend} className="ml-1" />
                      </span>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Spend by top-level category, biggest first. */
function topCategories(t: TripSummary) {
  const m = new Map<string, number>();
  for (const c of t.byCategory) m.set(c.category, (m.get(c.category) ?? 0) + c.spend);
  return [...m.entries()].map(([category, spend]) => ({ category, spend })).filter((c) => Math.abs(c.spend) >= 0.005).sort((a, b) => b.spend - a.spend);
}

export function dateRange(start: string | null, end: string | null): string | null {
  const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  if (start && end) return start === end ? fmt(start) : `${fmt(start)} – ${fmt(end)}`;
  if (start) return `From ${fmt(start)}`;
  if (end) return `Until ${fmt(end)}`;
  return null;
}
