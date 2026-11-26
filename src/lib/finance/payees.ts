/**
 * Payees, as the categorizer sees them: the lowercased merchant name, else the
 * transaction's description. Per-payee settings (always_review) are shared by
 * the household.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { payeeSettings, transactions, users } from "@/lib/db/schema";
import { categoryScopeId, getTaxonomy, resolveCategory } from "@/lib/finance/taxonomy";
import { householdUserIds } from "@/lib/household";

/** The payee key for a transaction (same rule as payeeKeySQL). */
export function payeeKey(t: { merchantName?: string | null; name: string }): string {
  return (t.merchantName ?? t.name).toLowerCase();
}

/** SQL twin of payeeKey. */
export function payeeKeySQL() {
  return sql<string>`lower(coalesce(${transactions.merchantName}, ${transactions.name}))`;
}

/** Payee keys whose new transactions always wait for a manual category. */
export async function alwaysReviewKeys(userId: string): Promise<Set<string>> {
  const scopeId = await categoryScopeId(userId);
  const rows = await db
    .select({ key: payeeSettings.payeeKey })
    .from(payeeSettings)
    .where(and(eq(payeeSettings.scopeId, scopeId), eq(payeeSettings.alwaysReview, true)));
  return new Set(rows.map((r) => r.key));
}

export async function setAlwaysReview(userId: string, key: string, alwaysReview: boolean): Promise<void> {
  const scopeId = await categoryScopeId(userId);
  const payee = key.trim().toLowerCase();
  if (!payee) return;
  await db
    .insert(payeeSettings)
    .values({ scopeId, payeeKey: payee, alwaysReview })
    .onConflictDoUpdate({
      target: [payeeSettings.scopeId, payeeSettings.payeeKey],
      set: { alwaysReview, updatedAt: new Date() },
    });
}

/** Whether the AI may categorize this user's transactions. */
export async function aiCategorizationEnabled(userId: string): Promise<boolean> {
  const [u] = await db.select({ on: users.aiCategorization }).from(users).where(eq(users.id, userId)).limit(1);
  return u?.on ?? true;
}

export async function setAiCategorization(userId: string, on: boolean): Promise<void> {
  await db.update(users).set({ aiCategorization: on }).where(eq(users.id, userId));
}

/* ------------------------------------------------------------------------- */
/* Payee review                                                               */
/* ------------------------------------------------------------------------- */

export type PayeeCategoryCount = { category: string | null; subcategory: string | null; count: number };
export type PayeeRow = {
  key: string;
  name: string;
  count: number;
  outflow: number;
  inflow: number;
  firstDate: string;
  lastDate: string;
  manual: number;
  unreviewed: number;
  lastChoice: number;
  needs: number;
  categories: PayeeCategoryCount[];
  alwaysReview: boolean;
  note: string | null;
};

export type PayeeListOptions = {
  since?: string | null;
  /** attention = has unreviewed or uncategorized rows · done = all set by you · review = always-review payees */
  show?: "attention" | "done" | "review" | "all";
  search?: string | null;
  limit?: number;
  offset?: number;
};

/**
 * Payees with totals, date range, how their transactions' categories were set,
 * and their current categories — biggest money first. Transfers are included,
 * since card payments are categorized too.
 */
export async function listPayees(userId: string, opts: PayeeListOptions = {}): Promise<{ total: number; payees: PayeeRow[] }> {
  const ids = await householdUserIds(userId);
  const scopeId = await categoryScopeId(userId);
  const since = opts.since ? new Date(opts.since) : new Date("1900-01-01");
  const search = opts.search?.trim() ? `%${opts.search.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const show = opts.show ?? "attention";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  const idList = sql.join(ids.map((i) => sql`${i}`), sql`, `);
  const res = await db.execute(sql`
    with t as (
      select
        lower(coalesce(merchant_name, name)) as key,
        coalesce(override_merchant, merchant_name, name) as display,
        date, amount,
        coalesce(override_category, ai_category, category) as cat,
        case when override_category is not null then override_subcategory else coalesce(ai_subcategory, subcategory) end as sub,
        case
          when override_category is not null then 'manual'
          when ai_category is not null and auto_category_source = 'payee' then 'payee'
          when ai_category is not null then 'unreviewed'
          when category is not null then 'unreviewed'
          else 'needs' end as st
      from transactions
      where user_id in (${idList}) and date >= ${since} and not pending
    ),
    p as (
      select key,
        (array_agg(display order by date desc))[1] as name,
        count(*)::int as count,
        coalesce(sum(-amount) filter (where amount < 0), 0)::float8 as outflow,
        coalesce(sum(amount) filter (where amount > 0), 0)::float8 as inflow,
        min(date)::date::text as first_date, max(date)::date::text as last_date,
        count(*) filter (where st = 'manual')::int as manual,
        count(*) filter (where st = 'unreviewed')::int as unreviewed,
        count(*) filter (where st = 'payee')::int as last_choice,
        count(*) filter (where st = 'needs')::int as needs
      from t group by key
    ),
    c as (
      select key, json_agg(json_build_object('category', cat, 'subcategory', sub, 'count', n) order by n desc) as categories
      from (select key, cat, sub, count(*)::int as n from t group by key, cat, sub) x group by key
    )
    select p.*, c.categories, coalesce(ps.always_review, false) as always_review, ps.note, count(*) over ()::int as total
    from p join c using (key)
    left join payee_settings ps on ps.scope_id = ${scopeId} and ps.payee_key = p.key
    where (${search}::text is null or p.name ilike ${search} or p.key ilike ${search} or ps.note ilike ${search})
      and (${show} = 'all'
        or (${show} = 'attention' and (p.unreviewed + p.needs) > 0 and not coalesce(ps.always_review, false))
        or (${show} = 'done' and (p.unreviewed + p.needs) = 0)
        or (${show} = 'review' and coalesce(ps.always_review, false)))
    order by (p.outflow + p.inflow) desc, p.key
    limit ${limit} offset ${offset}
  `);
  const rows = res.rows as Array<Record<string, unknown>>;
  return {
    total: rows.length ? Number(rows[0].total) : 0,
    payees: rows.map((r) => ({
      key: String(r.key),
      name: String(r.name),
      count: Number(r.count),
      outflow: Math.round(Number(r.outflow) * 100) / 100,
      inflow: Math.round(Number(r.inflow) * 100) / 100,
      firstDate: String(r.first_date),
      lastDate: String(r.last_date),
      manual: Number(r.manual),
      unreviewed: Number(r.unreviewed),
      lastChoice: Number(r.last_choice),
      needs: Number(r.needs),
      categories: (r.categories as PayeeCategoryCount[]) ?? [],
      alwaysReview: Boolean(r.always_review),
      note: (r.note as string | null) ?? null,
    })),
  };
}

/**
 * Set a category (and subcategory) on every transaction of a payee as your own
 * choice. That also makes it the payee's default for new transactions, unless
 * the payee is set to always need review.
 */
export async function categorizePayee(
  userId: string,
  key: string,
  category: string,
  subcategory: string | null,
): Promise<{ ok: true; updated: number; category: string; subcategory: string | null } | { ok: false; error: string }> {
  const resolved = resolveCategory(await getTaxonomy(userId), category, subcategory);
  if (!resolved.ok) return resolved;
  const ids = await householdUserIds(userId);
  const tree = await getTaxonomy(userId);
  const isTransfer = tree.find((c) => c.name === resolved.category)?.kind === "transfer";
  const r = await db
    .update(transactions)
    .set({ overrideCategory: resolved.category, overrideSubcategory: resolved.subcategory, overrideIsTransfer: isTransfer })
    .where(and(inArray(transactions.userId, ids), sql`${payeeKeySQL()} = ${key.trim().toLowerCase()}`))
    .returning({ id: transactions.id });
  return { ok: true, updated: r.length, category: resolved.category, subcategory: resolved.subcategory };
}

export async function setPayeeNote(userId: string, key: string, note: string | null): Promise<void> {
  const scopeId = await categoryScopeId(userId);
  const payee = key.trim().toLowerCase();
  if (!payee) return;
  const value = note?.trim() ? note.trim().slice(0, 500) : null;
  await db
    .insert(payeeSettings)
    .values({ scopeId, payeeKey: payee, note: value })
    .onConflictDoUpdate({ target: [payeeSettings.scopeId, payeeSettings.payeeKey], set: { note: value, updatedAt: new Date() } });
}
