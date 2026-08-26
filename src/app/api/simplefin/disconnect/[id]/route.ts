import { NextResponse } from "next/server";
import { and, count, eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/lib/db/client";
import { connections, financialAccounts, transactions, auditLog } from "@/lib/db/schema";

/**
 * Disconnecting or removing a SimpleFIN connection NEVER deletes captured
 * financial data.
 *
 * POST   — stop syncing, keep the stored credentials and every account.
 * DELETE — remove the connection row and its stored credentials, and archive
 *          the accounts it fed. The accounts and all their transactions are
 *          kept forever (financial_accounts.connection_id is ON DELETE SET
 *          NULL); archived accounts stop counting toward balances but stay
 *          fully queryable as history, and re-syncing the same account later
 *          re-adopts the existing row rather than starting a new one.
 *
 * There is deliberately no retention timer: history that took months to
 * accumulate cannot be re-fetched (SimpleFIN only serves a 90-day window), so
 * nothing in the connection lifecycle is allowed to drop it.
 */

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [conn] = await db
    .select()
    .from(connections)
    .where(and(eq(connections.id, id), eq(connections.userId, session.user.id)))
    .limit(1);
  if (!conn) return NextResponse.json({ error: "not found" }, { status: 404 });

  // SimpleFIN has no remote "revoke" — the access URL stays valid until the
  // user revokes it on the bridge. Soft-disconnect just stops us syncing it.
  await db
    .update(connections)
    .set({ status: "disconnected", disconnectedAt: new Date() })
    .where(eq(connections.id, conn.id));
  await db.insert(auditLog).values({
    userId: conn.userId,
    kind: "simplefin.disconnect",
    actor: "session",
    target: conn.id,
  });
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const [conn] = await db
    .select()
    .from(connections)
    .where(and(eq(connections.id, id), eq(connections.userId, session.user.id)))
    .limit(1);
  if (!conn) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Count what we're keeping (for the audit trail) before the FK goes null.
  const [{ kept: transactionsKept }] = await db
    .select({ kept: count() })
    .from(transactions)
    .innerJoin(financialAccounts, eq(financialAccounts.id, transactions.accountId))
    .where(eq(financialAccounts.connectionId, conn.id));

  // Archive first: once the connection row is gone the FK is null and these
  // accounts can no longer be found by connection.
  const archived = await db
    .update(financialAccounts)
    .set({ archivedAt: new Date(), updatedAt: new Date() })
    .where(eq(financialAccounts.connectionId, conn.id))
    .returning({ id: financialAccounts.id });

  await db.delete(connections).where(eq(connections.id, conn.id));

  await db.insert(auditLog).values({
    userId: conn.userId,
    kind: "simplefin.remove",
    actor: "session",
    target: conn.id,
    meta: { accountsArchived: archived.length, transactionsKept },
  });
  return NextResponse.json({
    ok: true,
    accountsArchived: archived.length,
    transactionsKept,
  });
}
