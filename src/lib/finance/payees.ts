/**
 * Payees, as the categorizer sees them: the lowercased merchant name, else the
 * transaction's description. Per-payee settings (always_review) are shared by
 * the household.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { payeeSettings, transactions, users } from "@/lib/db/schema";
import { categoryScopeId } from "@/lib/finance/taxonomy";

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
