/**
 * Shared transaction-import pipeline used by both the dashboard CSV upload
 * (POST /api/transactions/import) and the `import_transactions` MCP tool.
 *
 * Row identity and transfer flagging live in ./importRows so both entry points
 * dedupe identically: re-importing the same rows is always a no-op.
 */
import { and, eq, min, not, like } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { financialAccounts, transactions } from "@/lib/db/schema";
import { deriveImportIsTransfer, externalId, type ImportRow } from "@/lib/finance/importRows";

export type ImportAccount = { id: string; userId: string; currency: string | null; type: string };

export type ImportResult = {
  inserted: number;
  skipped: number;
};

/** Insert rows into an account the caller has already authorized. */
export async function insertImportRows(account: ImportAccount, rows: ImportRow[]): Promise<ImportResult> {
  let inserted = 0;
  for (const row of rows) {
    const result = await db
      .insert(transactions)
      .values({
        accountId: account.id,
        userId: account.userId,
        externalTxId: externalId(row),
        date: new Date(row.date),
        amount: String(row.amount),
        isoCurrencyCode: account.currency ?? "USD",
        name: row.name.trim(),
        merchantName: row.merchant?.trim() || null,
        category: row.category?.trim() || null,
        subcategory: row.subcategory?.trim() || null,
        memo: row.memo?.trim() || null,
        // Same deterministic heuristic the SimpleFIN sync applies at ingest,
        // so backfilled CC payments/autopay rows are transfers immediately.
        isTransfer: deriveImportIsTransfer(row, account.type),
        pending: false,
      })
      .onConflictDoNothing({
        target: [transactions.accountId, transactions.externalTxId],
      })
      .returning({ id: transactions.id });
    if (result.length > 0) inserted++;
  }
  return { inserted, skipped: rows.length - inserted };
}

/**
 * Earliest transaction in the account that did NOT come from a CSV import —
 * i.e. where the live bank feed's history begins. Imported rows and synced
 * rows have different identity schemes, so the dedupe key cannot catch a
 * statement row that the feed already delivered; anything dated on or after
 * this point is a likely double-count.
 */
export async function firstSyncedDate(accountId: string): Promise<Date | null> {
  const [r] = await db
    .select({ first: min(transactions.date) })
    .from(transactions)
    .where(and(eq(transactions.accountId, accountId), not(like(transactions.externalTxId, "csv\\_%"))));
  return r?.first ?? null;
}

export async function loadAccount(accountId: string): Promise<ImportAccount | null> {
  const [a] = await db
    .select({
      id: financialAccounts.id,
      userId: financialAccounts.userId,
      currency: financialAccounts.isoCurrencyCode,
      type: financialAccounts.type,
    })
    .from(financialAccounts)
    .where(eq(financialAccounts.id, accountId))
    .limit(1);
  return a ?? null;
}

/** UTC calendar date (YYYY-MM-DD) of a timestamp — import rows are date-only. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
