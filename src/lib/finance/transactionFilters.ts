import { and, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { financialAccounts, transactions } from "@/lib/db/schema";
import { householdUserIds } from "@/lib/household";

/**
 * The filter set shared by the transactions page, the CSV export, and anything
 * else that lists transactions. Keeping one builder means the table you're
 * looking at and the CSV you download can never disagree about what "matches".
 */
export type TransactionFilters = {
  search?: string | null;
  accountId?: string | null;
  category?: string | null;
  subcategory?: string | null;
  /** needs = no category · ai = unreviewed (AI, earlier review or bank) · payee = copied from your last choice · manual = set by you or a rule */
  status?: "needs" | "ai" | "payee" | "manual" | null;
  startDate?: string | null;
  endDate?: string | null;
  /** A trip id, or "none" for transactions without a trip. */
  trip?: string | null;
};

/** Reads the filter set out of a URL's query string. */
export function parseTransactionFilters(params: URLSearchParams): TransactionFilters {
  const get = (key: string) => params.get(key)?.trim() || null;
  return {
    // `q` is what the UI uses; `search` is kept for existing export links.
    search: get("q") ?? get("search"),
    accountId: get("accountId") ?? get("account"),
    category: get("category"),
    subcategory: get("subcategory"),
    status: (["needs", "ai", "payee", "manual"] as const).find((v) => v === get("status")) ?? null,
    startDate: get("startDate") ?? get("from"),
    endDate: get("endDate") ?? get("to"),
    trip: get("trip"),
  };
}

/** Serializes filters back into a query string (omitting empty values). */
export function transactionFiltersToQuery(filters: TransactionFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.search) params.set("q", filters.search);
  if (filters.accountId) params.set("accountId", filters.accountId);
  if (filters.category) params.set("category", filters.category);
  if (filters.subcategory) params.set("subcategory", filters.subcategory);
  if (filters.status) params.set("status", filters.status);
  if (filters.startDate) params.set("startDate", filters.startDate);
  if (filters.endDate) params.set("endDate", filters.endDate);
  if (filters.trip) params.set("trip", filters.trip);
  return params;
}

function validDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Builds the WHERE clause for a transaction list, scoped to everyone whose data
 * `viewerUserId` is allowed to see. Household members share accounts, so this
 * must use householdUserIds() — scoping to the viewer alone makes the
 * transaction list silently disagree with the dashboard totals above it.
 *
 * Queries using this must join `financialAccounts`, since the search clause
 * matches on the account name.
 */
export async function transactionWhere(
  viewerUserId: string,
  filters: TransactionFilters,
): Promise<SQL | undefined> {
  const ids = await householdUserIds(viewerUserId);
  const conditions: SQL[] = [inArray(transactions.userId, ids)];

  if (filters.accountId) conditions.push(eq(transactions.accountId, filters.accountId));
  if (filters.trip === "none") conditions.push(sql`${transactions.tripId} is null`);
  else if (filters.trip && /^[0-9a-f-]{36}$/i.test(filters.trip)) conditions.push(eq(transactions.tripId, filters.trip));

  const start = validDate(filters.startDate);
  if (start) conditions.push(gte(transactions.date, start));

  const end = validDate(filters.endDate);
  if (end) {
    // Treat a bare YYYY-MM-DD end date as inclusive of that whole day.
    if (/^\d{4}-\d{2}-\d{2}$/.test(filters.endDate!.trim())) {
      end.setUTCHours(23, 59, 59, 999);
    }
    conditions.push(lte(transactions.date, end));
  }

  // Match the category a transaction actually uses: manual, else AI, else the bank's.
  if (filters.category) {
    conditions.push(
      sql`lower(coalesce(${transactions.overrideCategory}, ${transactions.aiCategory}, ${transactions.category}, '')) = lower(${filters.category})`,
    );
  }
  if (filters.subcategory) {
    conditions.push(
      sql`lower(coalesce(case when ${transactions.overrideCategory} is not null then ${transactions.overrideSubcategory}
        else coalesce(${transactions.aiSubcategory}, ${transactions.subcategory}) end, '')) = lower(${filters.subcategory})`,
    );
  }

  if (filters.status === "manual") conditions.push(sql`${transactions.overrideCategory} is not null`);
  if (filters.status === "payee") {
    conditions.push(sql`${transactions.overrideCategory} is null and ${transactions.autoCategorySource} = 'payee'`);
  }
  // Unreviewed: an automatic category you haven't confirmed — the AI's, an earlier
  // one-off review's, or the bank's own — but not a copy of your last choice.
  if (filters.status === "ai") {
    conditions.push(sql`${transactions.overrideCategory} is null and (
      (${transactions.aiCategory} is not null and coalesce(${transactions.autoCategorySource}, 'ai') <> 'payee')
      or (${transactions.aiCategory} is null and ${transactions.category} is not null))`);
  }
  if (filters.status === "needs") {
    conditions.push(sql`coalesce(${transactions.overrideCategory}, ${transactions.aiCategory}, ${transactions.category}) is null`);
  }

  if (filters.search) {
    // Escape LIKE wildcards so a literal % or _ in the query doesn't match everything.
    const like = `%${filters.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    conditions.push(
      or(
        ilike(transactions.name, like),
        ilike(transactions.merchantName, like),
        ilike(transactions.overrideMerchant, like),
        ilike(transactions.userNotes, like),
        ilike(financialAccounts.name, like),
        ilike(transactions.overrideCategory, like),
        ilike(transactions.aiCategory, like),
        ilike(transactions.category, like),
        ilike(transactions.overrideSubcategory, like),
        ilike(transactions.aiSubcategory, like),
      )!,
    );
  }

  return and(...conditions);
}
