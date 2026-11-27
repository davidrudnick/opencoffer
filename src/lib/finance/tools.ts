import { z } from "zod";
import { and, desc, eq, gte, lte, sql, ilike, or, inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { householdUserIds } from "@/lib/household";
import {
  connections,
  financialAccounts,
  transactions,
  holdings,
  securities,
  budgets,
  netWorthSnapshots,
  familyMembers,
  familyMemberSnapshots,
  alerts as alertsTable,
  aiInsights,
  assistantMemories,
} from "@/lib/db/schema";
import {
  findFamilyMember,
  heldForAnyWhere,
  heldForMemberWhere,
  listFamilyMembers,
  notHeldForWhere,
  activeAccountsWhere,
  ownAccountsWhere,
  ownTransactionsWhere,
} from "@/lib/finance/accountScope";
import {
  buildSavingsDestinationSlices,
  dateWindowLabel,
  describeExclusions,
  exclusionsForSpendingKind,
  labelForSpendingKind,
  type ChartFreshness,
  type ChartSpec,
  type SpendingKind,
} from "@/lib/finance/display";
import { categorizeUncategorized, recategorizeAll } from "@/lib/finance/categorize";
import { createTrip, deleteTrip, getTrip, listTrips, resolveTrip, setTransactionsTrip, tripCandidates, updateTrip } from "@/lib/finance/trips";
import { backfillNetWorth } from "@/lib/finance/netWorthBackfill";
import { snapshotNetWorthForUser } from "@/lib/finance/netWorthSnapshot";
import { listRealAssetsForUser } from "@/lib/real-assets/data";
import { isStaleBalance } from "@/lib/finance/accountFreshness";
import { findRecurringStreams, type Charge, type RecurringAnalysis } from "@/lib/finance/recurring";
import { importRowSchema, type ImportRow } from "@/lib/finance/importRows";
import {
  addCategory,
  categoryUsage,
  deleteCategory,
  fallbackKindPairs,
  getTaxonomy,
  mergeInto,
  renameCategory,
  resolveCategory,
  setCategoryKind,
} from "@/lib/finance/taxonomy";
import {
  categorizePayee,
  listPayees,
  setAiCategorization,
  setAlwaysReview,
  setPayeeNote,
} from "@/lib/finance/payees";
import {
  firstSyncedDate,
  insertImportRows,
  loadAccount as loadImportAccount,
  utcDay,
} from "@/lib/finance/importTransactions";

export type RecurringMerchant = {
  merchant: string;
  months: number;
  typicalAmount: number;
  lastDate: Date;
  totalCharges: number;
  cadence: RecurringAnalysis["cadence"];
  monthlyEquivalent: number;
  nextExpected: Date | null;
  active: boolean;
  priceChange: RecurringAnalysis["priceChange"];
};

const ACCOUNT_GROUPS = ["cash", "credit", "retirement", "brokerage", "hsa", "loan", "other"] as const;
type AccountGroup = (typeof ACCOUNT_GROUPS)[number];
/** Effective group = user override (if set) > system-assigned. */
function effectiveGroup(a: { accountGroup: string; userAccountGroup: string | null }): string {
  return a.userAccountGroup ?? a.accountGroup;
}

const num = (v: string | number | null | undefined) => (v == null ? 0 : Number(v));

function daysAgo(days: number) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  d.setHours(0, 0, 0, 0);
  return d;
}

function toIsoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function effectiveCategorySQL() {
  return sql<string>`coalesce(${transactions.overrideCategory}, ${transactions.aiCategory}, ${transactions.category}, 'Uncategorized')`;
}

/** Subcategory that belongs to the effective category: a manual category brings its
 *  own subcategory (or none), so an AI subcategory from another category never leaks. */
export function effectiveSubcategorySQL() {
  return sql<string | null>`(case when ${transactions.overrideCategory} is not null then ${transactions.overrideSubcategory}
    else coalesce(${transactions.aiSubcategory}, ${transactions.subcategory}) end)`;
}

/** JS twin of effectiveSubcategorySQL for rows already loaded. */
export function effectiveSubcategory(t: {
  overrideCategory?: string | null;
  overrideSubcategory?: string | null;
  aiSubcategory?: string | null;
  subcategory?: string | null;
}): string | null {
  return t.overrideCategory != null ? t.overrideSubcategory ?? null : t.aiSubcategory ?? t.subcategory ?? null;
}

/**
 * The effective category's kind (spending | saving | income | transfer): from the
 * household's category list, else from the default and older names.
 */
export function categoryKindSQL() {
  const fallback = sql.join(
    fallbackKindPairs().map(([name, kind]) => sql`when ${name} then ${kind}`),
    sql` `,
  );
  return sql<string>`coalesce(
    (select c.kind from categories c
      where c.parent_id is null and c.name = ${effectiveCategorySQL()}
        and c.scope_id = coalesce((select u.household_id::text from users u where u.id = ${transactions.userId}), ${transactions.userId})
      limit 1),
    (case ${effectiveCategorySQL()} ${fallback} else 'spending' end)
  )`;
}

export function effectiveIsTransferSQL() {
  return sql<boolean>`coalesce(${transactions.overrideIsTransfer}, ${transactions.isTransfer}, false)`;
}

/**
 * SQL fragment that classifies every transaction into a high-level kind:
 *
 *   consumption — actual living-expense spending (food, housing, taxes, …)
 *   savings     — money you moved into wealth (401k, brokerage, HSA, 529s)
 *   income      — payroll, dividends, refunds, Zelle-from-someone
 *   transfer    — internal moves (CC payments, account-to-account)
 *
 * The category's kind comes from the household's category list, so renaming a
 * category never changes how it counts. Used to keep "spending" answers from
 * being polluted by retirement contributions and other non-consumption outflows.
 */
export function outflowKindSQL() {
  return sql<string>`(
    case
      when ${effectiveIsTransferSQL()} = true then 'transfer'
      else (case ${categoryKindSQL()}
        when 'transfer' then 'transfer'
        when 'saving' then 'savings'
        when 'income' then 'income'
        else 'consumption' end)
    end
  )`;
}

/** Categorical filter used by spending tools.
 *  Default "consumption" → only real living-expense outflows. */
export function spendKindWhere(kind: SpendingKind) {
  if (kind === "consumption") {
    return sql`${outflowKindSQL()} = 'consumption'`;
  }
  if (kind === "savings") {
    return sql`${outflowKindSQL()} = 'savings'`;
  }
  // "all" — include consumption + savings + transfer-internals; still exclude income
  return sql`${outflowKindSQL()} <> 'income'`;
}

async function chartFreshness(
  userId: string,
  opts: { days?: number; kind?: SpendingKind; exclusions?: string[] } = {},
): Promise<ChartFreshness> {
  const ids = await householdUserIds(userId);
  const [syncRow, categoryRow] = await Promise.all([
    db
      .select({
        lastSyncedAt: sql<Date | null>`max(${connections.lastSyncedAt})`,
      })
      .from(connections)
      .where(inArray(connections.userId, ids)),
    db
      .select({
        total: sql<number>`count(*)::int`,
        classified: sql<number>`count(*) filter (where ${transactions.aiClassifiedAt} is not null)::int`,
        manualOverrides: sql<number>`count(*) filter (where ${transactions.overrideCategory} is not null)::int`,
        remaining: sql<number>`count(*) filter (where ${transactions.aiClassifiedAt} is null and ${transactions.overrideCategory} is null)::int`,
      })
      .from(transactions)
      .where(inArray(transactions.userId, ids)),
  ]);

  return {
    lastSyncedAt: toIsoDate(syncRow[0]?.lastSyncedAt),
    categoryStatus: {
      total: categoryRow[0]?.total ?? 0,
      classified: categoryRow[0]?.classified ?? 0,
      manualOverrides: categoryRow[0]?.manualOverrides ?? 0,
      remaining: categoryRow[0]?.remaining ?? 0,
    },
    dateWindow: opts.days ? dateWindowLabel(opts.days) : undefined,
    exclusions: opts.exclusions ?? (opts.kind ? exclusionsForSpendingKind(opts.kind) : undefined),
  };
}

export type FinanceTool<TSchema extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  description: string;
  schema: TSchema;
  /**
   * True when the tool changes stored data (category overrides, account groups,
   * assistant memories, kicking off re-categorization). The MCP layer refuses
   * these unless the bearer token carries the "write" scope, so a token issued
   * as read-only really is read-only.
   */
  mutates?: boolean;
  /** What the MCP audit log records for a call. Defaults to the full arguments;
   *  bulk tools override it so the log keeps a summary, not every row. */
  auditArgs?: (args: z.infer<TSchema>) => unknown;
  execute: (args: z.infer<TSchema>, ctx: { userId: string }) => Promise<unknown>;
};

const getAccounts: FinanceTool = {
  name: "get_accounts",
  description:
    "List the user's financial accounts with balances, including SimpleFIN-synced and manual accounts. Each account has `source`, `type` (depository/credit/investment/loan) and `group` (cash/credit/retirement/brokerage/hsa/loan/other). Use `group` for analysis — e.g. 'cash' = spendable checking+savings, 'retirement' = 401k/IRA/HSA-like, 'brokerage' = taxable investments. Accounts with `heldFor` set hold money for that family member (e.g. a child's 529) and are excluded from the user's own net worth and analysis. `institution` is the bank or broker, `balanceAsOf` is when the provider last obtained the balance, and `stale: true` means that institution has stopped updating (its link needs repair): recent transactions for that account are missing, so say so before quoting spending or cash-flow totals that depend on it. Accounts with `archived: true` have no live feed (their connection was removed): their transaction history is intact and searchable, but `currentBalance` is frozen at the last sync and is EXCLUDED from net worth and every balance total — never add an archived account into a total.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const rows = await db
      .select({ a: financialAccounts, heldForName: familyMembers.name })
      .from(financialAccounts)
      .leftJoin(familyMembers, eq(familyMembers.id, financialAccounts.heldForId))
      .where(inArray(financialAccounts.userId, ids));
    return rows.map(({ a, heldForName }) => ({
      heldFor: heldForName,
      archived: a.archivedAt != null,
      id: a.id,
      name: a.name,
      officialName: a.officialName,
      mask: a.mask,
      source: a.source,
      type: a.type,
      subtype: a.subtype,
      group: effectiveGroup(a),
      systemGroup: a.accountGroup,
      userGroupOverride: a.userAccountGroup,
      currentBalance: num(a.currentBalance),
      availableBalance: num(a.availableBalance),
      currency: a.isoCurrencyCode,
      institution: a.institutionName,
      balanceAsOf: a.balanceDate,
      stale: a.archivedAt == null && isStaleBalance(a.balanceDate),
    }));
  },
};

const getRecentTransactions: FinanceTool = {
  name: "get_recent_transactions",
  description:
    "Return transactions, newest first. Window: trailing `days` (default 30), or explicit `from`/`to` dates (YYYY-MM-DD, inclusive) which take precedence over `days` and can reach any age. Optional account/category filters. Response is {total, returned, offset, truncated, transactions}; when truncated=true there are more rows — call again with offset += limit to page through the full set.",
  schema: z
    .object({
      days: z.number().int().min(1).max(3650).nullish(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      accountId: z.string().uuid().nullish(),
      category: z.string().nullish(),
      limit: z.number().int().min(1).max(500),
      offset: z.number().int().min(0).nullish(),
    })
    .strict(),
  execute: async ({ days, from, to, accountId, category, limit, offset }, { userId }) => {
    const ids = await householdUserIds(userId);
    const start = from ? new Date(`${from}T00:00:00.000Z`) : daysAgo(days ?? 30);
    const conds = [inArray(transactions.userId, ids), gte(transactions.date, start)];
    if (to) conds.push(lte(transactions.date, new Date(`${to}T23:59:59.999Z`)));
    if (accountId) conds.push(eq(transactions.accountId, accountId));
    if (category) {
      // Match against the same visible category precedence used in charts,
      // plus raw subcategory text for narrower merchant-style queries.
      conds.push(
        sql`(${effectiveCategorySQL()} ilike ${`%${category}%`}
             or coalesce(${transactions.category},'') ilike ${`%${category}%`}
             or coalesce(${transactions.overrideSubcategory},'') ilike ${`%${category}%`}
             or coalesce(${transactions.aiSubcategory},'') ilike ${`%${category}%`})`,
      );
    }
    const skip = offset ?? 0;
    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(transactions)
      .where(and(...conds));
    const rows = await db
      .select({ t: transactions, accountName: financialAccounts.name })
      .from(transactions)
      .leftJoin(financialAccounts, eq(financialAccounts.id, transactions.accountId))
      .where(and(...conds))
      .orderBy(desc(transactions.date))
      .limit(limit)
      .offset(skip);
    const mapped = rows.map(({ t, accountName }) => ({
      id: t.id,
      date: t.date,
      amount: num(t.amount),
      name: t.name,
      merchant: t.overrideMerchant ?? t.merchantName,
      account: accountName,
      accountId: t.accountId,
      category: t.overrideCategory ?? t.aiCategory ?? t.category,
      subcategory: effectiveSubcategory(t),
      isTransfer: t.overrideIsTransfer ?? t.isTransfer,
      isRecurring: t.isRecurring,
      cadence: t.recurrenceCadence,
      notes: t.userNotes,
      pending: t.pending,
      currency: t.isoCurrencyCode,
    }));
    return {
      total,
      returned: mapped.length,
      offset: skip,
      truncated: skip + mapped.length < total,
      transactions: mapped,
    };
  },
};

const searchTransactions: FinanceTool = {
  name: "search_transactions",
  description:
    "Full-text search over transactions by merchant or description, with optional date (YYYY-MM-DD, inclusive) and amount filters. Amounts are SIGNED: spending is negative (a $20 purchase is -20), income positive — to find purchases between $10 and $50 use minAmount=-50, maxAmount=-10. Response is {total, returned, offset, truncated, transactions}; when truncated=true, page with offset += limit. Use limit=100 as a sensible default.",
  schema: z
    .object({
      query: z.string().min(1),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      minAmount: z.number().nullish(),
      maxAmount: z.number().nullish(),
      limit: z.number().int().min(1).max(500),
      offset: z.number().int().min(0).nullish(),
    })
    .strict(),
  execute: async ({ query, from, to, minAmount, maxAmount, limit, offset }, { userId }) => {
    const ids = await householdUserIds(userId);
    const conds = [
      inArray(transactions.userId, ids),
      or(
        ilike(transactions.name, `%${query}%`),
        ilike(transactions.merchantName, `%${query}%`),
        ilike(transactions.overrideMerchant, `%${query}%`),
      )!,
    ];
    if (from) conds.push(gte(transactions.date, new Date(`${from}T00:00:00.000Z`)));
    if (to) conds.push(lte(transactions.date, new Date(`${to}T23:59:59.999Z`)));
    if (minAmount != null) conds.push(gte(transactions.amount, String(minAmount)));
    if (maxAmount != null) conds.push(lte(transactions.amount, String(maxAmount)));
    const skip = offset ?? 0;
    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(transactions)
      .where(and(...conds));
    const rows = await db
      .select({ t: transactions, accountName: financialAccounts.name })
      .from(transactions)
      .leftJoin(financialAccounts, eq(financialAccounts.id, transactions.accountId))
      .where(and(...conds))
      .orderBy(desc(transactions.date))
      .limit(limit)
      .offset(skip);
    const mapped = rows.map(({ t, accountName }) => ({
      id: t.id,
      date: t.date,
      amount: num(t.amount),
      name: t.name,
      merchant: t.overrideMerchant ?? t.merchantName,
      account: accountName,
      accountId: t.accountId,
      category: t.overrideCategory ?? t.aiCategory ?? t.category,
      subcategory: effectiveSubcategory(t),
      isTransfer: t.overrideIsTransfer ?? t.isTransfer,
      pending: t.pending,
      tripId: t.tripId,
    }));
    return {
      total,
      returned: mapped.length,
      offset: skip,
      truncated: skip + mapped.length < total,
      transactions: mapped,
    };
  },
};

const getSpendingByCategory: FinanceTool = {
  name: "get_spending_by_category",
  description:
    "Aggregate spending (outflows) by category, or by category and subcategory with level='subcategory'. Defaults to CONSUMPTION only — real living expenses, excluding savings/investments/retirement contributions. Pass kind='savings' for 401k/brokerage deposits, kind='all' to include everything except income. Totals returned as positive numbers. groupBy: month | week | total.",
  schema: z
    .object({
      days: z.number().int().min(1).max(730),
      groupBy: z.enum(["total", "month", "week"]),
      kind: z.enum(["consumption", "savings", "all"]),
      level: z.enum(["category", "subcategory"]).nullish(),
    })
    .strict(),
  execute: async ({ days, groupBy, kind, level }, { userId }) => {
    const ids = await householdUserIds(userId);
    // SimpleFIN convention: negative amount = outflow. Negate for friendly totals.
    const baseWhere = and(
      inArray(transactions.userId, ids),
      gte(transactions.date, daysAgo(days)),
      sql`${transactions.amount} < 0`,
      eq(transactions.pending, false),
      spendKindWhere(kind),
      ownTransactionsWhere(),
    );
    const effectiveCategory = effectiveCategorySQL();
    const bySub = level === "subcategory";
    const effectiveSub = effectiveSubcategorySQL();
    const period =
      groupBy === "total"
        ? sql<string>`'total'`
        : groupBy === "month"
          ? sql<string>`to_char(date_trunc('month', ${transactions.date}), 'YYYY-MM')`
          : sql<string>`to_char(date_trunc('week', ${transactions.date}), 'IYYY-IW')`;
    const rows = await db
      .select({
        period,
        category: effectiveCategory,
        subcategory: bySub ? effectiveSub : sql<string | null>`null`,
        total: sql<string>`(-1 * sum(${transactions.amount}))::text`,
        count: sql<number>`count(*)::int`,
      })
      .from(transactions)
      .where(baseWhere)
      .groupBy(...(groupBy === "total" ? [] : [period]), effectiveCategory, ...(bySub ? [effectiveSub] : []))
      .orderBy(...(groupBy === "total" ? [] : [period]), sql`sum(${transactions.amount}) asc`);
    return rows.map((r) => ({
      period: r.period,
      category: r.category,
      ...(bySub ? { subcategory: r.subcategory ?? null } : {}),
      total: num(r.total),
      count: r.count,
    }));
  },
};

const getHoldings: FinanceTool = {
  name: "get_holdings",
  description:
    "Return investment holdings with current institution value and cost basis. Defaults to the user's own accounts; pass familyMember to see holdings in accounts held for that family member, or accountId to target one account (accountId bypasses the own/held-for scope).",
  schema: z
    .object({ accountId: z.string().uuid().nullish(), familyMember: z.string().min(1).nullish() })
    .strict(),
  execute: async ({ accountId, familyMember }, { userId }) => {
    const ids = await householdUserIds(userId);
    const conds = [inArray(holdings.userId, ids)];
    if (accountId) {
      conds.push(eq(holdings.accountId, accountId));
    } else if (familyMember) {
      const member = await findFamilyMember(ids, familyMember);
      if (!member) {
        const available = await listFamilyMembers(ids);
        return { error: `no family member named "${familyMember}"`, availableMembers: available.map((m) => m.name) };
      }
      conds.push(heldForMemberWhere(holdings.accountId, member.id));
    } else {
      conds.push(notHeldForWhere(holdings.accountId));
    }
    const rows = await db
      .select({
        accountId: holdings.accountId,
        quantity: holdings.quantity,
        costBasis: holdings.costBasis,
        institutionPrice: holdings.institutionPrice,
        institutionValue: holdings.institutionValue,
        ticker: securities.tickerSymbol,
        secName: securities.name,
        secType: securities.type,
      })
      .from(holdings)
      .leftJoin(securities, eq(securities.id, holdings.securityId))
      .where(and(...conds));
    return rows.map((h) => ({
      accountId: h.accountId,
      ticker: h.ticker,
      name: h.secName,
      type: h.secType,
      quantity: num(h.quantity),
      costBasis: num(h.costBasis),
      price: num(h.institutionPrice),
      value: num(h.institutionValue),
    }));
  },
};

const getRecurringMerchants: FinanceTool = {
  name: "get_recurring_merchants",
  description:
    "Detect recurring outflows (subscriptions, rent, utilities, insurance) by finding merchants billed on a consistent schedule. Stores the user simply shops at often are excluded. A merchant that bills several fixed prices (e.g. app-store subscriptions) is returned as one row per price, named like 'Apple ($9.99)'. Each row includes the billing cadence (weekly/biweekly/monthly/bimonthly/quarterly/annual), monthlyEquivalent cost, nextExpected charge date, active (false = likely cancelled), and priceChange when the latest charge broke ≥5% from a settled price. Useful for 'what are my subscriptions', 'what bills are coming up', or 'did anything get more expensive'.",
  schema: z.object({ days: z.number().int().min(30).max(730) }).strict(),
  execute: async ({ days }, { userId }) => {
    const ids = await householdUserIds(userId);
    // Candidate merchants are those charged in at least 2 distinct months;
    // analyzeRecurring then works out cadence, next charge, and price changes.
    const rows = await db
      .select({
        merchant: sql<string | null>`coalesce(${transactions.overrideMerchant}, ${transactions.merchantName})`,
        name: transactions.name,
        month: sql<string>`to_char(date_trunc('month', ${transactions.date}), 'YYYY-MM')`,
        amount: transactions.amount,
        date: transactions.date,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          sql`${transactions.amount} < 0`,
          eq(transactions.pending, false),
          spendKindWhere("consumption"),
          ownTransactionsWhere(),
        ),
      );

    type Bucket = { months: Set<string>; charges: Charge[]; sample: string };
    const byMerchant = new Map<string, Bucket>();
    for (const r of rows) {
      const key = (r.merchant ?? r.name).toLowerCase().trim();
      if (!key) continue;
      const b =
        byMerchant.get(key) ??
        { months: new Set<string>(), charges: [], sample: r.merchant ?? r.name };
      b.months.add(r.month);
      b.charges.push({ date: r.date, amount: Number(r.amount) });
      byMerchant.set(key, b);
    }

    const results: RecurringMerchant[] = [];
    for (const b of byMerchant.values()) {
      if (b.months.size < 2) continue;
      // Merchants you merely shop at often have no billing cadence and yield
      // no streams; a merchant billing several fixed prices yields one each.
      for (const stream of findRecurringStreams(b.charges)) {
        const a = stream.analysis;
        const months = new Set(stream.charges.map((c) => c.date.toISOString().slice(0, 7)));
        results.push({
          merchant:
            stream.amount == null ? b.sample : `${b.sample} ($${stream.amount.toFixed(2)})`,
          months: months.size,
          typicalAmount: a.typicalAmount,
          lastDate: a.lastDate,
          totalCharges: stream.charges.length,
          cadence: a.cadence,
          monthlyEquivalent: a.monthlyEquivalent,
          nextExpected: a.nextExpected,
          active: a.active,
          priceChange: a.priceChange,
        });
      }
    }
    // Active subscriptions first, then the longest-running.
    return results.sort(
      (a, c) =>
        Number(c.active) - Number(a.active) || c.months - a.months || c.totalCharges - a.totalCharges,
    );
  },
};

const getNetWorth: FinanceTool = {
  name: "get_net_worth",
  description:
    "Compute net worth by summing depository + investment account balances plus real assets, then subtracting credit + loan balances. Accounts held for family members (children's 529/UTMA etc.) are EXCLUDED — their combined value is reported separately as heldForFamilyTotal.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const [rows, realAssetRows] = await Promise.all([
      db
        .select()
        .from(financialAccounts)
        .where(activeAccountsWhere(ids)),
      listRealAssetsForUser(userId),
    ]);
    // Classify by effective group (user override > system) so accounts the
    // user re-grouped (e.g. a depository-typed card treated as 'credit')
    // land on the right side of the ledger, consistent with
    // get_balances_by_group and set_account_group's documented behavior.
    const liabilityGroups = new Set(["credit", "loan"]);
    let assets = 0;
    let liabilities = 0;
    let heldForFamilyTotal = 0;
    let heldForAccountCount = 0;
    for (const a of rows) {
      const bal = num(a.currentBalance);
      // Money held for a family member is theirs, not the user's.
      if (a.heldForId) {
        heldForFamilyTotal += bal;
        heldForAccountCount += 1;
        continue;
      }
      // Credit/loan balances are stored as negative numbers (you owe them).
      // Convert to positive "amount owed" for the user-facing liabilities figure.
      if (liabilityGroups.has(effectiveGroup(a))) liabilities += Math.abs(bal);
      else assets += bal;
    }
    for (const asset of realAssetRows) {
      if (asset.status === "active" && asset.currentValue) assets += asset.currentValue.value;
    }
    return {
      assets,
      liabilities,
      netWorth: assets - liabilities,
      accountCount: rows.length - heldForAccountCount,
      heldForFamilyTotal,
      heldForAccountCount,
      realAssetCount: realAssetRows.filter((asset) => asset.status === "active" && asset.currentValue).length,
      asOf: new Date(),
    };
  },
};

const getTopMerchants: FinanceTool = {
  name: "get_top_merchants",
  description:
    "Top merchants by total spent (or received). direction='outflow' = consumption spending (retirement/investments excluded by default). direction='inflow' = real income. Pass kind='all' to include savings/transfers on the outflow side.",
  schema: z
    .object({
      days: z.number().int().min(1).max(730),
      direction: z.enum(["outflow", "inflow"]),
      limit: z.number().int().min(1).max(100),
      kind: z.enum(["consumption", "savings", "all"]),
    })
    .strict(),
  execute: async ({ days, direction, limit, kind }, { userId }) => {
    const ids = await householdUserIds(userId);
    const signCond =
      direction === "outflow"
        ? sql`${transactions.amount} < 0`
        : sql`${transactions.amount} > 0`;
    // Inflow = "real income": still exclude internal transfers, otherwise
    // credit-card payments dominate the list as fake income sources.
    const kindCond =
      direction === "outflow" ? spendKindWhere(kind) : sql`${outflowKindSQL()} <> 'transfer'`;
    const rows = await db
      .select({
        merchant: sql<string>`coalesce(${transactions.overrideMerchant}, ${transactions.merchantName}, ${transactions.name})`,
        count: sql<number>`count(*)::int`,
        total: sql<string>`(abs(sum(${transactions.amount})))::text`,
        avg: sql<string>`(abs(avg(${transactions.amount})))::text`,
        firstDate: sql<Date>`min(${transactions.date})`,
        lastDate: sql<Date>`max(${transactions.date})`,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          signCond,
          eq(transactions.pending, false),
          kindCond,
          ownTransactionsWhere(),
        ),
      )
      .groupBy(sql`coalesce(${transactions.overrideMerchant}, ${transactions.merchantName}, ${transactions.name})`)
      .orderBy(sql`abs(sum(${transactions.amount})) desc`)
      .limit(limit);
    return rows.map((r) => ({
      merchant: r.merchant,
      transactions: r.count,
      total: num(r.total),
      average: num(r.avg),
      firstDate: r.firstDate,
      lastDate: r.lastDate,
    }));
  },
};

const getLargestTransactions: FinanceTool = {
  name: "get_largest_transactions",
  description:
    "The N largest individual transactions in a window, signed (negative = outflow). Useful for 'what was my biggest expense this month'.",
  schema: z
    .object({
      days: z.number().int().min(1).max(730),
      direction: z.enum(["outflow", "inflow", "both"]),
      limit: z.number().int().min(1).max(100),
    })
    .strict(),
  execute: async ({ days, direction, limit }, { userId }) => {
    const ids = await householdUserIds(userId);
    const conds = [
      inArray(transactions.userId, ids),
      gte(transactions.date, daysAgo(days)),
      eq(transactions.pending, false),
      sql`${effectiveIsTransferSQL()} = false`,
      ownTransactionsWhere(),
    ];
    if (direction === "outflow") conds.push(sql`${transactions.amount} < 0`);
    if (direction === "inflow") conds.push(sql`${transactions.amount} > 0`);
    const rows = await db
      .select({ t: transactions, accountName: financialAccounts.name })
      .from(transactions)
      .leftJoin(financialAccounts, eq(financialAccounts.id, transactions.accountId))
      .where(and(...conds))
      .orderBy(sql`abs(${transactions.amount}) desc`)
      .limit(limit);
    return rows.map(({ t, accountName }) => ({
      date: t.date,
      amount: num(t.amount),
      name: t.name,
      merchant: t.overrideMerchant ?? t.merchantName,
      account: accountName,
      category: t.overrideCategory ?? t.aiCategory ?? t.category,
    }));
  },
};

const getCashFlow: FinanceTool = {
  name: "get_cash_flow",
  description:
    "Period-by-period inflows, outflows, and net cash flow. Useful for 'am I saving money', 'how much do I bring in vs spend per month'. groupBy: week | month.",
  schema: z
    .object({
      days: z.number().int().min(7).max(730),
      groupBy: z.enum(["week", "month"]),
    })
    .strict(),
  execute: async ({ days, groupBy }, { userId }) => {
    const ids = await householdUserIds(userId);
    const period =
      groupBy === "month"
        ? sql<string>`to_char(date_trunc('month', ${transactions.date}), 'YYYY-MM')`
        : sql<string>`to_char(date_trunc('week', ${transactions.date}), 'IYYY-IW')`;
    const rows = await db
      .select({
        period,
        inflow: sql<string>`coalesce(sum(case when ${transactions.amount} > 0 then ${transactions.amount} end), 0)::text`,
        outflow: sql<string>`coalesce(abs(sum(case when ${transactions.amount} < 0 then ${transactions.amount} end)), 0)::text`,
        count: sql<number>`count(*)::int`,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          eq(transactions.pending, false),
          sql`${effectiveIsTransferSQL()} = false`,
          ownTransactionsWhere(),
        ),
      )
      .groupBy(period)
      .orderBy(period);
    return rows.map((r) => {
      const inflow = num(r.inflow);
      const outflow = num(r.outflow);
      return {
        period: r.period,
        inflow,
        outflow,
        net: inflow - outflow,
        transactions: r.count,
      };
    });
  },
};

const comparePeriods: FinanceTool = {
  name: "compare_periods",
  description:
    "Compare spending between two date windows (e.g. this month vs last). Returns category-level deltas. Each period is specified as 'days back' window — periodA is the older window, periodB is the newer.",
  schema: z
    .object({
      periodADaysAgo: z.number().int().min(7).max(730),
      periodBDaysAgo: z.number().int().min(0).max(730),
      windowDays: z.number().int().min(1).max(180),
    })
    .strict(),
  execute: async ({ periodADaysAgo, periodBDaysAgo, windowDays }, { userId }) => {
    const ids = await householdUserIds(userId);
    async function bucket(daysBack: number) {
      const end = new Date(Date.now() - daysBack * 86400_000);
      const start = new Date(end.getTime() - windowDays * 86400_000);
      const effectiveCategory = effectiveCategorySQL();
      const rows = await db
        .select({
          category: effectiveCategory,
          total: sql<string>`abs(sum(${transactions.amount}))::text`,
          count: sql<number>`count(*)::int`,
        })
        .from(transactions)
        .where(
          and(
            inArray(transactions.userId, ids),
            gte(transactions.date, start),
            lte(transactions.date, end),
            sql`${transactions.amount} < 0`,
            eq(transactions.pending, false),
            spendKindWhere("consumption"),
            ownTransactionsWhere(),
          ),
        )
        .groupBy(effectiveCategory);
      return { start, end, rows };
    }
    const a = await bucket(periodADaysAgo);
    const b = await bucket(periodBDaysAgo);
    const byCat = new Map<string, { a: number; b: number; aCount: number; bCount: number }>();
    for (const r of a.rows) {
      const k = r.category ?? "Uncategorized";
      byCat.set(k, { a: num(r.total), b: 0, aCount: r.count, bCount: 0 });
    }
    for (const r of b.rows) {
      const k = r.category ?? "Uncategorized";
      const e = byCat.get(k) ?? { a: 0, b: 0, aCount: 0, bCount: 0 };
      e.b = num(r.total);
      e.bCount = r.count;
      byCat.set(k, e);
    }
    const breakdown = [...byCat.entries()]
      .map(([category, v]) => ({
        category,
        periodA: v.a,
        periodB: v.b,
        delta: v.b - v.a,
        pctChange: v.a > 0 ? Math.round(((v.b - v.a) / v.a) * 1000) / 10 : null,
      }))
      .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
    const totalA = breakdown.reduce((s, r) => s + r.periodA, 0);
    const totalB = breakdown.reduce((s, r) => s + r.periodB, 0);
    return {
      periodA: { window: [a.start, a.end], total: totalA },
      periodB: { window: [b.start, b.end], total: totalB },
      totalDelta: totalB - totalA,
      breakdown,
    };
  },
};

const getPortfolioSummary: FinanceTool = {
  name: "get_portfolio_summary",
  description:
    "Aggregate investment-account holdings. Returns total invested value, breakdown by account, and (if holdings are populated) top positions across all accounts. Useful for 'what's my portfolio worth' / 'biggest holdings'. By default covers the user's OWN accounts (held-for-family accounts excluded); pass familyMember with a family member's name to see that member's portfolio instead.",
  schema: z.object({ familyMember: z.string().min(1).nullish() }).strict(),
  execute: async ({ familyMember }, { userId }) => {
    const ids = await householdUserIds(userId);
    const member = familyMember ? await findFamilyMember(ids, familyMember) : null;
    if (familyMember && !member) {
      const available = await listFamilyMembers(ids);
      return {
        error: `no family member named "${familyMember}"`,
        availableMembers: available.map((m) => m.name),
      };
    }
    const accts = await db
      .select()
      .from(financialAccounts)
      .where(
        member
          ? and(activeAccountsWhere(ids), eq(financialAccounts.heldForId, member.id))
          : and(ownAccountsWhere(ids), eq(financialAccounts.type, "investment")),
      );

    const positions = await db
      .select({
        ticker: securities.tickerSymbol,
        name: securities.name,
        quantity: holdings.quantity,
        value: holdings.institutionValue,
        costBasis: holdings.costBasis,
        accountId: holdings.accountId,
      })
      .from(holdings)
      .leftJoin(securities, eq(securities.id, holdings.securityId))
      .where(
        and(
          inArray(holdings.userId, ids),
          member ? heldForMemberWhere(holdings.accountId, member.id) : notHeldForWhere(holdings.accountId),
        ),
      );

    const byAccount = accts.map((a) => ({
      account: a.name,
      type: a.subtype ?? a.type,
      balance: num(a.currentBalance),
      currency: a.isoCurrencyCode,
    }));
    const totalValue = accts.reduce((s, a) => s + num(a.currentBalance), 0);

    // Aggregate same ticker across accounts.
    const byTicker = new Map<string, { ticker: string; name: string | null; quantity: number; value: number; costBasis: number }>();
    for (const p of positions) {
      const k = p.ticker ?? p.name ?? "Unknown";
      const e =
        byTicker.get(k) ?? { ticker: p.ticker ?? "—", name: p.name, quantity: 0, value: 0, costBasis: 0 };
      e.quantity += num(p.quantity);
      e.value += num(p.value);
      e.costBasis += num(p.costBasis);
      byTicker.set(k, e);
    }
    const topPositions = [...byTicker.values()]
      .sort((a, b) => b.value - a.value)
      .slice(0, 20)
      .map((p) => ({
        ticker: p.ticker,
        name: p.name,
        quantity: p.quantity,
        value: p.value,
        costBasis: p.costBasis,
        unrealizedGain: p.costBasis > 0 ? p.value - p.costBasis : null,
      }));

    return {
      familyMember: member?.name ?? null,
      totalValue,
      accountCount: accts.length,
      positionsCount: positions.length,
      byAccount,
      topPositions,
    };
  },
};

const getConsumptionVsSavings: FinanceTool = {
  name: "get_consumption_vs_savings",
  description:
    "Break down outflows into consumption (real spending) vs savings/investing (retirement, brokerage, HSA contributions) per period. Also surfaces income for context, plus `gifts` — irreversible contributions into accounts held for family members (a child's 529/UTMA), which are NOT savings. Returns the savings rate (savings / income). Useful for 'am I saving enough' and 'how much of my paycheck am I keeping'.",
  schema: z
    .object({
      days: z.number().int().min(7).max(730),
      groupBy: z.enum(["week", "month", "total"]),
    })
    .strict(),
  execute: async ({ days, groupBy }, { userId }) => {
    const ids = await householdUserIds(userId);
    const periodExpr =
      groupBy === "month"
        ? sql<string>`to_char(date_trunc('month', ${transactions.date}), 'YYYY-MM')`
        : groupBy === "week"
          ? sql<string>`to_char(date_trunc('week', ${transactions.date}), 'IYYY-IW')`
          : sql<string>`'total'`;

    const kind = outflowKindSQL();
    const selection = {
      period: periodExpr,
      consumption: sql<string>`coalesce(abs(sum(case when ${transactions.amount} < 0 and ${kind} = 'consumption' then ${transactions.amount} else 0 end)), 0)::text`,
      savings: sql<string>`coalesce(abs(sum(case when ${transactions.amount} < 0 and ${kind} = 'savings' then ${transactions.amount} else 0 end)), 0)::text`,
      income: sql<string>`coalesce(sum(case when ${transactions.amount} > 0 and ${kind} = 'income' then ${transactions.amount} else 0 end), 0)::text`,
    };
    const baseQuery = db
      .select({
        ...selection,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          eq(transactions.pending, false),
          ownTransactionsWhere(),
        ),
      );

    // Gifts are measured at the destination: money arriving in a held-for
    // account is an irreversible contribution to that family member. The
    // member's own investment income (dividends/interest inside the account)
    // is excluded — it was never the user's money.
    const giftsQuery = db
      .select({
        period: periodExpr,
        gifts: sql<string>`coalesce(sum(case when ${transactions.amount} > 0 and ${kind} <> 'income' then ${transactions.amount} else 0 end), 0)::text`,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          eq(transactions.pending, false),
          heldForAnyWhere(transactions.accountId),
        ),
      );

    const [rows, giftRows] =
      groupBy === "total"
        ? await Promise.all([baseQuery, giftsQuery])
        : await Promise.all([
            baseQuery.groupBy(periodExpr).orderBy(periodExpr),
            giftsQuery.groupBy(periodExpr).orderBy(periodExpr),
          ]);

    const byPeriod = new Map(
      rows.map((r) => [
        r.period ?? "total",
        { consumption: num(r.consumption), savings: num(r.savings), income: num(r.income) },
      ]),
    );
    for (const g of giftRows) {
      const key = g.period ?? "total";
      if (!byPeriod.has(key)) byPeriod.set(key, { consumption: 0, savings: 0, income: 0 });
    }
    const giftsByPeriod = new Map(giftRows.map((g) => [g.period ?? "total", num(g.gifts)]));

    return [...byPeriod.entries()]
      .map(([period, r]) => {
        const gifts = giftsByPeriod.get(period) ?? 0;
        return {
          period,
          consumption: r.consumption,
          savings: r.savings,
          gifts,
          income: r.income,
          net: r.income - r.consumption - r.savings - gifts,
          savingsRate:
            r.income > 0 ? Math.round((r.savings / r.income) * 1000) / 10 : null,
        };
      })
      .sort((a, b) => a.period.localeCompare(b.period));
  },
};

const chartConsumptionVsSavings: FinanceTool = {
  name: "chart_consumption_vs_savings",
  description:
    "Stacked-style bar chart of consumption vs savings per period. Use for 'show me how I'm saving over time' / 'am I living within my means'.",
  schema: z
    .object({
      days: z.number().int().min(14).max(730),
      groupBy: z.enum(["week", "month"]),
    })
    .strict(),
  execute: async ({ days, groupBy }, { userId }) => {
    const r = (await getConsumptionVsSavings.execute({ days, groupBy }, { userId })) as Array<{
      period: string;
      consumption: number;
      savings: number;
      income: number;
    }>;
    return chartResult(
      { data: r },
      {
        type: "bar",
        title: `Consumption vs savings per ${groupBy}`,
        subtitle: dateWindowLabel(days),
        description: "Compares living expenses with retirement and investment outflows.",
        footnote: "Savings rate is computed from deterministic cash-flow categories.",
        freshness: await chartFreshness(userId, { days, exclusions: ["transfers"] }),
        seriesLabels: {
          consumption: "Consumption",
          savings: "Savings",
        },
        emptyReason: `No outflow history in ${dateWindowLabel(days).toLowerCase()}.`,
        data: r,
        xKey: "period",
        yKey: "consumption",
        yKey2: "savings",
        format: "currency",
      },
    );
  },
};

/* ------------------------------ chart tools ------------------------------ */

function chartResult<T extends object>(payload: T, chart: ChartSpec) {
  return { ...payload, _chart: chart };
}

const chartSpendingTrend: FinanceTool = {
  name: "chart_spending_trend",
  description:
    "Render a chart of consumption (real spending) per period — defaults to consumption only, EXCLUDING retirement contributions and brokerage deposits. Pass kind='all' to include savings outflows, kind='savings' for just savings. groupBy: week | month.",
  schema: z
    .object({
      days: z.number().int().min(14).max(730),
      groupBy: z.enum(["week", "month"]),
      kind: z.enum(["consumption", "savings", "all"]),
    })
    .strict(),
  execute: async ({ days, groupBy, kind }, { userId }) => {
    const ids = await householdUserIds(userId);
    const period =
      groupBy === "month"
        ? sql<string>`to_char(date_trunc('month', ${transactions.date}), 'YYYY-MM')`
        : sql<string>`to_char(date_trunc('week', ${transactions.date}), 'IYYY-IW')`;
    const rows = await db
      .select({
        period,
        total: sql<string>`(-1 * sum(${transactions.amount}))::text`,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          sql`${transactions.amount} < 0`,
          eq(transactions.pending, false),
          spendKindWhere(kind),
          ownTransactionsWhere(),
        ),
      )
      .groupBy(period)
      .orderBy(period);
    const data = rows.map((r) => ({ period: r.period, spent: num(r.total) }));
    const label = labelForSpendingKind(kind);
    return chartResult(
      { data },
      {
        type: "bar",
        title: `${label} per ${groupBy}`,
        subtitle: dateWindowLabel(days),
        description: describeExclusions(kind),
        freshness: await chartFreshness(userId, { days, kind }),
        seriesLabels: { spent: label },
        emptyReason: `No ${label.toLowerCase()} transactions in ${dateWindowLabel(days).toLowerCase()} after applying the exclusions.`,
        data,
        xKey: "period",
        yKey: "spent",
        format: "currency",
      },
    );
  },
};

const chartCategoryBreakdown: FinanceTool = {
  name: "chart_category_breakdown",
  description:
    "Pie chart of CONSUMPTION spending by category (real living expenses) — retirement contributions and investment deposits are excluded. Pass kind='savings' for the savings/investing pie, or kind='all' to see everything that left the user's accounts.",
  schema: z
    .object({
      days: z.number().int().min(7).max(730),
      kind: z.enum(["consumption", "savings", "all"]),
    })
    .strict(),
  execute: async ({ days, kind }, { userId }) => {
    const ids = await householdUserIds(userId);
    const effectiveCategory = effectiveCategorySQL();
    const rows = await db
      .select({
        category: effectiveCategory,
        total: sql<string>`(-1 * sum(${transactions.amount}))::text`,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          sql`${transactions.amount} < 0`,
          eq(transactions.pending, false),
          spendKindWhere(kind),
          ownTransactionsWhere(),
        ),
      )
      .groupBy(effectiveCategory)
      .orderBy(sql`sum(${transactions.amount}) asc`);
    const data = rows
      .map((r) => ({ name: r.category, value: num(r.total) }))
      .filter((r) => r.value > 0);
    return chartResult(
      { data },
      {
        type: "pie",
        title: `${labelForSpendingKind(kind)} by category`,
        subtitle: dateWindowLabel(days),
        description: describeExclusions(kind),
        freshness: await chartFreshness(userId, { days, kind }),
        emptyReason: `No ${labelForSpendingKind(kind).toLowerCase()} categories in ${dateWindowLabel(days).toLowerCase()} after applying the exclusions.`,
        collapseSmallSlices: true,
        data,
        format: "currency",
      },
    );
  },
};

const chartSavingsDestinations: FinanceTool = {
  name: "chart_savings_destinations",
  description:
    "Pie chart of where saved money went over a window: cash retained from income plus savings/investing outflows grouped by destination account group. Better than category breakdown for 'where does my savings go'.",
  schema: z.object({ days: z.number().int().min(14).max(730) }).strict(),
  execute: async ({ days }, { userId }) => {
    const ids = await householdUserIds(userId);
    const flow = (await getConsumptionVsSavings.execute({ days, groupBy: "total" }, { userId })) as Array<{
      income: number;
      consumption: number;
      savings: number;
    }>;
    const totals = flow[0] ?? { income: 0, consumption: 0, savings: 0 };
    const rows = await db
      .select({
        accountGroup: financialAccounts.accountGroup,
        userAccountGroup: financialAccounts.userAccountGroup,
        total: sql<string>`(-1 * sum(${transactions.amount}))::text`,
      })
      .from(transactions)
      .leftJoin(financialAccounts, eq(financialAccounts.id, transactions.accountId))
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, daysAgo(days)),
          sql`${transactions.amount} < 0`,
          eq(transactions.pending, false),
          spendKindWhere("savings"),
          ownTransactionsWhere(),
        ),
      )
      .groupBy(financialAccounts.accountGroup, financialAccounts.userAccountGroup)
      .orderBy(sql`sum(${transactions.amount}) asc`);
    const data = buildSavingsDestinationSlices({
      income: totals.income,
      consumption: totals.consumption,
      savingsOutflows: rows.map((row) => ({
        accountGroup: row.accountGroup,
        userAccountGroup: row.userAccountGroup,
        value: num(row.total),
      })),
    });
    return chartResult(
      { data },
      {
        type: "pie",
        title: "Savings destinations",
        subtitle: dateWindowLabel(days),
        description: "Cash retained plus retirement, brokerage, HSA, and other savings outflows.",
        freshness: await chartFreshness(userId, {
          days,
          exclusions: ["transfers", "income used for expenses"],
        }),
        emptyReason: `No retained cash or savings outflows found in ${dateWindowLabel(days).toLowerCase()}.`,
        collapseSmallSlices: true,
        data,
        format: "currency",
      },
    );
  },
};

const chartCashFlow: FinanceTool = {
  name: "chart_cash_flow",
  description:
    "Render a paired bar chart of inflow vs outflow per period. Use for 'income vs expenses over time'.",
  schema: z
    .object({
      days: z.number().int().min(14).max(730),
      groupBy: z.enum(["week", "month"]),
    })
    .strict(),
  execute: async ({ days, groupBy }, { userId }) => {
    const flow = (await findTool("get_cash_flow")!.execute({ days, groupBy }, { userId })) as Array<{
      period: string;
      inflow: number;
      outflow: number;
      net: number;
    }>;
    return chartResult(
      { data: flow },
      {
        type: "bar",
        title: `Cash flow per ${groupBy}`,
        subtitle: dateWindowLabel(days),
        description: "Income compared with non-transfer outflows.",
        freshness: await chartFreshness(userId, { days, exclusions: ["transfers"] }),
        seriesLabels: { inflow: "Income", outflow: "Outflow" },
        emptyReason: `No income or outflow transactions in ${dateWindowLabel(days).toLowerCase()} after excluding transfers.`,
        data: flow,
        xKey: "period",
        yKey: "inflow",
        yKey2: "outflow",
        format: "currency",
      },
    );
  },
};

const chartRecurringMerchants: FinanceTool = {
  name: "chart_recurring_merchants",
  description:
    "Render a bar chart of detected recurring consumption merchants by typical charge. Use for 'recurring spend', 'subscriptions chart', or 'what repeats each month'.",
  schema: z
    .object({
      days: z.number().int().min(30).max(730),
      limit: z.number().int().min(3).max(12),
    })
    .strict(),
  execute: async ({ days, limit }, { userId }) => {
    const recurring = (await getRecurringMerchants.execute({ days }, { userId })) as RecurringMerchant[];
    const data = recurring
      .filter((row) => row.active)
      .sort((a, b) => b.typicalAmount - a.typicalAmount)
      .slice(0, limit)
      .map((row) => ({
        merchant: row.merchant.length > 22 ? `${row.merchant.slice(0, 19)}...` : row.merchant,
        typicalAmount: row.typicalAmount,
        months: row.months,
      }));
    return chartResult(
      { data },
      {
        type: "bar",
        title: "Recurring spend",
        subtitle: dateWindowLabel(days),
        description: "Detected merchants with similar consumption charges across multiple months.",
        freshness: await chartFreshness(userId, { days, kind: "consumption" }),
        seriesLabels: { typicalAmount: "Typical charge" },
        emptyReason: `No recurring consumption merchants found in ${dateWindowLabel(days).toLowerCase()}. This needs at least two months of similar charges.`,
        data,
        xKey: "merchant",
        yKey: "typicalAmount",
        format: "currency",
      },
    );
  },
};

const chartTopMerchants: FinanceTool = {
  name: "chart_top_merchants",
  description:
    "Bar chart of top merchants by consumption spending over a window. Use for 'top merchants', 'where am I spending most', or merchant-level graphs.",
  schema: z.object({ days: z.number().int().min(7).max(730), limit: z.number().int().min(3).max(15) }).strict(),
  execute: async ({ days, limit }, { userId }) => {
    const rows = (await getTopMerchants.execute(
      { days, direction: "outflow", limit, kind: "consumption" },
      { userId },
    )) as Array<{ merchant: string; total: number }>;
    const data = rows.map((row) => ({
      merchant: row.merchant.length > 24 ? `${row.merchant.slice(0, 21)}...` : row.merchant,
      total: row.total,
    }));
    return chartResult(
      { data },
      {
        type: "bar",
        title: "Top merchants",
        subtitle: dateWindowLabel(days),
        description: describeExclusions("consumption"),
        freshness: await chartFreshness(userId, { days, kind: "consumption" }),
        seriesLabels: { total: "Spent" },
        emptyReason: `No merchant spending found in ${dateWindowLabel(days).toLowerCase()} after applying the exclusions.`,
        data,
        xKey: "merchant",
        yKey: "total",
        format: "currency",
      },
    );
  },
};

const chartBudgetStatus: FinanceTool = {
  name: "chart_budget_status",
  description:
    "Bar chart of this month's budget progress by category. Use for 'budget chart', 'what budgets are near/over', or category budget status.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const rows = (await checkBudgetStatus.execute({}, { userId })) as Array<{
      category: string;
      budget: number;
      spent: number;
      pct: number | null;
      status: string;
    }>;
    const data = rows
      .map((row) => ({
        category: row.category,
        spent: row.spent,
        budget: row.budget,
        pct: row.pct ?? 0,
        status: row.status,
      }))
      .sort((a, b) => b.pct - a.pct);
    return chartResult(
      { data },
      {
        type: "bar",
        title: "Budget progress",
        subtitle: "This month",
        description: "Consumption spending compared with category caps.",
        freshness: await chartFreshness(userId, { kind: "consumption" }),
        seriesLabels: { spent: "Spent", budget: "Budget" },
        emptyReason: "No budgets are configured yet.",
        data,
        xKey: "category",
        yKey: "spent",
        yKey2: "budget",
        format: "currency",
      },
    );
  },
};

const chartBalancesByType: FinanceTool = {
  name: "chart_balances_by_type",
  description:
    "Render a bar chart of account balances grouped by account type (depository/investment/credit/loan). Use for 'show me my balances broken out by kind of account'.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const rows = await db
      .select()
      .from(financialAccounts)
      .where(ownAccountsWhere(ids));
    const byType = new Map<string, number>();
    for (const a of rows) byType.set(a.type, (byType.get(a.type) ?? 0) + num(a.currentBalance));
    const data = [...byType.entries()].map(([type, balance]) => ({ type, balance }));
    return chartResult(
      { data },
      {
        type: "bar",
        title: "Balances by account type",
        description: "Current balances grouped by raw provider account type.",
        freshness: await chartFreshness(userId),
        seriesLabels: { balance: "Balance" },
        emptyReason: "No synced account balances are available yet.",
        data,
        xKey: "type",
        yKey: "balance",
        format: "currency",
      },
    );
  },
};

const getBalancesByGroup: FinanceTool = {
  name: "get_balances_by_group",
  description:
    "Total balance per account group (cash / credit / retirement / brokerage / hsa / loan / other / home / vehicle / land / other assets). Use this to understand 'how much cash do I have available', 'how much is locked in retirement', or how real assets contribute to net worth. Returns absolute values; credit/loan are owed (debt).",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const [rows, realAssetRows] = await Promise.all([
      db
        .select()
        .from(financialAccounts)
        .where(ownAccountsWhere(ids)),
      listRealAssetsForUser(userId),
    ]);
    const byGroup = new Map<string, { balance: number; accounts: number }>();
    for (const a of rows) {
      const g = effectiveGroup(a);
      const e = byGroup.get(g) ?? { balance: 0, accounts: 0 };
      e.balance += num(a.currentBalance);
      e.accounts += 1;
      byGroup.set(g, e);
    }
    for (const asset of realAssetRows) {
      if (asset.status !== "active" || !asset.currentValue) continue;
      const g = asset.kind === "other" ? "other assets" : asset.kind;
      const e = byGroup.get(g) ?? { balance: 0, accounts: 0 };
      e.balance += asset.currentValue.value;
      e.accounts += 1;
      byGroup.set(g, e);
    }
    return [...byGroup.entries()].map(([group, v]) => ({
      group,
      balance: v.balance,
      accounts: v.accounts,
    }));
  },
};

const chartBalancesByGroup: FinanceTool = {
  name: "chart_balances_by_group",
  description:
    "Render a bar chart of balances by account group. More useful than chart_balances_by_type when the user wants to see retirement vs brokerage vs cash separately.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const data = (await getBalancesByGroup.execute({}, { userId })) as Array<{
      group: string;
      balance: number;
    }>;
    return chartResult(
      { data },
      {
        type: "bar",
        title: "Balances by group",
        description: "Current balances grouped by finance role, honoring account overrides.",
        freshness: await chartFreshness(userId),
        seriesLabels: { balance: "Balance" },
        emptyReason: "No synced account balances are available yet.",
        data,
        xKey: "group",
        yKey: "balance",
        format: "currency",
      },
    );
  },
};

/* ------------------------------ budgets ------------------------------ */

const getBudgets: FinanceTool = {
  name: "get_budgets",
  description: "List the user's monthly budgets (category + monthly cap).",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const rows = await db.select().from(budgets).where(inArray(budgets.userId, ids));
    return rows.map((b) => ({
      id: b.id,
      category: b.category,
      monthly: num(b.monthlyAmount),
      currency: b.isoCurrencyCode,
    }));
  },
};

const checkBudgetStatus: FinanceTool = {
  name: "check_budget_status",
  description:
    "For each budget, compare this month's spending to the cap. Returns category, budget, spent, remaining, pct, status (under | near | over). Use whenever the user asks 'am I over budget', 'how am I doing on …'.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    const bs = await db.select().from(budgets).where(inArray(budgets.userId, ids));
    const spendByCat = await db
      .select({
        category: effectiveCategorySQL(),
        spent: sql<string>`abs(sum(${transactions.amount}))::text`,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, monthStart),
          sql`${transactions.amount} < 0`,
          eq(transactions.pending, false),
          spendKindWhere("consumption"),
          ownTransactionsWhere(),
        ),
      )
      .groupBy(effectiveCategorySQL());
    const spendMap = new Map(spendByCat.map((r) => [r.category, num(r.spent)]));
    return bs.map((b) => {
      const cap = num(b.monthlyAmount);
      const spent = spendMap.get(b.category) ?? 0;
      const pct = cap > 0 ? Math.round((spent / cap) * 1000) / 10 : null;
      const status = pct == null ? "n/a" : pct >= 100 ? "over" : pct >= 80 ? "near" : "under";
      return {
        category: b.category,
        budget: cap,
        spent,
        remaining: cap - spent,
        pct,
        status,
      };
    });
  },
};

/* ------------------------------ net worth history ------------------------------ */

const chartNetWorthHistory: FinanceTool = {
  name: "chart_net_worth_history",
  description:
    "Render a line chart of net worth over time from the daily snapshots. Use when the user asks 'how has my net worth changed', 'am I richer than X months ago', or 'show me my net worth trend'. Pass familyMember to chart the value of accounts held for that family member instead (e.g. a child's investments over time).",
  schema: z
    .object({ days: z.number().int().min(7).max(1825), familyMember: z.string().min(1).nullish() })
    .strict(),
  execute: async ({ days, familyMember }, { userId }) => {
    const ids = await householdUserIds(userId);
    const cutoff = new Date(Date.now() - days * 86400_000);
    if (familyMember) {
      const member = await findFamilyMember(ids, familyMember);
      if (!member) {
        const available = await listFamilyMembers(ids);
        return { error: `no family member named "${familyMember}"`, availableMembers: available.map((m) => m.name) };
      }
      const rows = await db
        .select({
          date: sql<string>`to_char(${familyMemberSnapshots.snapshotDate}, 'YYYY-MM-DD')`,
          value: familyMemberSnapshots.value,
        })
        .from(familyMemberSnapshots)
        .where(and(eq(familyMemberSnapshots.memberId, member.id), gte(familyMemberSnapshots.snapshotDate, cutoff)))
        .orderBy(familyMemberSnapshots.snapshotDate);
      const data = rows.map((r) => ({ date: r.date, net: num(r.value) }));
      return chartResult(
        { data },
        {
          type: "line",
          title: `${member.name} — account value`,
          subtitle: dateWindowLabel(days),
          description: `Daily value of accounts held for ${member.name}.`,
          freshness: await chartFreshness(userId, { days, exclusions: [] }),
          seriesLabels: { net: "Value" },
          emptyReason: `No snapshots for ${member.name} yet. Tag their accounts and run the snapshot backfill to populate this chart.`,
          data,
          xKey: "date",
          yKey: "net",
          format: "currency",
        },
      );
    }
    const rows = await db
      .select({
        // Force a text result; SQL DATE through node-postgres can confuse Drizzle.
        date: sql<string>`to_char(${netWorthSnapshots.snapshotDate}, 'YYYY-MM-DD')`,
        net: netWorthSnapshots.netWorth,
        assets: netWorthSnapshots.assets,
        liabilities: netWorthSnapshots.liabilities,
      })
      .from(netWorthSnapshots)
      .where(and(inArray(netWorthSnapshots.userId, ids), gte(netWorthSnapshots.snapshotDate, cutoff)))
      .orderBy(netWorthSnapshots.snapshotDate);
    const data = rows.map((r) => ({
      date: r.date,
      net: num(r.net),
      assets: num(r.assets),
      liabilities: num(r.liabilities),
    }));
    return chartResult(
      { data },
      {
        type: "line",
        title: "Net worth",
        subtitle: dateWindowLabel(days),
        description: "Daily snapshots of assets minus debts.",
        freshness: await chartFreshness(userId, { days, exclusions: [] }),
        seriesLabels: { net: "Net worth" },
        emptyReason: "No net-worth snapshots yet. Sync accounts and run the snapshot backfill to populate this chart.",
        data,
        xKey: "date",
        yKey: "net",
        format: "currency",
      },
    );
  },
};

/* ------------------------------ predictive cash flow ------------------------------ */

const projectCashFlow: FinanceTool = {
  name: "project_cash_flow",
  description:
    "Project the next N days of inflows and outflows based on recurring transactions and current balance. Useful for 'will I have enough cash for rent', 'what's my projected balance'.",
  schema: z
    .object({
      days: z.number().int().min(7).max(180),
      accountId: z.string().uuid().nullish(),
    })
    .strict(),
  execute: async ({ days, accountId }, { userId }) => {
    const ids = await householdUserIds(userId);
    // Recurring rows in last 120d → predict each will repeat at its cadence.
    const since = new Date(Date.now() - 120 * 86400_000);
    const rows = await db
      .select({
        id: transactions.id,
        amount: transactions.amount,
        date: transactions.date,
        cadence: transactions.recurrenceCadence,
        merchant: transactions.merchantName,
        name: transactions.name,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.userId, ids),
          gte(transactions.date, since),
          eq(transactions.isRecurring, true),
          eq(transactions.isTransfer, false),
          ownTransactionsWhere(),
        ),
      );
    const now = new Date();
    const cutoff = new Date(Date.now() + days * 86400_000);
    type Forecast = { date: Date; amount: number; merchant: string };
    const events: Forecast[] = [];
    const byKey = new Map<string, { last: Date; amount: number; cadence: string; merchant: string }>();
    for (const r of rows) {
      const k = (r.merchant ?? r.name).toLowerCase().slice(0, 64);
      const cur = byKey.get(k);
      if (!cur || r.date > cur.last) {
        byKey.set(k, {
          last: r.date,
          amount: Number(r.amount),
          cadence: r.cadence ?? "monthly",
          merchant: r.merchant ?? r.name,
        });
      }
    }
    for (const v of byKey.values()) {
      const stepDays =
        v.cadence === "weekly" ? 7
          : v.cadence === "biweekly" ? 14
          : v.cadence === "quarterly" ? 91
          : v.cadence === "annual" ? 365
          : 30;
      let next = new Date(v.last.getTime() + stepDays * 86400_000);
      while (next <= cutoff) {
        if (next >= now) events.push({ date: next, amount: v.amount, merchant: v.merchant });
        next = new Date(next.getTime() + stepDays * 86400_000);
      }
    }
    events.sort((a, b) => a.date.getTime() - b.date.getTime());

    // Current spendable balance.
    const accts = await db
      .select()
      .from(financialAccounts)
      .where(
        accountId
          ? and(inArray(financialAccounts.userId, ids), eq(financialAccounts.id, accountId))
          : and(ownAccountsWhere(ids), eq(financialAccounts.type, "depository")),
      );
    const startBalance = accts.reduce((s, a) => s + num(a.currentBalance), 0);
    let running = startBalance;
    const series = events.map((e) => {
      running += e.amount;
      return {
        date: e.date.toISOString().slice(0, 10),
        merchant: e.merchant,
        amount: e.amount,
        projectedBalance: Math.round(running * 100) / 100,
      };
    });
    return {
      startBalance,
      projectedEndBalance: running,
      events: series,
      windowDays: days,
    };
  },
};

/* ------------------------------ alerts (read-only surface) ------------------------------ */

const getAlerts: FinanceTool = {
  name: "get_alerts",
  description:
    "Read recent alerts (large transactions, budget overruns, low balances). Useful for 'anything worth my attention'.",
  schema: z.object({ limit: z.number().int().min(1).max(50) }).strict(),
  execute: async ({ limit }, { userId }) => {
    const ids = await householdUserIds(userId);
    const rows = await db
      .select()
      .from(alertsTable)
      .where(inArray(alertsTable.userId, ids))
      .orderBy(desc(alertsTable.createdAt))
      .limit(limit);
    return rows.map((a) => ({
      id: a.id,
      kind: a.kind,
      title: a.title,
      body: a.body,
      created: a.createdAt,
      read: a.readAt != null,
    }));
  },
};

/* ------------------------------ category mutations (write tools) ------------------------------ */

const setTransactionCategory: FinanceTool = {
  name: "set_transaction_category",
  mutates: true,
  description:
    "Set or change the category and subcategory on a single transaction. Both must come from the household's category list (see list_categories); add a new one with edit_categories first if the user wants one that doesn't exist. Use after the user asks to fix a categorization (e.g. 'mark that as travel'). Pass category null to clear the override and fall back to the AI guess.",
  schema: z
    .object({
      transactionId: z.string().uuid(),
      category: z.string().min(1).max(64).nullish(),
      subcategory: z.string().max(64).nullish(),
    })
    .strict(),
  execute: async ({ transactionId, category, subcategory }, { userId }) => {
    const ids = await householdUserIds(userId);
    // Clearing the manual category also clears the manual transfer flag that came with it.
    let values: { overrideCategory: string | null; overrideSubcategory: string | null; overrideIsTransfer: boolean | null } = {
      overrideCategory: null,
      overrideSubcategory: null,
      overrideIsTransfer: null,
    };
    if (category != null) {
      const tree = await getTaxonomy(userId);
      const resolved = resolveCategory(tree, category, subcategory);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const isTransfer = tree.find((c) => c.name === resolved.category)?.kind === "transfer";
      values = { overrideCategory: resolved.category, overrideSubcategory: resolved.subcategory, overrideIsTransfer: isTransfer };
    }
    const r = await db
      .update(transactions)
      .set(values)
      .where(and(inArray(transactions.userId, ids), eq(transactions.id, transactionId)))
      .returning({ id: transactions.id });
    return { ok: r.length > 0, updated: r.length, category: values.overrideCategory, subcategory: values.overrideSubcategory };
  },
};

const bulkSetCategoryByMerchant: FinanceTool = {
  name: "bulk_set_category_by_merchant",
  mutates: true,
  description:
    "Re-categorize every transaction whose merchant or description matches a substring, with a category and optional subcategory from the household's list (see list_categories). Useful for 'put all my Spotify charges under Streaming' or 'tag everything from Whole Foods as Groceries'. Returns how many rows were updated.",
  schema: z
    .object({
      matchSubstring: z.string().min(2).max(120),
      category: z.string().min(1).max(64),
      subcategory: z.string().max(64).nullish(),
    })
    .strict(),
  execute: async ({ matchSubstring, category, subcategory }, { userId }) => {
    const ids = await householdUserIds(userId);
    const tree = await getTaxonomy(userId);
    const resolved = resolveCategory(tree, category, subcategory);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const isTransfer = tree.find((c) => c.name === resolved.category)?.kind === "transfer";
    const r = await db
      .update(transactions)
      .set({ overrideCategory: resolved.category, overrideSubcategory: resolved.subcategory, overrideIsTransfer: isTransfer })
      .where(
        and(
          inArray(transactions.userId, ids),
          sql`(coalesce(${transactions.merchantName},'') ilike ${`%${matchSubstring}%`}
               or coalesce(${transactions.name},'') ilike ${`%${matchSubstring}%`})`,
        ),
      )
      .returning({ id: transactions.id });
    return { ok: r.length > 0, updated: r.length, category: resolved.category, subcategory: resolved.subcategory, matchSubstring };
  },
};

const runCategorization: FinanceTool = {
  name: "run_categorization",
  mutates: true,
  description:
    "Write tool: run the categorizer for the user's transactions. Use mode='uncategorized' to classify only rows without a category; use mode='all' only when the user explicitly asks to recategorize everything because it overwrites AI categories while preserving manual overrides. When the user has AI categorization turned off, the model is never called: mode='uncategorized' only copies each payee's last manual category, and mode='all' is refused.",
  schema: z
    .object({
      mode: z.enum(["uncategorized", "all"]),
      limit: z.number().int().min(1).max(1000),
    })
    .strict(),
  execute: async ({ mode, limit }, { userId }) => {
    try {
      const report =
        mode === "all"
          ? await recategorizeAll(userId, { limit })
          : await categorizeUncategorized(userId, { limit });
      return { ok: true, mode, ...report };
    } catch (e) {
      return { ok: false, mode, error: e instanceof Error ? e.message : "categorization failed" };
    }
  },
};

/* ------------------------------ transaction import (write tool) ------------------------------ */

type ImportArgs = { accountId: string; rows: ImportRow[]; allowOverlap?: boolean | null };

const importTransactions: FinanceTool = {
  name: "import_transactions",
  mutates: true,
  description:
    "Write tool: backfill historical transactions (e.g. parsed from bank/card statements) into one account — the same pipeline as Dashboard → Transactions → Import, so re-sending the same rows is a no-op. Amounts are SIGNED: money out negative, money in positive (on a credit card a payment is positive). Give every row a stable `reference` (statement ref # or a deterministic sequence) so identical same-day charges stay distinct. Card payments / transfers should be included; they are flagged as transfers automatically. Up to 5000 rows per call. Guard: imported rows cannot be matched against rows the live bank feed delivered, so by default rows dated on or after the account's first feed-synced transaction (`firstSyncedDate` in the result) are NOT imported and are reported as `overlapSkipped` — trim the backfill to end before that date. Set allowOverlap=true only if the user confirms those rows are missing from the feed.",
  schema: z
    .object({
      accountId: z.string().uuid(),
      rows: z.array(importRowSchema).min(1).max(5000),
      allowOverlap: z.boolean().nullish(),
    })
    .strict(),
  auditArgs: ({ accountId, rows, allowOverlap }: ImportArgs) => ({
    accountId,
    rowCount: rows.length,
    firstDate: rows.reduce((m, r) => (r.date < m ? r.date : m), rows[0].date),
    lastDate: rows.reduce((m, r) => (r.date > m ? r.date : m), rows[0].date),
    allowOverlap: allowOverlap ?? false,
  }),
  execute: async ({ accountId, rows, allowOverlap }: ImportArgs, { userId }) => {
    const ids = await householdUserIds(userId);
    const account = await loadImportAccount(accountId);
    if (!account || !ids.includes(account.userId)) return { ok: false, error: "account not found" };

    const first = await firstSyncedDate(account.id);
    const cutoff = first ? utcDay(first) : null;
    const overlapping = cutoff && !allowOverlap ? rows.filter((r) => utcDay(new Date(r.date)) >= cutoff) : [];
    const toInsert = overlapping.length ? rows.filter((r) => !overlapping.includes(r)) : rows;

    const { inserted, skipped } = toInsert.length
      ? await insertImportRows(account, toInsert)
      : { inserted: 0, skipped: 0 };

    if (inserted > 0) {
      // Same follow-ups as the dashboard import: refresh net worth and
      // categorize the new rows in the background.
      void snapshotNetWorthForUser(account.userId).catch((e) =>
        console.error("[import_transactions] snapshot failed:", e),
      );
      void categorizeUncategorized(account.userId).catch((e) =>
        console.error("[import_transactions] categorize failed:", e),
      );
    }

    return {
      ok: true,
      accountId: account.id,
      received: rows.length,
      inserted,
      duplicatesSkipped: skipped,
      overlapSkipped: overlapping.length,
      firstSyncedDate: cutoff,
      overlapSample: overlapping.slice(0, 10).map((r) => ({ date: r.date, amount: r.amount, name: r.name })),
    };
  },
};

const getInsights: FinanceTool = {
  name: "get_insights",
  description:
    "Read the latest AI-generated insights for the user (auto-suggested savings tips, anomalies, budget warnings). These are produced in the background after every sync. Useful for 'what should I be paying attention to' / 'any suggestions'.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const rows = await db
      .select()
      .from(aiInsights)
      .where(and(inArray(aiInsights.userId, ids), sql`${aiInsights.dismissedAt} is null`))
      .orderBy(desc(aiInsights.generatedAt))
      .limit(20);
    return rows.map((r) => ({
      kind: r.kind,
      severity: r.severity,
      title: r.title,
      body: r.body,
      generated: r.generatedAt,
    }));
  },
};

/* ------------------------------ account group override ------------------------------ */

const setAccountGroup: FinanceTool = {
  name: "set_account_group",
  mutates: true,
  description:
    "Reclassify an account into a different group for ALL subsequent analysis (balances, net-worth-by-group, charts). Useful when the user holds something at a brokerage but conceptually treats it like cash/savings — e.g. 'treat my Fidelity brokerage as cash going forward'. Allowed groups: cash | credit | retirement | brokerage | hsa | loan | other. Pass `clear` to remove the override and fall back to the system-assigned group. The change is persistent across conversations.",
  schema: z
    .object({
      accountId: z.string().uuid(),
      group: z.enum([...ACCOUNT_GROUPS, "clear"]),
    })
    .strict(),
  execute: async ({ accountId, group }, { userId }) => {
    const ids = await householdUserIds(userId);
    const value = group === "clear" ? null : (group as AccountGroup);
    const r = await db
      .update(financialAccounts)
      .set({ userAccountGroup: value })
      .where(and(inArray(financialAccounts.userId, ids), eq(financialAccounts.id, accountId)))
      .returning({
        id: financialAccounts.id,
        name: financialAccounts.name,
        systemGroup: financialAccounts.accountGroup,
        userOverride: financialAccounts.userAccountGroup,
      });
    if (r.length === 0) return { ok: false, error: "account not found" };
    return {
      ok: true,
      account: r[0].name,
      systemGroup: r[0].systemGroup,
      userOverride: r[0].userOverride,
      effectiveGroup: r[0].userOverride ?? r[0].systemGroup,
    };
  },
};

/* ------------------------------ family members (held-for accounts) ------------------------------ */

const setAccountHeldFor: FinanceTool = {
  name: "set_account_held_for",
  mutates: true,
  description:
    "Tag an account as held for a family member (e.g. a child's 529 or UTMA). The member is created if they don't exist yet. Held-for accounts are excluded from the user's net worth, allocations, and cash-flow analysis; contributions into them count as irreversible gifts. Pass heldFor='clear' to return the account to the user's own money. Net-worth history is rebuilt so charts stay consistent. The change is persistent.",
  schema: z
    .object({
      accountId: z.string().uuid(),
      heldFor: z.string().min(1),
    })
    .strict(),
  execute: async ({ accountId, heldFor }, { userId }) => {
    const ids = await householdUserIds(userId);
    let member: { id: string; name: string } | null = null;
    if (heldFor.toLowerCase() !== "clear") {
      member = await findFamilyMember(ids, heldFor);
      if (!member) {
        const [created] = await db
          .insert(familyMembers)
          .values({ userId, name: heldFor.trim() })
          .returning({ id: familyMembers.id, name: familyMembers.name });
        member = created;
      }
    }
    const r = await db
      .update(financialAccounts)
      .set({ heldForId: member?.id ?? null, updatedAt: new Date() })
      .where(and(inArray(financialAccounts.userId, ids), eq(financialAccounts.id, accountId)))
      .returning({ id: financialAccounts.id, name: financialAccounts.name, userId: financialAccounts.userId });
    if (r.length === 0) return { ok: false, error: "account not found" };
    // Rebuild history for the account's owner so net-worth and member charts
    // reflect the tag retroactively instead of showing a cliff on tag day.
    await backfillNetWorth(r[0].userId, 365);
    return {
      ok: true,
      account: r[0].name,
      heldFor: member?.name ?? null,
      note: member
        ? `${r[0].name} is now held for ${member.name}; excluded from the user's net worth. History rebuilt.`
        : `${r[0].name} is the user's own money again. History rebuilt.`,
    };
  },
};

const getFamilyMembers: FinanceTool = {
  name: "get_family_members",
  description:
    "List family members and the accounts held for each (a child's 529/UTMA etc.) with total value. Use for 'how much do the kids have', 'list Emma's accounts', or before set_account_held_for / get_portfolio_summary(familyMember).",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const ids = await householdUserIds(userId);
    const members = await listFamilyMembers(ids);
    const accounts = await db
      .select()
      .from(financialAccounts)
      .where(
        and(activeAccountsWhere(ids), sql`${financialAccounts.heldForId} is not null`),
      );
    return members.map((m) => {
      const own = accounts.filter((a) => a.heldForId === m.id);
      return {
        id: m.id,
        name: m.name,
        totalValue: own.reduce((s, a) => s + num(a.currentBalance), 0),
        accounts: own.map((a) => ({
          id: a.id,
          name: a.name,
          type: a.type,
          group: effectiveGroup(a),
          balance: num(a.currentBalance),
          currency: a.isoCurrencyCode,
        })),
      };
    });
  },
};

/* ------------------------------ long-term memory ------------------------------ */

const remember: FinanceTool = {
  name: "remember",
  mutates: true,
  description:
    "Save a long-term note about the user that you can recall in future conversations. Use for: preferences ('treats Fidelity as cash'), goals ('saving for house in 5 years'), facts they want you to know ('partner's name is Sam'), or context that should persist. Pass an optional stable `key` to upsert (e.g. 'fidelity-as-cash', 'savings-goal'); without a key, a new memory is created. Keep `content` concise — one or two sentences.",
  schema: z
    .object({
      content: z.string().min(2).max(2000),
      key: z.string().min(1).max(80).nullish(),
      pinned: z.boolean(),
    })
    .strict(),
  execute: async ({ content, key, pinned }, { userId }) => {
    if (key) {
      const existing = await db
        .select()
        .from(assistantMemories)
        .where(and(eq(assistantMemories.userId, userId), eq(assistantMemories.key, key)))
        .limit(1);
      if (existing[0]) {
        await db
          .update(assistantMemories)
          .set({ content, pinned })
          .where(eq(assistantMemories.id, existing[0].id));
        return { ok: true, id: existing[0].id, key, action: "updated" };
      }
    }
    const [m] = await db
      .insert(assistantMemories)
      .values({ userId, content, key, pinned })
      .returning({ id: assistantMemories.id });
    return { ok: true, id: m.id, key, action: "created" };
  },
};

const recall: FinanceTool = {
  name: "recall",
  description:
    "Search the user's long-term memories. Pass a `query` substring to filter by content; pass null to list all (newest first, pinned first). Call this when the user references something they might have told you before, or when you want to personalize an answer.",
  schema: z
    .object({
      query: z.string().nullish(),
      limit: z.number().int().min(1).max(50),
    })
    .strict(),
  execute: async ({ query, limit }, { userId }) => {
    const conds = [eq(assistantMemories.userId, userId)];
    if (query && query.trim()) {
      conds.push(
        or(
          ilike(assistantMemories.content, `%${query}%`),
          ilike(assistantMemories.key, `%${query}%`),
        )!,
      );
    }
    const rows = await db
      .select()
      .from(assistantMemories)
      .where(and(...conds))
      .orderBy(desc(assistantMemories.pinned), desc(assistantMemories.createdAt))
      .limit(limit);
    // Best-effort touch of accessedAt; ignored on error.
    if (rows.length > 0) {
      await db
        .update(assistantMemories)
        .set({ accessedAt: new Date() })
        .where(inArray(assistantMemories.id, rows.map((r) => r.id)))
        .catch(() => {});
    }
    return rows.map((m) => ({
      id: m.id,
      key: m.key,
      content: m.content,
      pinned: m.pinned,
      created: m.createdAt,
    }));
  },
};

const forget: FinanceTool = {
  name: "forget",
  mutates: true,
  description:
    "Delete a saved memory by id or by key. Use when the user asks you to forget something, or to remove a stale fact. Provide exactly one of `id` or `key`.",
  schema: z
    .object({
      id: z.string().uuid().nullish(),
      key: z.string().min(1).max(80).nullish(),
    })
    .strict(),
  execute: async ({ id, key }, { userId }) => {
    if (!id && !key) return { ok: false, error: "id or key required" };
    const conds = [eq(assistantMemories.userId, userId)];
    if (id) conds.push(eq(assistantMemories.id, id));
    else if (key) conds.push(eq(assistantMemories.key, key));
    const r = await db
      .delete(assistantMemories)
      .where(and(...conds))
      .returning({ id: assistantMemories.id });
    return { ok: r.length > 0, deleted: r.length };
  },
};

const listCategories: FinanceTool = {
  name: "list_categories",
  description:
    "List the household's category list: each category with its kind (spending | saving | income | transfer = not counted) and its subcategories, with how many transactions use each. Also lists category names transactions still use that aren't on the list (from before the list existed). Use before setting categories, and when the user asks 'what categories do I have'.",
  schema: z.object({}).strict(),
  execute: async (_args, { userId }) => {
    const tree = await getTaxonomy(userId);
    const usage = await categoryUsage(userId);
    const count = (c: string, s?: string | null) =>
      usage.filter((u) => u.category === c && (s === undefined || u.subcategory === s)).reduce((n, u) => n + u.count, 0);
    const known = new Set(tree.map((c) => c.name));
    const notOnList = new Map<string, number>();
    for (const u of usage) if (!known.has(u.category)) notOnList.set(u.category, (notOnList.get(u.category) ?? 0) + u.count);
    return {
      categories: tree.map((c) => ({
        name: c.name,
        kind: c.kind,
        transactions: count(c.name),
        withoutSubcategory: count(c.name, null),
        subcategories: c.subcategories.map((sc) => ({ name: sc.name, transactions: count(c.name, sc.name) })),
      })),
      notOnList: [...notOnList.entries()].sort((a, b) => b[1] - a[1]).map(([name, transactions]) => ({ name, transactions })),
    };
  },
};

const setAiCategorizationTool: FinanceTool = {
  name: "set_ai_categorization",
  mutates: true,
  description:
    "Write tool: turn AI categorization on or off for the user. Off: the AI is never called; new transactions from a payee the user has categorized before get that payee's last manual category, and others stay uncategorized for the user. Existing AI categories stay as unreviewed placeholders either way.",
  schema: z.object({ enabled: z.boolean() }).strict(),
  execute: async ({ enabled }, { userId }) => {
    await setAiCategorization(userId, enabled);
    return { ok: true, aiCategorization: enabled };
  },
};

const setPayeeReview: FinanceTool = {
  name: "set_payee_review",
  mutates: true,
  description:
    "Write tool: change a payee's settings. alwaysReview=true means its new transactions never copy its last category and wait for a manual one — for payees whose category varies (Amazon, Zelle to different people, checks). note saves what the payee is, in the user's words (empty string clears it). `payee` is the payee key from list_payees (the lowercased merchant, else description); matching is exact.",
  schema: z
    .object({
      payee: z.string().min(1).max(500),
      alwaysReview: z.boolean().nullish(),
      note: z.string().max(500).nullish(),
    })
    .strict(),
  execute: async ({ payee, alwaysReview, note }, { userId }) => {
    if (alwaysReview == null && note == null) return { ok: false, error: "Pass alwaysReview, note, or both." };
    if (alwaysReview != null) await setAlwaysReview(userId, payee, alwaysReview);
    if (note != null) await setPayeeNote(userId, payee, note);
    return { ok: true, payee: payee.trim().toLowerCase(), alwaysReview: alwaysReview ?? undefined, note: note ?? undefined };
  },
};

const listPayeesTool: FinanceTool = {
  name: "list_payees",
  description:
    "List payees (lowercased merchant, else description) with total outflow and inflow, transaction count, date range, how their categories were set (manual = by the user, unreviewed = AI / earlier review / bank, lastChoice = copied from the user's last pick, needs = none), their current categories with counts, the always-review flag and the user's note. Biggest money first. show: attention (has unreviewed or uncategorized, not always-review) | done | review (always-review payees) | all. since: YYYY-MM-DD.",
  schema: z
    .object({
      show: z.enum(["attention", "done", "review", "all"]).nullish(),
      since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      search: z.string().max(120).nullish(),
      limit: z.number().int().min(1).max(500).nullish(),
      offset: z.number().int().min(0).nullish(),
    })
    .strict(),
  execute: async ({ show, since, search, limit, offset }, { userId }) =>
    listPayees(userId, { show: show ?? "attention", since, search, limit: limit ?? 50, offset: offset ?? 0 }),
};

const categorizePayeeTool: FinanceTool = {
  name: "categorize_payee",
  mutates: true,
  description:
    "Write tool: set a category and optional subcategory (from list_categories) on EVERY transaction of a payee, as the user's own choice; it also becomes the payee's default for new transactions unless the payee is always-review. Only do this when the user has said what the payee's category is. `payee` is the key from list_payees.",
  schema: z
    .object({
      payee: z.string().min(1).max(500),
      category: z.string().min(1).max(64),
      subcategory: z.string().min(1).max(64).nullish(),
    })
    .strict(),
  execute: async ({ payee, category, subcategory }, { userId }) => categorizePayee(userId, payee, category, subcategory ?? null),
};

const listTripsTool: FinanceTool = {
  name: "list_trips",
  description:
    "List the household's trips (e.g. \"2026-11 NYC\") with start/end dates, number of tagged transactions, total spend (money out minus refunds, transfers excluded; positive = spent) and spend by category › subcategory. Pass `trip` (id or exact name) to also get that trip's tagged transactions; add `candidates: true` to get transactions from the trip's dates ±1 day (or matching `search` across all dates) so you can propose which to tag.",
  schema: z
    .object({
      trip: z.string().min(1).max(120).nullish(),
      candidates: z.boolean().nullish(),
      search: z.string().min(1).max(120).nullish(),
    })
    .strict(),
  execute: async ({ trip, candidates, search }, { userId }) => {
    if (!trip) return { trips: await listTrips(userId) };
    const found = await resolveTrip(userId, trip);
    if (!found) return { ok: false, error: `No trip called “${trip}”. Use list_trips to see them.` };
    const detail = await getTrip(userId, found.id);
    if (!candidates && !search) return detail;
    const c = await tripCandidates(userId, found.id, { search });
    return { ...detail, candidates: c.ok ? c.transactions.filter((x) => x.tripId !== found.id) : [], candidateWindow: c.ok ? c.window : null };
  },
};

const editTripsTool: FinanceTool = {
  name: "edit_trips",
  mutates: true,
  description:
    "Write tool: manage trips. action='add' creates a trip (name required, e.g. \"2026-11 NYC\"; startDate/endDate YYYY-MM-DD optional). action='update' changes a trip's name, dates or notes (`trip` = id or exact name; pass null to clear a date). action='delete' removes a trip; its transactions keep their categories and just lose the tag. Only do this when the user asked for the trip.",
  schema: z
    .object({
      action: z.enum(["add", "update", "delete"]),
      trip: z.string().min(1).max(120).nullish(),
      name: z.string().min(1).max(80).nullish(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      notes: z.string().max(500).nullish(),
    })
    .strict(),
  execute: async ({ action, trip, name, startDate, endDate, notes }, { userId }) => {
    if (action === "add") {
      if (!name) return { ok: false, error: "add needs name." };
      return createTrip(userId, { name, startDate: startDate ?? null, endDate: endDate ?? null, notes: notes ?? null });
    }
    if (!trip) return { ok: false, error: `${action} needs trip (id or name).` };
    const found = await resolveTrip(userId, trip);
    if (!found) return { ok: false, error: `No trip called “${trip}”.` };
    if (action === "delete") return deleteTrip(userId, found.id);
    const input: { name?: string; startDate?: string | null; endDate?: string | null; notes?: string | null } = {};
    if (name != null) input.name = name;
    if (startDate !== undefined) input.startDate = startDate;
    if (endDate !== undefined) input.endDate = endDate;
    if (notes !== undefined) input.notes = notes;
    if (Object.keys(input).length === 0) return { ok: false, error: "update needs name, startDate, endDate or notes." };
    return updateTrip(userId, found.id, input);
  },
};

const setTransactionTripTool: FinanceTool = {
  name: "set_transaction_trip",
  mutates: true,
  description:
    "Write tool: tag transactions with a trip (any category — meals, outings and shopping on the trip count too), or clear the tag with trip=null. `trip` is a trip id or exact name from list_trips; transactionIds come from search_transactions, get_recent_transactions or list_trips candidates. A transaction belongs to at most one trip; tagging moves it. Only tag what the user confirmed belongs to the trip.",
  schema: z
    .object({
      trip: z.string().min(1).max(120).nullable(),
      transactionIds: z.array(z.string().uuid()).min(1).max(500),
    })
    .strict(),
  execute: async ({ trip, transactionIds }, { userId }) => {
    let tripId: string | null = null;
    let tripName: string | null = null;
    if (trip) {
      const found = await resolveTrip(userId, trip);
      if (!found) return { ok: false, error: `No trip called “${trip}”. Create it with edit_trips first.` };
      tripId = found.id;
      tripName = found.name;
    }
    const r = await setTransactionsTrip(userId, tripId, transactionIds);
    return r.ok ? { ...r, trip: tripName } : r;
  },
};

const editCategories: FinanceTool = {
  name: "edit_categories",
  mutates: true,
  description:
    "Write tool: change the household's category list. action='add' adds a category (with kind) or, with parent, a subcategory. action='rename' renames one; renaming onto an existing name merges them. action='merge' moves every transaction, rule, budget and alert using it into `into` (a category, or category + subcategory) and removes it. action='delete' removes an unused one. action='set_kind' changes how a top-level category counts (spending | saving | income | transfer). Renames and merges update every transaction that uses the name. Name a subcategory with both `category` and `subcategory`.",
  schema: z
    .object({
      action: z.enum(["add", "rename", "merge", "delete", "set_kind"]),
      category: z.string().min(1).max(64),
      subcategory: z.string().min(1).max(64).nullish(),
      newName: z.string().min(1).max(64).nullish(),
      kind: z.enum(["spending", "saving", "income", "transfer"]).nullish(),
      intoCategory: z.string().min(1).max(64).nullish(),
      intoSubcategory: z.string().min(1).max(64).nullish(),
    })
    .strict(),
  execute: async ({ action, category, subcategory, newName, kind, intoCategory, intoSubcategory }, { userId }) => {
    const tree = await getTaxonomy(userId);
    if (action === "add") {
      if (subcategory) return addCategory(userId, { name: subcategory, parent: category });
      return addCategory(userId, { name: category, kind: kind ?? "spending" });
    }
    const resolved = resolveCategory(tree, category, subcategory);
    if (!resolved.ok) return resolved;
    const node = tree.find((c) => c.name === resolved.category)!;
    const id = resolved.subcategory ? node.subcategories.find((x) => x.name === resolved.subcategory)!.id : node.id;
    if (action === "rename") {
      if (!newName) return { ok: false, error: "rename needs newName." };
      return renameCategory(userId, id, newName);
    }
    if (action === "merge") {
      if (!intoCategory) return { ok: false, error: "merge needs intoCategory." };
      return mergeInto(userId, id, { category: intoCategory, subcategory: intoSubcategory ?? null });
    }
    if (action === "delete") return deleteCategory(userId, id);
    if (resolved.subcategory) return { ok: false, error: "Only a top-level category has a kind." };
    if (!kind) return { ok: false, error: "set_kind needs kind." };
    return setCategoryKind(userId, id, kind);
  },
};

export const financeTools: FinanceTool[] = [
  getAccounts,
  getRecentTransactions,
  searchTransactions,
  getSpendingByCategory,
  getHoldings,
  getRecurringMerchants,
  getNetWorth,
  getTopMerchants,
  getLargestTransactions,
  getCashFlow,
  comparePeriods,
  getPortfolioSummary,
  getBalancesByGroup,
  chartSpendingTrend,
  chartCategoryBreakdown,
  chartSavingsDestinations,
  chartCashFlow,
  chartRecurringMerchants,
  chartTopMerchants,
  chartBudgetStatus,
  chartBalancesByType,
  chartBalancesByGroup,
  getBudgets,
  checkBudgetStatus,
  chartNetWorthHistory,
  projectCashFlow,
  getAlerts,
  getConsumptionVsSavings,
  chartConsumptionVsSavings,
  setTransactionCategory,
  bulkSetCategoryByMerchant,
  runCategorization,
  importTransactions,
  listCategories,
  editCategories,
  setAiCategorizationTool,
  setPayeeReview,
  listPayeesTool,
  categorizePayeeTool,
  listTripsTool,
  editTripsTool,
  setTransactionTripTool,
  getInsights,
  setAccountGroup,
  setAccountHeldFor,
  getFamilyMembers,
  remember,
  recall,
  forget,
];

export function findTool(name: string): FinanceTool | undefined {
  return financeTools.find((t) => t.name === name);
}
