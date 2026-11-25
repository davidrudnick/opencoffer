import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { connections, financialAccounts } from "@/lib/db/schema";
import { notArchivedWhere } from "@/lib/finance/accountScope";

/**
 * Per-institution freshness.
 *
 * A single SimpleFIN connection covers many banks, and one of them can stop
 * updating while the rest carry on: the sync still "succeeds", the connection
 * still reports a recent sync time, and that bank's accounts simply stop
 * receiving transactions. Spending and cash-flow figures are then understated
 * with nothing on screen to say so.
 *
 * The provider's per-account balance date is the signal. It normally moves at
 * least daily; when an institution's link breaks it freezes.
 */

/** Balances normally refresh daily; three days rides out weekends and holidays. */
export const STALE_AFTER_DAYS = 3;

const DAY_MS = 86_400_000;

/** True when a balance date is old enough to mean the account's link is down. */
export function isStaleBalance(
  balanceDate: Date | null | undefined,
  now = new Date(),
  staleAfterDays = STALE_AFTER_DAYS,
): boolean {
  return balanceDate != null && balanceDate.getTime() < now.getTime() - staleAfterDays * DAY_MS;
}

export type FreshnessAccount = {
  id: string;
  name: string;
  institutionName: string | null;
  institutionDomain: string | null;
  balanceDate: Date | null;
};

export type StaleInstitution = {
  /** Stable grouping key: the domain when known, else the lower-cased name. */
  key: string;
  name: string;
  /** Most recent balance date among this institution's stale accounts. */
  lastUpdated: Date;
  daysStale: number;
  accounts: Array<{ id: string; name: string; balanceDate: Date }>;
  /** True when every account at the institution is stale (the whole link is
   *  down) rather than one account lagging. */
  allAccounts: boolean;
};

/**
 * Groups stale accounts by institution. Accounts with no balance date are
 * ignored — nothing can be said about them (manual accounts, or rows not yet
 * re-synced since this was introduced).
 */
export function findStaleInstitutions(
  accounts: FreshnessAccount[],
  now = new Date(),
  staleAfterDays = STALE_AFTER_DAYS,
): StaleInstitution[] {
  const groups = new Map<string, { name: string; total: number; stale: StaleInstitution["accounts"] }>();

  for (const a of accounts) {
    if (!a.balanceDate) continue;
    const name = a.institutionName?.trim() || "Unknown institution";
    const key = (a.institutionDomain?.trim() || name).toLowerCase();
    const group = groups.get(key) ?? { name, total: 0, stale: [] };
    group.total++;
    if (isStaleBalance(a.balanceDate, now, staleAfterDays)) {
      group.stale.push({ id: a.id, name: a.name, balanceDate: a.balanceDate });
    }
    groups.set(key, group);
  }

  const result: StaleInstitution[] = [];
  for (const [key, group] of groups) {
    if (group.stale.length === 0) continue;
    const lastUpdated = new Date(Math.max(...group.stale.map((a) => a.balanceDate.getTime())));
    result.push({
      key,
      name: group.name,
      lastUpdated,
      daysStale: Math.floor((now.getTime() - lastUpdated.getTime()) / DAY_MS),
      accounts: group.stale.sort((a, b) => a.name.localeCompare(b.name)),
      allAccounts: group.stale.length === group.total,
    });
  }
  return result.sort((a, b) => b.daysStale - a.daysStale || a.name.localeCompare(b.name));
}

/** One-line description, e.g. "Ally Bank: 5 accounts, no update since 2026-10-30 (25 days)". */
export function describeStaleInstitution(inst: StaleInstitution): string {
  const count = `${inst.accounts.length} account${inst.accounts.length === 1 ? "" : "s"}`;
  const days = `${inst.daysStale} day${inst.daysStale === 1 ? "" : "s"}`;
  return `${inst.name}: ${count}, no update since ${inst.lastUpdated.toISOString().slice(0, 10)} (${days})`;
}

/**
 * Stale institutions across the given users' live synced accounts. Archived
 * accounts and accounts under a stopped connection are expected to be frozen
 * and are not reported.
 */
export async function staleInstitutionsForUsers(
  userIds: string[],
  now = new Date(),
): Promise<StaleInstitution[]> {
  if (userIds.length === 0) return [];
  const rows = await db
    .select({
      id: financialAccounts.id,
      name: financialAccounts.name,
      institutionName: financialAccounts.institutionName,
      institutionDomain: financialAccounts.institutionDomain,
      balanceDate: financialAccounts.balanceDate,
    })
    .from(financialAccounts)
    .innerJoin(connections, eq(connections.id, financialAccounts.connectionId))
    .where(
      and(
        inArray(financialAccounts.userId, userIds),
        notArchivedWhere(),
        isNotNull(financialAccounts.balanceDate),
        ne(connections.status, "disconnected"),
      ),
    );
  return findStaleInstitutions(rows, now);
}
