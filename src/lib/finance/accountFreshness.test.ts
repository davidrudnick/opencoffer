import { test } from "node:test";
import assert from "node:assert/strict";
import {
  describeStaleInstitution,
  findStaleInstitutions,
  isStaleBalance,
  type FreshnessAccount,
} from "./accountFreshness";

const now = new Date("2026-11-24T21:00:00Z");
const d = (s: string) => new Date(`${s}T08:00:00Z`);
const acct = (
  id: string,
  institutionName: string | null,
  balanceDate: Date | null,
  institutionDomain: string | null = null,
): FreshnessAccount => ({ id, name: `Account ${id}`, institutionName, institutionDomain, balanceDate });

test("isStaleBalance: three days of slack, null is never stale", () => {
  assert.equal(isStaleBalance(d("2026-11-23"), now), false);
  assert.equal(isStaleBalance(d("2026-11-22"), now), false);
  assert.equal(isStaleBalance(d("2026-11-20"), now), true);
  assert.equal(isStaleBalance(null, now), false);
});

test("one institution down while the others keep syncing", () => {
  const stale = findStaleInstitutions(
    [
      acct("1", "Chase Bank", d("2026-11-24"), "www.chase.com"),
      acct("2", "Chase Bank", d("2026-11-24"), "www.chase.com"),
      acct("3", "Ally Bank", d("2026-10-30"), "www.ally.com"),
      acct("4", "Ally Bank", d("2026-10-30"), "www.ally.com"),
    ],
    now,
  );
  assert.equal(stale.length, 1);
  assert.equal(stale[0].name, "Ally Bank");
  assert.equal(stale[0].key, "www.ally.com");
  assert.equal(stale[0].accounts.length, 2);
  assert.equal(stale[0].allAccounts, true);
  assert.equal(stale[0].daysStale, 25);
  assert.equal(
    describeStaleInstitution(stale[0]),
    "Ally Bank: 2 accounts, no update since 2026-10-30 (25 days)",
  );
});

test("a single lagging account is reported without condemning the institution", () => {
  const stale = findStaleInstitutions(
    [acct("1", "Fidelity", d("2026-11-24")), acct("2", "Fidelity", d("2026-11-10"))],
    now,
  );
  assert.equal(stale.length, 1);
  assert.equal(stale[0].accounts.length, 1);
  assert.equal(stale[0].allAccounts, false);
});

test("accounts with no balance date are ignored; nothing stale yields nothing", () => {
  assert.deepEqual(findStaleInstitutions([acct("1", "Manual", null)], now), []);
  assert.deepEqual(findStaleInstitutions([acct("1", "Chase Bank", d("2026-11-24"))], now), []);
});

test("most recently updated stale account sets the institution's date; longest outage first", () => {
  const stale = findStaleInstitutions(
    [
      acct("1", "Ally Bank", d("2026-10-28")),
      acct("2", "Ally Bank", d("2026-10-30")),
      acct("3", "Old Bank", d("2026-09-01")),
    ],
    now,
  );
  assert.deepEqual(stale.map((s) => s.name), ["Old Bank", "Ally Bank"]);
  assert.equal(stale[1].lastUpdated.toISOString().slice(0, 10), "2026-10-30");
});
