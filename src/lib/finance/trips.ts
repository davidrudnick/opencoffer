/**
 * Trips: household-wide labels like "2026-11 NYC". A transaction belongs to at
 * most one trip, whatever its category, so a trip's total covers the flights and
 * lodging plus the meals, outings and shopping along the way.
 *
 * Totals count money out minus money back (refunds net against the trip) and
 * leave out transfers and card payments.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { financialAccounts, transactions, trips } from "@/lib/db/schema";
import { categoryScopeId } from "@/lib/finance/taxonomy";
import { householdUserIds } from "@/lib/household";

export type TripCategoryTotal = { category: string; subcategory: string | null; spend: number; count: number };

export type TripSummary = {
  id: string;
  name: string;
  startDate: string | null;
  endDate: string | null;
  notes: string | null;
  count: number;
  /** Money out minus money back, transfers excluded. Positive = spent. */
  spend: number;
  firstDate: string | null;
  lastDate: string | null;
  byCategory: TripCategoryTotal[];
};

export type TripTransaction = {
  id: string;
  date: string;
  amount: number;
  name: string;
  merchant: string;
  category: string | null;
  subcategory: string | null;
  isTransfer: boolean;
  accountName: string | null;
  tripId: string | null;
  tripName: string | null;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const effCategory = sql<string | null>`coalesce(${transactions.overrideCategory}, ${transactions.aiCategory}, ${transactions.category})`;
const effSubcategory = sql<string | null>`case when ${transactions.overrideCategory} is not null then ${transactions.overrideSubcategory}
  else coalesce(${transactions.aiSubcategory}, ${transactions.subcategory}) end`;
const effTransfer = sql<boolean>`coalesce(${transactions.overrideIsTransfer}, ${transactions.isTransfer})`;

type TripInput = { name?: string; startDate?: string | null; endDate?: string | null; notes?: string | null };
type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

function cleanInput(input: TripInput): Result<{ values: Partial<typeof trips.$inferInsert> }> {
  const values: Partial<typeof trips.$inferInsert> = {};
  if (input.name !== undefined) {
    const name = input.name.trim().replace(/\s+/g, " ");
    if (!name) return { ok: false, error: "Give the trip a name, like “2026-11 NYC”." };
    if (name.length > 80) return { ok: false, error: "Keep the trip name to 80 characters." };
    values.name = name;
  }
  for (const key of ["startDate", "endDate"] as const) {
    const v = input[key];
    if (v === undefined) continue;
    if (v === null || v === "") values[key] = null;
    else if (!DATE_RE.test(v) || Number.isNaN(new Date(`${v}T00:00:00Z`).getTime())) return { ok: false, error: "Dates must be YYYY-MM-DD." };
    else values[key] = v;
  }
  if (values.startDate && values.endDate && values.endDate < values.startDate) {
    return { ok: false, error: "The trip ends before it starts." };
  }
  if (input.notes !== undefined) values.notes = input.notes?.trim() ? input.notes.trim().slice(0, 500) : null;
  return { ok: true, values };
}

async function nameTaken(scopeId: string, name: string, exceptId?: string): Promise<boolean> {
  const rows = await db
    .select({ id: trips.id })
    .from(trips)
    .where(and(eq(trips.scopeId, scopeId), sql`lower(${trips.name}) = lower(${name})`));
  return rows.some((r) => r.id !== exceptId);
}

/** Every trip with its spending total and category breakdown, newest first. */
export async function listTrips(userId: string): Promise<TripSummary[]> {
  const scopeId = await categoryScopeId(userId);
  const ids = await householdUserIds(userId);
  const rows = await db
    .select()
    .from(trips)
    .where(eq(trips.scopeId, scopeId));
  if (rows.length === 0) return [];
  const totals = await db
    .select({
      tripId: transactions.tripId,
      category: effCategory,
      subcategory: effSubcategory,
      count: sql<number>`count(*)::int`,
      spend: sql<string>`coalesce(sum(case when ${effTransfer} then 0 else -${transactions.amount} end), 0)`,
      firstDate: sql<string>`to_char(min(${transactions.date}), 'YYYY-MM-DD')`,
      lastDate: sql<string>`to_char(max(${transactions.date}), 'YYYY-MM-DD')`,
    })
    .from(transactions)
    .where(and(inArray(transactions.userId, ids), inArray(transactions.tripId, rows.map((r) => r.id))))
    .groupBy(transactions.tripId, effCategory, effSubcategory);
  const out = rows.map((t): TripSummary => {
    const mine = totals.filter((x) => x.tripId === t.id);
    const byCategory = mine
      .map((x) => ({ category: x.category ?? "Uncategorized", subcategory: x.subcategory, spend: Number(x.spend), count: x.count }))
      .sort((a, b) => b.spend - a.spend);
    const dates = mine.flatMap((x) => [x.firstDate, x.lastDate]).filter(Boolean).sort();
    return {
      id: t.id,
      name: t.name,
      startDate: t.startDate,
      endDate: t.endDate,
      notes: t.notes,
      count: mine.reduce((s, x) => s + x.count, 0),
      spend: round2(byCategory.reduce((s, x) => s + x.spend, 0)),
      firstDate: dates[0] ?? null,
      lastDate: dates[dates.length - 1] ?? null,
      byCategory,
    };
  });
  // Newest first: by start date, else first tagged charge, else name.
  return out.sort((a, b) => (b.startDate ?? b.firstDate ?? "").localeCompare(a.startDate ?? a.firstDate ?? "") || a.name.localeCompare(b.name));
}

export async function getTrip(userId: string, tripId: string): Promise<(TripSummary & { transactions: TripTransaction[] }) | null> {
  const all = await listTrips(userId);
  const trip = all.find((t) => t.id === tripId);
  if (!trip) return null;
  const ids = await householdUserIds(userId);
  const txs = await selectTransactions(and(inArray(transactions.userId, ids), eq(transactions.tripId, tripId)), 2000);
  return { ...trip, transactions: txs };
}

async function selectTransactions(where: ReturnType<typeof and>, limit: number): Promise<TripTransaction[]> {
  const rows = await db
    .select({
      id: transactions.id,
      date: transactions.date,
      amount: transactions.amount,
      name: transactions.name,
      merchant: sql<string>`coalesce(${transactions.overrideMerchant}, ${transactions.merchantName}, ${transactions.name})`,
      category: effCategory,
      subcategory: effSubcategory,
      isTransfer: effTransfer,
      accountName: financialAccounts.name,
      tripId: transactions.tripId,
      tripName: trips.name,
    })
    .from(transactions)
    .leftJoin(financialAccounts, eq(financialAccounts.id, transactions.accountId))
    .leftJoin(trips, eq(trips.id, transactions.tripId))
    .where(where)
    .orderBy(transactions.date, transactions.id)
    .limit(limit);
  return rows.map((r) => ({ ...r, date: r.date.toISOString().slice(0, 10), amount: Number(r.amount), isTransfer: Boolean(r.isTransfer) }));
}

/**
 * Transactions that might belong to a trip. With `search`, matches merchant,
 * description or notes across all dates (for flights booked months ahead);
 * otherwise everything dated from a day before the trip starts to a day after it
 * ends. Already-tagged rows come back too, with the trip they belong to.
 */
export async function tripCandidates(
  userId: string,
  tripId: string,
  opts: { search?: string | null; from?: string | null; to?: string | null } = {},
): Promise<Result<{ transactions: TripTransaction[]; window: { from: string | null; to: string | null } }>> {
  const scopeId = await categoryScopeId(userId);
  const [trip] = await db.select().from(trips).where(and(eq(trips.id, tripId), eq(trips.scopeId, scopeId)));
  if (!trip) return { ok: false, error: "Trip not found." };
  const ids = await householdUserIds(userId);
  const conds = [inArray(transactions.userId, ids)];
  const search = opts.search?.trim();
  let from = opts.from && DATE_RE.test(opts.from) ? opts.from : null;
  let to = opts.to && DATE_RE.test(opts.to) ? opts.to : null;
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conds.push(
      sql`(${transactions.name} ilike ${like} or ${transactions.merchantName} ilike ${like} or ${transactions.overrideMerchant} ilike ${like} or ${transactions.userNotes} ilike ${like})`,
    );
  } else if (!from && !to) {
    if (!trip.startDate && !trip.endDate) return { ok: true, transactions: [], window: { from: null, to: null } };
    from = shiftDay(trip.startDate ?? trip.endDate!, -1);
    to = shiftDay(trip.endDate ?? trip.startDate!, 1);
  }
  if (from) conds.push(sql`${transactions.date} >= ${`${from}T00:00:00.000Z`}::timestamp`);
  if (to) conds.push(sql`${transactions.date} <= ${`${to}T23:59:59.999Z`}::timestamp`);
  return { ok: true, transactions: await selectTransactions(and(...conds), 500), window: { from, to } };
}

export async function createTrip(userId: string, input: TripInput): Promise<Result<{ trip: { id: string; name: string } }>> {
  const scopeId = await categoryScopeId(userId);
  const cleaned = cleanInput({ ...input, name: input.name ?? "" });
  if (!cleaned.ok) return cleaned;
  const name = cleaned.values.name!;
  if (await nameTaken(scopeId, name)) return { ok: false, error: `There is already a trip called “${name}”.` };
  const [row] = await db
    .insert(trips)
    .values({ ...cleaned.values, scopeId, name })
    .returning({ id: trips.id, name: trips.name });
  return { ok: true, trip: row };
}

export async function updateTrip(userId: string, tripId: string, input: TripInput): Promise<Result<{ trip: { id: string; name: string } }>> {
  const scopeId = await categoryScopeId(userId);
  const cleaned = cleanInput(input);
  if (!cleaned.ok) return cleaned;
  const [current] = await db.select().from(trips).where(and(eq(trips.id, tripId), eq(trips.scopeId, scopeId)));
  if (!current) return { ok: false, error: "Trip not found." };
  const start = cleaned.values.startDate !== undefined ? cleaned.values.startDate : current.startDate;
  const end = cleaned.values.endDate !== undefined ? cleaned.values.endDate : current.endDate;
  if (start && end && end < start) return { ok: false, error: "The trip ends before it starts." };
  if (cleaned.values.name && (await nameTaken(scopeId, cleaned.values.name, tripId))) {
    return { ok: false, error: `There is already a trip called “${cleaned.values.name}”.` };
  }
  const [row] = await db
    .update(trips)
    .set({ ...cleaned.values, updatedAt: new Date() })
    .where(eq(trips.id, tripId))
    .returning({ id: trips.id, name: trips.name });
  return { ok: true, trip: row };
}

/** Delete a trip. Its transactions stay; they just lose the trip tag. */
export async function deleteTrip(userId: string, tripId: string): Promise<Result<{ untagged: number }>> {
  const scopeId = await categoryScopeId(userId);
  const [current] = await db.select({ id: trips.id }).from(trips).where(and(eq(trips.id, tripId), eq(trips.scopeId, scopeId)));
  if (!current) return { ok: false, error: "Trip not found." };
  const ids = await householdUserIds(userId);
  const untagged = await db
    .update(transactions)
    .set({ tripId: null })
    .where(and(inArray(transactions.userId, ids), eq(transactions.tripId, tripId)))
    .returning({ id: transactions.id });
  await db.delete(trips).where(eq(trips.id, tripId));
  return { ok: true, untagged: untagged.length };
}

/** Find a trip by id or (case-insensitive) name within the household. */
export async function resolveTrip(userId: string, idOrName: string): Promise<{ id: string; name: string } | null> {
  const scopeId = await categoryScopeId(userId);
  const v = idOrName.trim();
  const rows = await db
    .select({ id: trips.id, name: trips.name })
    .from(trips)
    .where(and(eq(trips.scopeId, scopeId), sql`(${trips.id}::text = ${v} or lower(${trips.name}) = lower(${v}))`));
  return rows[0] ?? null;
}

/**
 * Tag transactions with a trip (or clear the tag with tripId = null). Only the
 * household's own transactions change; unknown ids are ignored.
 */
export async function setTransactionsTrip(userId: string, tripId: string | null, transactionIds: string[]): Promise<Result<{ updated: number }>> {
  const unique = [...new Set(transactionIds)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (unique.length === 0) return { ok: false, error: "No transactions given." };
  if (tripId) {
    const scopeId = await categoryScopeId(userId);
    const [trip] = await db.select({ id: trips.id }).from(trips).where(and(eq(trips.id, tripId), eq(trips.scopeId, scopeId)));
    if (!trip) return { ok: false, error: "Trip not found." };
  }
  const ids = await householdUserIds(userId);
  const r = await db
    .update(transactions)
    .set({ tripId })
    .where(and(inArray(transactions.userId, ids), inArray(transactions.id, unique)))
    .returning({ id: transactions.id });
  return { ok: true, updated: r.length };
}

function shiftDay(d: string, days: number): string {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + days);
  return x.toISOString().slice(0, 10);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
