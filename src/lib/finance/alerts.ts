import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { notArchivedWhere } from "@/lib/finance/accountScope";
import {
  alertRules,
  alerts as alertsTable,
  transactions,
  financialAccounts,
  budgets,
  connections,
} from "@/lib/db/schema";
import {
  effectiveCategorySQL,
  effectiveIsTransferSQL,
  findTool,
  spendKindWhere,
  type RecurringMerchant,
} from "@/lib/finance/tools";
import { householdUserIds } from "@/lib/household";
import { describeStaleInstitution, staleInstitutionsForUsers } from "@/lib/finance/accountFreshness";

export const ALERT_KINDS = [
  "large_tx",
  "category_overspend",
  "low_balance",
  "recurring_price_increase",
  "card_dormant",
  "sync_stale",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/**
 * Evaluate every active rule for a user and persist any new alerts.
 * Idempotent per dedupe key — each evaluator scopes its key to the thing it
 * alerts about (a transaction, a category-month, an account-day, a price
 * change), so re-running rules never repeats an alert.
 */
export async function evaluateAlerts(userId: string) {
  const rules = await db
    .select()
    .from(alertRules)
    .where(and(eq(alertRules.userId, userId), eq(alertRules.enabled, true)));
  if (rules.length === 0) return;

  for (const rule of rules) {
    try {
      if (rule.kind === "large_tx") await evaluateLargeTx(userId, rule);
      else if (rule.kind === "category_overspend") await evaluateOverspend(userId, rule);
      else if (rule.kind === "low_balance") await evaluateLowBalance(userId, rule);
      else if (rule.kind === "card_dormant") await evaluateCardDormant(userId, rule);
      else if (rule.kind === "sync_stale") await evaluateSyncStale(userId, rule);
      else if (rule.kind === "recurring_price_increase") await evaluatePriceIncrease(userId, rule);
    } catch (e) {
      console.error("[alerts] rule eval failed", rule.id, e);
    }
  }
}

async function emit(opts: {
  userId: string;
  ruleId: string;
  kind: string;
  title: string;
  body?: string;
  meta?: Record<string, unknown>;
  dedupeKey: string;
}) {
  // Dedupe on the key alone. A time window here used to re-fire alerts: large
  // transactions are scanned over a 3-day lookback (so a 24h window alerted on
  // the same transaction up to three times) and a budget overrun, keyed by
  // month, alerted again every day for the rest of the month.
  const existing = await db
    .select({ id: alertsTable.id })
    .from(alertsTable)
    .where(
      and(
        eq(alertsTable.userId, opts.userId),
        eq(alertsTable.kind, opts.kind),
        sql`${alertsTable.meta} ->> 'dedupeKey' = ${opts.dedupeKey}`,
      ),
    )
    .limit(1);
  if (existing.length) return;
  await db.insert(alertsTable).values({
    userId: opts.userId,
    ruleId: opts.ruleId,
    kind: opts.kind,
    title: opts.title,
    body: opts.body ?? null,
    meta: { ...(opts.meta ?? {}), dedupeKey: opts.dedupeKey },
  });
}

async function evaluateLargeTx(userId: string, rule: typeof alertRules.$inferSelect) {
  const threshold = Number(rule.threshold ?? 500);
  const since = new Date(Date.now() - 3 * 86400_000);
  const rows = await db
    .select({
      id: transactions.id,
      amount: transactions.amount,
      name: transactions.name,
      date: transactions.date,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        gte(transactions.date, since),
        sql`abs(${transactions.amount}) >= ${threshold}`,
        sql`${effectiveIsTransferSQL()} = false`,
      ),
    )
    .orderBy(desc(transactions.date))
    .limit(50);
  for (const t of rows) {
    const amount = Number(t.amount);
    await emit({
      userId,
      ruleId: rule.id,
      kind: "large_tx",
      title: `${amount < 0 ? "Large spend" : "Large inflow"}: $${Math.abs(amount).toLocaleString()}`,
      body: t.name.slice(0, 200),
      meta: { txId: t.id, amount },
      dedupeKey: `tx:${t.id}`,
    });
  }
}

async function evaluateOverspend(userId: string, rule: typeof alertRules.$inferSelect) {
  // Find this month's category total vs budget.
  if (!rule.category) return;
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const [budgetRow] = await db
    .select()
    .from(budgets)
    .where(and(eq(budgets.userId, userId), eq(budgets.category, rule.category)))
    .limit(1);
  if (!budgetRow) return;
  const cap = Number(budgetRow.monthlyAmount);
  const [{ spent }] = await db
    .select({
      spent: sql<string>`coalesce(abs(sum(${transactions.amount})), 0)::text`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        gte(transactions.date, monthStart),
        sql`${transactions.amount} < 0`,
        eq(transactions.pending, false),
        spendKindWhere("consumption"),
        sql`${effectiveCategorySQL()} = ${rule.category}`,
      ),
    );
  const total = Number(spent);
  if (total >= cap) {
    await emit({
      userId,
      ruleId: rule.id,
      kind: "category_overspend",
      title: `Over budget — ${rule.category}: $${total.toLocaleString()} of $${cap.toLocaleString()}`,
      body: `You hit your monthly ${rule.category} budget on ${new Date().toLocaleDateString()}.`,
      meta: { category: rule.category, spent: total, budget: cap },
      dedupeKey: `overspend:${rule.category}:${monthStart.toISOString().slice(0, 7)}`,
    });
  }
}

/** Fee postings shouldn't count as "using" a card, and are worth calling out. */
const FEE_NAME_SQL = sql`(${transactions.name} ilike '%membership fee%' or ${transactions.name} ilike '%annual fee%')`;

/**
 * card_dormant: alert when a credit-group card has had no real purchase for
 * `threshold` days (default 90; the notification window is user-configurable
 * per rule). Fee postings, transfers, and pending rows don't count as usage.
 * If the card charged an annual/membership fee in the last 400 days, the
 * alert calls it out — a dormant card with a fee is money on fire.
 * Re-alerts at most once per calendar month per card while dormant.
 */
async function evaluateCardDormant(userId: string, rule: typeof alertRules.$inferSelect) {
  const days = Number(rule.threshold ?? 90);
  const cutoff = new Date(Date.now() - days * 86400_000);
  const accts = (
    await db
      .select()
      .from(financialAccounts)
      .where(and(eq(financialAccounts.userId, userId), notArchivedWhere()))
  ).filter(
    (a) =>
      (a.userAccountGroup ?? a.accountGroup) === "credit" &&
      (!rule.accountId || a.id === rule.accountId),
  );

  for (const acct of accts) {
    const [lastPurchase] = await db
      .select({ date: sql<Date | null>`max(${transactions.date})` })
      .from(transactions)
      .where(
        and(
          eq(transactions.accountId, acct.id),
          sql`${transactions.amount} < 0`,
          eq(transactions.pending, false),
          sql`${effectiveIsTransferSQL()} = false`,
          sql`not ${FEE_NAME_SQL}`,
        ),
      );
    const last = lastPurchase?.date ? new Date(lastPurchase.date) : null;
    if (last && last >= cutoff) continue;

    const [fee] = await db
      .select({ date: transactions.date, amount: transactions.amount, name: transactions.name })
      .from(transactions)
      .where(
        and(
          eq(transactions.accountId, acct.id),
          FEE_NAME_SQL,
          gte(transactions.date, new Date(Date.now() - 400 * 86400_000)),
        ),
      )
      .orderBy(desc(transactions.date))
      .limit(1);

    const lastLabel = last ? `Last purchase ${last.toISOString().slice(0, 10)}.` : "No purchases on record.";
    const feeLabel = fee
      ? ` Charged a ${Math.abs(Number(fee.amount)) > 0 ? `$${Math.abs(Number(fee.amount)).toLocaleString()} ` : ""}annual/membership fee on ${new Date(fee.date).toISOString().slice(0, 10)} — consider downgrading or canceling.`
      : "";
    await emit({
      userId,
      ruleId: rule.id,
      kind: "card_dormant",
      title: `Dormant card: ${acct.name} — no purchases in ${days}+ days`,
      body: `${lastLabel}${feeLabel}`,
      meta: { accountId: acct.id, days, lastPurchase: last?.toISOString() ?? null, feeDate: fee ? new Date(fee.date).toISOString() : null },
      dedupeKey: `dormant:${acct.id}:${new Date().toISOString().slice(0, 7)}`,
    });
  }
}

/**
 * sync_stale: health check on the SimpleFIN pipeline. Fires when any active
 * connection hasn't successfully synced within `threshold` hours (default 24)
 * or is sitting in status='error', and — separately, once per outage — when a
 * single institution's accounts stop updating while the connection keeps
 * syncing (see accountFreshness.ts). Evaluated for every user
 * with rules on each worker tick — including users whose sync FAILED, which
 * is exactly when this needs to fire. Dedupes daily per user.
 */
async function evaluateSyncStale(userId: string, rule: typeof alertRules.$inferSelect) {
  const hours = Number(rule.threshold ?? 24);
  const cutoff = new Date(Date.now() - hours * 3600_000);
  const conns = await db.select().from(connections).where(eq(connections.userId, userId));
  const active = conns.filter((c) => c.status !== "disconnected");
  if (active.length === 0) return;

  // One institution going quiet while the rest keep syncing. Alerted once per
  // outage (keyed on the day it stopped), naming the bank and its accounts.
  const stale = await staleInstitutionsForUsers([userId]);
  const providerMessages = active.flatMap((c) =>
    Array.isArray(c.error) ? (c.error as unknown[]).filter((e): e is string => typeof e === "string") : [],
  );
  for (const inst of stale) {
    const related = providerMessages.filter((m) => m.toLowerCase().includes(inst.name.toLowerCase()));
    await emit({
      userId,
      ruleId: rule.id,
      kind: "sync_stale",
      title: `${inst.name} has stopped updating`,
      body: [
        `${describeStaleInstitution(inst)}.`,
        `Accounts: ${inst.accounts.map((a) => a.name).join(", ")}.`,
        ...related.map((m) => `Provider says: ${m}`),
        "Spending, cash flow and balances are incomplete until the link is repaired at your SimpleFIN bridge.",
      ].join("\n"),
      meta: {
        institution: inst.name,
        lastUpdated: inst.lastUpdated.toISOString(),
        accountIds: inst.accounts.map((a) => a.id),
      },
      dedupeKey: `sync_stale:institution:${inst.key}:${inst.lastUpdated.toISOString().slice(0, 10)}`,
    });
  }

  // The pipeline itself: a connection that has not synced at all, or one in
  // error for a reason the stale-institution alerts above do not already cover.
  const notRunning = active.filter((c) => !c.lastSyncedAt || c.lastSyncedAt < cutoff);
  const erroring = stale.length
    ? []
    : active.filter((c) => c.status === "error" && !notRunning.includes(c));
  const unhealthy = [...notRunning, ...erroring];
  if (unhealthy.length === 0) return;

  const lines = unhealthy.map((c) => {
    const label = c.label || c.orgName || "Connection";
    const age = c.lastSyncedAt
      ? `last synced ${Math.round((Date.now() - c.lastSyncedAt.getTime()) / 3600_000)}h ago`
      : "never synced";
    return `${label}: ${age}${c.status === "error" ? " (status: error)" : ""}`;
  });
  await emit({
    userId,
    ruleId: rule.id,
    kind: "sync_stale",
    title: `Bank sync unhealthy: ${unhealthy.length} of ${active.length} connection(s) stale`,
    body: `No fresh SimpleFIN data in over ${hours}h.\n${lines.join("\n")}`,
    meta: { hours, staleConnectionIds: unhealthy.map((c) => c.id) },
    dedupeKey: `sync_stale:${new Date().toISOString().slice(0, 10)}`,
  });
}

async function evaluateLowBalance(userId: string, rule: typeof alertRules.$inferSelect) {
  if (!rule.accountId || rule.threshold == null) return;
  // The rule's account must belong to this user's household — otherwise a
  // crafted rule would leak another user's account name and balance.
  const ids = await householdUserIds(userId);
  const [acct] = await db
    .select()
    .from(financialAccounts)
    .where(
      and(
        eq(financialAccounts.id, rule.accountId),
        inArray(financialAccounts.userId, ids),
        notArchivedWhere(),
      ),
    )
    .limit(1);
  if (!acct) return;
  const bal = Number(acct.currentBalance ?? 0);
  if (bal <= Number(rule.threshold)) {
    await emit({
      userId,
      ruleId: rule.id,
      kind: "low_balance",
      title: `Low balance on ${acct.name}: $${bal.toLocaleString()}`,
      body: `Your account is at or below the $${Number(rule.threshold).toLocaleString()} threshold.`,
      meta: { accountId: acct.id, balance: bal },
      dedupeKey: `low_balance:${acct.id}:${new Date().toISOString().slice(0, 10)}`,
    });
  }
}

async function evaluatePriceIncrease(userId: string, rule: typeof alertRules.$inferSelect) {
  // threshold = minimum % increase worth alerting on (default 5%).
  const minPct = rule.threshold != null ? Number(rule.threshold) : 5;
  const recurring = (await findTool("get_recurring_merchants")!.execute(
    { days: 365 },
    { userId },
  )) as RecurringMerchant[];
  for (const r of recurring) {
    const pc = r.priceChange;
    if (!r.active || !pc || pc.pct < minPct) continue;
    const lastDay = new Date(r.lastDate).toISOString().slice(0, 10);
    await emit({
      userId,
      ruleId: rule.id,
      kind: "recurring_price_increase",
      title: `Price increase — ${r.merchant}: $${pc.from.toFixed(2)} → $${pc.to.toFixed(2)}`,
      body: `Up ${pc.pct.toFixed(1)}% on the charge dated ${lastDay}.`,
      meta: { merchant: r.merchant, from: pc.from, to: pc.to, pct: pc.pct },
      dedupeKey: `price:${r.merchant.toLowerCase()}:${lastDay}`,
    });
  }
}
