/**
 * Integration suite for the MCP finance tools + the MCP JSON-RPC server.
 *
 * Runs against a dedicated `opencoffer_test` database seeded with a fixture
 * set designed to exercise the semantics the tools document:
 *   - household visibility (two members share, outsiders never leak)
 *   - category / merchant / is_transfer override precedence
 *   - transfer + pending exclusion in aggregates
 *   - pagination envelopes and historical from/to reach
 *   - MCP protocol invariants (schema advertisement, structuredContent)
 *
 * Launch via scripts/test-mcp.mjs — do not point this at a real database.
 * The suite refuses to run unless DATABASE_URL contains "opencoffer_test".
 */
import test from "node:test";
import assert from "node:assert/strict";

const ENABLED = process.env.OPENCOFFER_MCP_TEST === "1";
const DB_URL = process.env.DATABASE_URL ?? "";

test("mcp tool integration", { skip: !ENABLED ? "run via scripts/test-mcp.mjs" : false }, async (t) => {
  assert.ok(DB_URL.includes("opencoffer_test"), "refusing to run against a non-test database");

  const { db } = await import("@/lib/db/client");
  const s = await import("@/lib/db/schema");
  const { financeTools, findTool } = await import("@/lib/finance/tools");
  const { handleMcpRequest } = await import("@/lib/mcp/server");

  /* ------------------------------------------------------------------ */
  /* Fixtures                                                            */
  /* ------------------------------------------------------------------ */

  const DAY = 86_400_000;
  const d = (n: number) => new Date(Date.now() - n * DAY);

  // Users + households
  const [u1] = await db.insert(s.users).values({ email: "u1@test.local", name: "U1" }).returning();
  const [u2] = await db.insert(s.users).values({ email: "u2@test.local", name: "U2" }).returning();
  const [u3] = await db.insert(s.users).values({ email: "u3@test.local", name: "Outsider" }).returning();
  const [h1] = await db.insert(s.households).values({ ownerUserId: u1.id }).returning();
  const [h3] = await db.insert(s.households).values({ ownerUserId: u3.id }).returning();
  await db.insert(s.householdMembers).values([
    { householdId: h1.id, userId: u1.id, role: "owner" },
    { householdId: h1.id, userId: u2.id, role: "member" },
    { householdId: h3.id, userId: u3.id, role: "owner" },
  ]);
  const { eq, inArray } = await import("drizzle-orm");
  await db.update(s.users).set({ householdId: h1.id }).where(inArray(s.users.id, [u1.id, u2.id]));
  await db.update(s.users).set({ householdId: h3.id }).where(eq(s.users.id, u3.id));

  // Accounts
  const acct = async (userId: string, v: Partial<typeof s.financialAccounts.$inferInsert>) => {
    const [row] = await db
      .insert(s.financialAccounts)
      .values({
        userId,
        externalAccountId: `ext-${Math.random().toString(36).slice(2)}`,
        name: v.name!,
        type: v.type!,
        subtype: v.subtype ?? null,
        accountGroup: v.accountGroup ?? "other",
        userAccountGroup: v.userAccountGroup ?? null,
        currentBalance: v.currentBalance ?? "0",
        source: "simplefin",
      })
      .returning();
    return row;
  };
  const CHK = await acct(u1.id, { name: "Test Checking (1111)", type: "depository", subtype: "checking", accountGroup: "cash", currentBalance: "5000" });
  const CC = await acct(u1.id, { name: "Test Card (2222)", type: "credit", subtype: "credit card", accountGroup: "credit", currentBalance: "-1000" });
  const BRK = await acct(u1.id, { name: "Test Brokerage (3333)", type: "investment", accountGroup: "brokerage", currentBalance: "10000" });
  const K401 = await acct(u1.id, { name: "Test 401k (4444)", type: "investment", accountGroup: "retirement", currentBalance: "20000" });
  // Depository-typed card the user re-grouped to credit — exercises the
  // effective-group classification in get_net_worth / get_balances_by_group.
  await acct(u1.id, { name: "Regrouped Card (5555)", type: "depository", subtype: "checking", accountGroup: "cash", userAccountGroup: "credit", currentBalance: "-200" });
  const CHK2 = await acct(u2.id, { name: "Partner Checking (6666)", type: "depository", accountGroup: "cash", currentBalance: "2000" });
  const CHK3 = await acct(u3.id, { name: "Outsider Checking (7777)", type: "depository", accountGroup: "cash", currentBalance: "500" });

  // Transactions
  type TxFix = {
    acct: typeof CHK; user?: string; d: number | Date; amt: string; name: string;
    merchant?: string; ai?: string; overrideCategory?: string; overrideMerchant?: string;
    overrideIsTransfer?: boolean; isTransfer?: boolean; pending?: boolean; recurring?: string;
  };
  const TXS: TxFix[] = [
    { acct: CHK, d: 1, amt: "3000", name: "ACME PAYROLL", ai: "Income — Salary" },
    { acct: CC, d: 2, amt: "-50", name: "WHOLE FOODS 123", merchant: "Whole Foods", ai: "Groceries" },
    { acct: CC, d: 2, amt: "-30.25", name: "TARGET T-1234", merchant: "Target", ai: "Shopping" },
    { acct: CHK, d: 3, amt: "-1200", name: "RENT LLC", merchant: "Rent LLC", ai: "Rent & Mortgage", recurring: "monthly" },
    { acct: K401, d: 4, amt: "-500", name: "401K CONTRIBUTION", ai: "Retirement Contributions" },
    { acct: CC, d: 5, amt: "-50", name: "WHOLE FOODS 123", merchant: "Whole Foods", ai: "Groceries" },
    { acct: CC, d: 5, amt: "-15.49", name: "NETFLIX.COM", merchant: "Netflix", ai: "Subscriptions", recurring: "monthly" },
    { acct: CHK, d: 6, amt: "-800", name: "CC AUTOPAY", isTransfer: true },
    { acct: CC, d: 6, amt: "800", name: "Payment Thank You", isTransfer: true },
    { acct: CC, d: 7, amt: "-25", name: "PENDING CAFE", ai: "Coffee & Cafes", pending: true },
    { acct: CC, d: 8, amt: "-60", name: "AMAZON MKTP", merchant: "Amazon", ai: "Shopping", overrideCategory: "Travel" },
    { acct: CC, d: 9, amt: "-40", name: "BIG BOX REFUNDABLE", ai: "Shopping", overrideIsTransfer: true },
    { acct: CC, d: 10, amt: "-75", name: "STEAKHOUSE 55", overrideMerchant: "Ruths Chris", ai: "Food & Dining" },
    { acct: CC, d: 35, amt: "-15.49", name: "NETFLIX.COM", merchant: "Netflix", ai: "Subscriptions", recurring: "monthly" },
    { acct: CC, d: 65, amt: "-15.49", name: "NETFLIX.COM", merchant: "Netflix", ai: "Subscriptions", recurring: "monthly" },
    { acct: CC, d: 95, amt: "-15.49", name: "NETFLIX.COM", merchant: "Netflix", ai: "Subscriptions", recurring: "monthly" },
    { acct: CHK, d: 400, amt: "-2000", name: "ANCIENT VENDOR" },
    { acct: CHK, d: new Date(0), amt: "-10", name: "EPOCH GLITCH" },
    { acct: CHK2, user: u2.id, d: 3, amt: "-75", name: "GROCERY MART", merchant: "Grocery Mart", ai: "Groceries" },
    { acct: CHK3, user: u3.id, d: 2, amt: "-999", name: "OUTSIDER STORE" },
  ];
  for (const tx of TXS) {
    await db.insert(s.transactions).values({
      accountId: tx.acct.id,
      userId: tx.user ?? tx.acct.userId,
      externalTxId: `ext-${Math.random().toString(36).slice(2)}`,
      date: tx.d instanceof Date ? tx.d : d(tx.d),
      amount: tx.amt,
      name: tx.name,
      merchantName: tx.merchant ?? null,
      aiCategory: tx.ai ?? null,
      overrideCategory: tx.overrideCategory ?? null,
      overrideMerchant: tx.overrideMerchant ?? null,
      overrideIsTransfer: tx.overrideIsTransfer ?? null,
      isTransfer: tx.isTransfer ?? false,
      pending: tx.pending ?? false,
      isRecurring: !!tx.recurring,
      recurrenceCadence: tx.recurring ?? null,
    });
  }

  // Connection + securities + holdings
  const [conn] = await db.insert(s.connections).values({ userId: u1.id, accessUrlCipher: "test-cipher" }).returning();
  const [aapl] = await db.insert(s.securities).values({ connectionId: conn.id, externalSecurityId: "AAPL", tickerSymbol: "AAPL", name: "Apple Inc", closePrice: "200" }).returning();
  const [vti] = await db.insert(s.securities).values({ connectionId: conn.id, externalSecurityId: "VTI", tickerSymbol: "VTI", name: "Vanguard Total", closePrice: "100" }).returning();
  await db.insert(s.holdings).values([
    { accountId: BRK.id, userId: u1.id, securityId: aapl.id, quantity: "10", costBasis: "1500", institutionPrice: "200", institutionValue: "2000" },
    { accountId: K401.id, userId: u1.id, securityId: vti.id, quantity: "5", costBasis: "600", institutionPrice: "100", institutionValue: "500" },
  ]);

  // Budgets + net-worth snapshots
  await db.insert(s.budgets).values([
    { userId: u1.id, category: "Groceries", monthlyAmount: "200" },
    { userId: u1.id, category: "Food & Dining", monthlyAmount: "100" },
  ]);
  await db.insert(s.netWorthSnapshots).values([1, 2, 3].map((n) => ({
    userId: u1.id, snapshotDate: d(n), assets: String(36000 + n), liabilities: "1200", netWorth: String(34800 + n), byGroup: {},
  })));

  /* ------------------------------------------------------------------ */
  /* Harness                                                             */
  /* ------------------------------------------------------------------ */

  const called = new Set<string>();
  const call = async (name: string, args: Record<string, unknown> = {}, userId = u1.id) => {
    const tool = findTool(name);
    assert.ok(tool, `tool ${name} exists`);
    const parsed = tool!.schema.safeParse(args);
    assert.ok(parsed.success, `${name} accepted args ${JSON.stringify(args)}: ${JSON.stringify(!parsed.success ? parsed.error.issues : "")}`);
    called.add(name);
    return (await tool!.execute(parsed.data, { userId })) as never;
  };
  const near = (a: number, b: number, what: string) =>
    assert.ok(Math.abs(a - b) < 0.005, `${what}: expected ${b}, got ${a}`);
  // A write-scoped token sees every tool; read-only behaviour is covered below.
  const mcpCtx = { userId: u1.id, tokenPrefix: "oc_test0000", scopes: ["all", "write"] };
  const rpc = (method: string, params?: unknown) =>
    handleMcpRequest({ jsonrpc: "2.0", id: 1, method, params } as never, mcpCtx);

  /* ------------------------------------------------------------------ */
  /* MCP protocol invariants                                             */
  /* ------------------------------------------------------------------ */

  await t.test("read-only tokens neither list nor run mutating tools", async () => {
    const readOnly = { userId: u1.id, tokenPrefix: "oc_test0000", scopes: ["all"] };
    const ro = (method: string, params?: unknown) =>
      handleMcpRequest({ jsonrpc: "2.0", id: 1, method, params } as never, readOnly);
    const listed = ((await ro("tools/list"))!.result as { tools: Array<{ name: string }> }).tools.map((x) => x.name);
    const mutating = financeTools.filter((x) => x.mutates).map((x) => x.name);
    assert.ok(mutating.includes("set_account_held_for"));
    for (const name of mutating) assert.ok(!listed.includes(name), `${name} must be hidden`);
    assert.equal(listed.length, financeTools.length - mutating.length);
    const denied = (await ro("tools/call", { name: "forget", arguments: { key: "nope" } }))!;
    assert.equal((denied as { error?: { code: number } }).error?.code, -32001);
  });

  await t.test("tools/list schema matches validator: optionality + no empty property schemas", async () => {
    const res = (await rpc("tools/list"))!;
    const tools = (res.result as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, object>; required?: string[] } }> }).tools;
    assert.equal(tools.length, financeTools.length);
    for (const adv of tools) {
      const tool = findTool(adv.name)!;
      const shape = (tool.schema as unknown as { shape: Record<string, { isOptional(): boolean }> }).shape;
      const required = adv.inputSchema.required ?? [];
      for (const [key, field] of Object.entries(shape)) {
        const advertisedOptional = !required.includes(key);
        assert.equal(field.isOptional(), advertisedOptional,
          `${adv.name}.${key}: validator optional=${field.isOptional()} but advertised optional=${advertisedOptional}`);
        const prop = adv.inputSchema.properties?.[key] ?? {};
        assert.ok(Object.keys(prop).length > 0, `${adv.name}.${key} advertised as empty {} schema`);
      }
    }
  });

  await t.test("structuredContent present only for object results", async () => {
    const arr = (await rpc("tools/call", { name: "get_accounts", arguments: {} }))!;
    assert.equal((arr.result as Record<string, unknown>).structuredContent, undefined, "array result must omit structuredContent");
    const obj = (await rpc("tools/call", { name: "get_net_worth", arguments: {} }))!;
    assert.ok((obj.result as Record<string, unknown>).structuredContent, "object result should include structuredContent");
    const text = (obj.result as { content: Array<{ text: string }> }).content[0].text;
    assert.ok(JSON.parse(text));
  });

  await t.test("protocol: initialize, ping, resources/prompts, errors", async () => {
    assert.ok(((await rpc("initialize"))!.result as { serverInfo: { name: string } }).serverInfo.name);
    assert.deepEqual((await rpc("ping"))!.result, {});
    assert.deepEqual((await rpc("resources/list"))!.result, { resources: [] });
    assert.deepEqual((await rpc("prompts/list"))!.result, { prompts: [] });
    assert.equal((await rpc("bogus/method"))!.error?.code, -32601);
    assert.equal((await rpc("tools/call", { name: "nope" }))!.error?.code, -32601);
    assert.equal((await rpc("tools/call", { name: "get_recent_transactions", arguments: { days: "NaN" } }))!.error?.code, -32602);
  });

  /* ------------------------------------------------------------------ */
  /* Row tools: envelopes, pagination, overrides, household              */
  /* ------------------------------------------------------------------ */

  type Envelope = { total: number; returned: number; offset: number; truncated: boolean; transactions: Array<Record<string, unknown>> };

  await t.test("get_recent_transactions: envelope + pagination walk", async () => {
    const all: Envelope = await call("get_recent_transactions", { days: 20, limit: 500 });
    assert.equal(all.total, 14, "13 U1 rows + 1 household partner row within 20 days");
    assert.equal(all.truncated, false);
    const ids = new Set<string>();
    let offset = 0;
    for (;;) {
      const page: Envelope = await call("get_recent_transactions", { days: 20, limit: 5, offset });
      page.transactions.forEach((r) => ids.add(r.id as string));
      assert.equal(page.total, 14);
      if (!page.truncated) break;
      offset += 5;
      assert.ok(offset < 100, "pagination must terminate");
    }
    assert.equal(ids.size, 14, "pages cover every row exactly once");
  });

  await t.test("get_recent_transactions: from/to reach beyond 365d and account labels", async () => {
    const old: Envelope = await call("get_recent_transactions", { from: "1970-01-01", to: "1971-01-01", limit: 10 });
    assert.equal(old.total, 1);
    assert.equal(old.transactions[0].name, "EPOCH GLITCH");
    const ancient: Envelope = await call("get_recent_transactions", { days: 3650, limit: 500 });
    assert.ok(ancient.transactions.some((r) => r.name === "ANCIENT VENDOR"));
    const cc: Envelope = await call("get_recent_transactions", { days: 20, accountId: CC.id, limit: 500 });
    assert.ok(cc.transactions.length > 0);
    assert.ok(cc.transactions.every((r) => r.account === "Test Card (2222)"), "every row carries its account name");
  });

  await t.test("get_recent_transactions: override precedence + category filter", async () => {
    const travel: Envelope = await call("get_recent_transactions", { days: 20, category: "Travel", limit: 50 });
    assert.deepEqual(travel.transactions.map((r) => r.name), ["AMAZON MKTP"], "override category wins the filter");
    const shopping: Envelope = await call("get_recent_transactions", { days: 20, category: "Shopping", limit: 50 });
    assert.deepEqual(shopping.transactions.map((r) => r.name).sort(), ["BIG BOX REFUNDABLE", "TARGET T-1234"], "overridden-away rows excluded");
    const bigbox = shopping.transactions.find((r) => r.name === "BIG BOX REFUNDABLE")!;
    assert.equal(bigbox.isTransfer, true, "overrideIsTransfer surfaces");
  });

  await t.test("household isolation: partner visible, outsider never", async () => {
    const everything: Envelope = await call("get_recent_transactions", { from: "1970-01-01", limit: 500 });
    const names = everything.transactions.map((r) => r.name);
    assert.ok(names.includes("GROCERY MART"), "household partner data visible");
    assert.ok(!names.includes("OUTSIDER STORE"), "outsider data must never leak");
    const mine: Envelope = await call("get_recent_transactions", { days: 20, limit: 500 }, u3.id);
    assert.deepEqual(mine.transactions.map((r) => r.name), ["OUTSIDER STORE"]);
  });

  await t.test("search_transactions: override merchant, signed amounts, envelope", async () => {
    const ruth: Envelope = await call("search_transactions", { query: "ruth", limit: 10 });
    assert.equal(ruth.total, 1);
    assert.equal(ruth.transactions[0].merchant, "Ruths Chris");
    const wf: Envelope = await call("search_transactions", { query: "WHOLE", minAmount: -50, maxAmount: -10, limit: 10 });
    assert.equal(wf.total, 2, "signed amount range matches both -50 purchases");
    const epoch: Envelope = await call("search_transactions", { query: "EPOCH", from: "1970-01-01", to: "1970-01-02", limit: 10 });
    assert.equal(epoch.total, 1, "date-bounded search reaches arbitrary history");
  });

  await t.test("get_largest_transactions: honors overrideIsTransfer + precedence", async () => {
    const rows: Array<{ name: string; amount: number; merchant: string | null; category: string | null }> =
      await call("get_largest_transactions", { days: 20, direction: "outflow", limit: 5 });
    assert.deepEqual(rows.slice(0, 3).map((r) => r.name), ["RENT LLC", "401K CONTRIBUTION", "STEAKHOUSE 55"]);
    assert.ok(!rows.some((r) => r.name === "BIG BOX REFUNDABLE"), "override-transfer rows excluded");
    assert.ok(!rows.some((r) => r.name === "PENDING CAFE"), "pending excluded");
    assert.equal(rows.find((r) => r.name === "STEAKHOUSE 55")!.merchant, "Ruths Chris");
    assert.equal(rows.find((r) => r.name === "AMAZON MKTP")?.category, "Travel");
  });

  /* ------------------------------------------------------------------ */
  /* Aggregates                                                          */
  /* ------------------------------------------------------------------ */

  await t.test("get_spending_by_category: consumption semantics", async () => {
    const rows: Array<{ category: string; total: number; count: number }> =
      await call("get_spending_by_category", { days: 20, groupBy: "total", kind: "consumption" });
    const by = new Map(rows.map((r) => [r.category, r]));
    near(by.get("Groceries")!.total, 175, "Groceries includes household partner");
    assert.equal(by.get("Groceries")!.count, 3);
    near(by.get("Travel")!.total, 60, "override category re-bucketed Amazon");
    near(by.get("Shopping")!.total, 30.25, "Shopping excludes overridden + transfer rows");
    near(by.get("Rent & Mortgage")!.total, 1200, "rent");
    assert.ok(!by.has("Retirement Contributions"), "savings kind excluded from consumption");
    assert.ok(!by.has("Coffee & Cafes"), "pending excluded");
    const savings: Array<{ category: string; total: number }> =
      await call("get_spending_by_category", { days: 20, groupBy: "total", kind: "savings" });
    near(savings.find((r) => r.category === "Retirement Contributions")!.total, 500, "savings kind");
  });

  await t.test("get_cash_flow: excludes transfers including overrides", async () => {
    const rows: Array<{ inflow: number; outflow: number; net: number }> =
      await call("get_cash_flow", { days: 20, groupBy: "month" });
    const inflow = rows.reduce((x, r) => x + r.inflow, 0);
    const outflow = rows.reduce((x, r) => x + r.outflow, 0);
    near(inflow, 3000, "inflow = salary only (CC payment credit is transfer)");
    near(outflow, 2055.74, "outflow excludes CC autopay + BIG BOX (override) + pending");
  });

  await t.test("get_consumption_vs_savings + savings rate", async () => {
    const [row]: Array<{ consumption: number; savings: number; income: number; savingsRate: number | null }> =
      await call("get_consumption_vs_savings", { days: 20, groupBy: "total" });
    near(row.consumption, 1555.74, "consumption");
    near(row.savings, 500, "savings");
    near(row.income, 3000, "income");
    // The tool reports savings rate as a rounded PERCENTAGE (16.7), not a ratio.
    near(row.savingsRate ?? 0, Math.round((500 / 3000) * 1000) / 10, "savings rate (percent)");
  });

  await t.test("get_top_merchants: inflow excludes transfer pseudo-income", async () => {
    const inflow: Array<{ merchant: string; total: number }> =
      await call("get_top_merchants", { days: 20, direction: "inflow", limit: 10, kind: "consumption" });
    assert.ok(!inflow.some((m) => m.merchant.includes("Payment")), "CC payment must not rank as income");
    assert.equal(inflow[0].merchant, "ACME PAYROLL");
    const outflow: Array<{ merchant: string; total: number }> =
      await call("get_top_merchants", { days: 20, direction: "outflow", limit: 10, kind: "consumption" });
    const ruths = outflow.find((m) => m.merchant === "Ruths Chris");
    assert.ok(ruths, "override merchant used for grouping");
    near(ruths!.total, 75, "Ruths Chris total");
  });

  await t.test("get_recurring_merchants: multi-month detection", async () => {
    const rows: Array<{ merchant: string; months: number; typicalAmount: number; totalCharges: number }> =
      await call("get_recurring_merchants", { days: 120 });
    const netflix = rows.find((r) => r.merchant === "Netflix");
    assert.ok(netflix, "netflix detected");
    assert.ok(netflix!.months >= 3, "spans several months");
    assert.equal(netflix!.totalCharges, 4);
    near(netflix!.typicalAmount, 15.49, "typical amount = median");
    assert.ok(!rows.some((r) => r.merchant === "Rent LLC"), "single-month merchant not recurring");
  });

  await t.test("compare_periods: window totals", async () => {
    const res: { periodA: { total: number }; periodB: { total: number }; totalDelta: number } =
      await call("compare_periods", { periodADaysAgo: 30, periodBDaysAgo: 0, windowDays: 30 });
    near(res.periodA.total, 15.49, "older window catches the d-35 Netflix charge");
    near(res.periodB.total, 1555.74, "newer window = consumption last 30d");
    near(res.totalDelta, 1555.74 - 15.49, "delta");
  });

  /* ------------------------------------------------------------------ */
  /* Balances, net worth, portfolio, budgets                             */
  /* ------------------------------------------------------------------ */

  await t.test("get_net_worth: effective-group classification", async () => {
    const nw: { assets: number; liabilities: number; netWorth: number; accountCount: number } =
      await call("get_net_worth");
    near(nw.assets, 37000, "assets = 5000 + 10000 + 20000 + partner 2000");
    near(nw.liabilities, 1200, "liabilities include the regrouped depository card");
    near(nw.netWorth, 35800, "net");
    assert.equal(nw.accountCount, 6);
  });

  await t.test("get_balances_by_group: honors user override", async () => {
    const rows: Array<{ group: string; balance: number; accounts: number }> = await call("get_balances_by_group");
    const by = new Map(rows.map((r) => [r.group, r]));
    near(by.get("cash")!.balance, 7000, "cash = U1 checking + partner");
    assert.equal(by.get("credit")!.accounts, 2, "regrouped card counts as credit");
    near(by.get("credit")!.balance, -1200, "credit balance");
    near(by.get("retirement")!.balance, 20000, "retirement");
  });

  await t.test("get_accounts / get_holdings / get_portfolio_summary", async () => {
    const accounts: Array<{ name: string; group: string; userGroupOverride: string | null }> = await call("get_accounts");
    assert.equal(accounts.length, 6);
    const regrouped = accounts.find((a) => a.name.startsWith("Regrouped"))!;
    assert.equal(regrouped.group, "credit");
    assert.equal(regrouped.userGroupOverride, "credit");

    const holdings: Array<{ ticker: string | null; value: number }> = await call("get_holdings", { accountId: BRK.id });
    assert.equal(holdings.length, 1);
    assert.equal(holdings[0].ticker, "AAPL");

    const pf: { totalValue: number; positionsCount: number; topPositions: Array<{ ticker: string | null; unrealizedGain: number | null }> } =
      await call("get_portfolio_summary");
    near(pf.totalValue, 30000, "investment account balances");
    assert.equal(pf.positionsCount, 2);
    assert.equal(pf.topPositions[0].ticker, "AAPL");
    near(pf.topPositions[0].unrealizedGain ?? 0, 500, "AAPL gain");
  });

  await t.test("get_budgets / check_budget_status", async () => {
    const budgets: Array<{ category: string; monthly: number }> = await call("get_budgets");
    assert.equal(budgets.length, 2);
    const status: Array<{ category: string; budget: number; spent: number; status: string }> =
      await call("check_budget_status");
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    // Mirror the tool's month-to-date semantics against the fixture list.
    const groceriesMTD = [d(2), d(5)].filter((x) => x >= monthStart).length * 50 + (d(3) >= monthStart ? 75 : 0);
    const g = status.find((r) => r.category === "Groceries")!;
    near(g.spent, groceriesMTD, "groceries month-to-date (incl. household)");
    assert.ok(["under", "near", "over"].includes(g.status));
  });

  /* ------------------------------------------------------------------ */
  /* Charts (shape) + misc read tools                                    */
  /* ------------------------------------------------------------------ */

  await t.test("chart tools return renderable _chart specs", async () => {
    const chartCalls: Array<[string, Record<string, unknown>]> = [
      ["chart_spending_trend", { days: 30, groupBy: "week", kind: "consumption" }],
      ["chart_category_breakdown", { days: 30, kind: "consumption" }],
      ["chart_cash_flow", { days: 30, groupBy: "week" }],
      ["chart_consumption_vs_savings", { days: 30, groupBy: "week" }],
      ["chart_savings_destinations", { days: 30 }],
      ["chart_recurring_merchants", { days: 120, limit: 5 }],
      ["chart_top_merchants", { days: 30, limit: 5 }],
      ["chart_budget_status", {}],
      ["chart_balances_by_type", {}],
      ["chart_balances_by_group", {}],
      ["chart_net_worth_history", { days: 30 }],
    ];
    for (const [name, args] of chartCalls) {
      const res: { _chart?: { type: string; data: unknown[] } } = await call(name, args);
      assert.ok(res._chart, `${name} returned a _chart spec`);
      assert.ok(Array.isArray(res._chart!.data), `${name} data is an array`);
    }
    const nwh: { _chart: { data: unknown[] } } = await call("chart_net_worth_history", { days: 30 });
    assert.equal(nwh._chart.data.length, 3, "3 seeded snapshots");
    const breakdown: { _chart: { data: Array<{ value: number }> } } = await call("chart_category_breakdown", { days: 20, kind: "consumption" });
    const sliceSum = breakdown._chart.data.reduce((x, r) => x + r.value, 0);
    near(sliceSum, 1555.74, "pie slices sum to consumption total");
  });

  await t.test("misc read tools: alerts, insights, categories, projection, categorization", async () => {
    assert.deepEqual(await call("get_alerts", { limit: 10 }), []);
    assert.deepEqual(await call("get_insights"), []);
    const cats: unknown = await call("list_categories");
    assert.ok(JSON.stringify(cats).includes("Groceries"));
    const proj: unknown = await call("project_cash_flow", { days: 30 });
    assert.ok(proj && typeof proj === "object");
    const report: { scanned: number; classified: number } = await call("run_categorization", { mode: "uncategorized", limit: 10 });
    assert.equal(report.scanned, 0, "no LLM credential → graceful zero report");
  });

  /* ------------------------------------------------------------------ */
  /* Mutating tools (run last)                                           */
  /* ------------------------------------------------------------------ */

  await t.test("memory tools: remember / recall / forget round-trip", async () => {
    const created: { ok: boolean; id: string; action: string } =
      await call("remember", { content: "Treats brokerage as cash", key: "brk-as-cash", pinned: true });
    assert.equal(created.action, "created");
    const updated: { id: string; action: string } =
      await call("remember", { content: "Treats brokerage as CASH", key: "brk-as-cash", pinned: true });
    assert.equal(updated.action, "updated");
    assert.equal(updated.id, created.id, "same key upserts");
    const found: Array<{ key: string | null }> = await call("recall", { query: "brokerage", limit: 10 });
    assert.equal(found.length, 1);
    const gone: { ok: boolean } = await call("forget", { key: "brk-as-cash" });
    assert.ok(gone.ok);
    assert.deepEqual(await call("recall", { limit: 10 }), []);
  });

  await t.test("set_transaction_category: set, cascade, clear, reject unknown", async () => {
    const target: Envelope = await call("search_transactions", { query: "TARGET", limit: 1 });
    const id = target.transactions[0].id as string;
    const set: { ok: boolean; category: string; subcategory: string } =
      await call("set_transaction_category", { transactionId: id, category: "kids", subcategory: "clothes, toys & gear" });
    assert.deepEqual([set.ok, set.category, set.subcategory], [true, "Kids", "Clothes, toys & gear"], "stored spelling");
    const after: Envelope = await call("search_transactions", { query: "TARGET", limit: 1 });
    assert.equal(after.transactions[0].category, "Kids");
    assert.equal(after.transactions[0].subcategory, "Clothes, toys & gear");
    const spend: Array<{ category: string; total: number }> =
      await call("get_spending_by_category", { days: 20, groupBy: "total", kind: "consumption" });
    near(spend.find((r) => r.category === "Kids")!.total, 30.25, "aggregates follow the override");
    const bySub: Array<{ category: string; subcategory: string | null; total: number }> =
      await call("get_spending_by_category", { days: 20, groupBy: "total", kind: "consumption", level: "subcategory" });
    near(bySub.find((r) => r.category === "Kids" && r.subcategory === "Clothes, toys & gear")!.total, 30.25, "subcategory level");
    const bad: { ok: boolean; error: string } = await call("set_transaction_category", { transactionId: id, category: "Electronics" });
    assert.equal(bad.ok, false, "names not on the list are refused");
    assert.match(bad.error, /Unknown category/);
    const wrongSub: { ok: boolean } = await call("set_transaction_category", { transactionId: id, category: "Kids", subcategory: "Mortgage" });
    assert.equal(wrongSub.ok, false, "subcategory must belong to the category");
    await call("set_transaction_category", { transactionId: id, category: null });
    const cleared: Envelope = await call("search_transactions", { query: "TARGET", limit: 1 });
    assert.equal(cleared.transactions[0].category, "Shopping", "null clears back to AI category");
    assert.equal(cleared.transactions[0].subcategory, null, "and its subcategory");
  });

  await t.test("bulk_set_category_by_merchant", async () => {
    const res: { updated: number } = await call("bulk_set_category_by_merchant", { matchSubstring: "NETFLIX", category: "Fun & subscriptions", subcategory: "Streaming & media" });
    assert.equal(res.updated, 4);
    const spend: Array<{ category: string; total: number }> =
      await call("get_spending_by_category", { days: 120, groupBy: "total", kind: "consumption" });
    near(spend.find((r) => r.category === "Fun & subscriptions")!.total, 61.96, "all four charges re-bucketed");
  });

  await t.test("category list: seeded per household, edits cascade, kinds drive totals", async () => {
    const { getTaxonomy, categoryScopeId } = await import("@/lib/finance/taxonomy");
    const tree = await getTaxonomy(u1.id);
    assert.ok(tree.find((c) => c.name === "Health")?.subcategories.some((x) => x.name === "Therapy"), "default list seeded");
    assert.equal(await categoryScopeId(u2.id), await categoryScopeId(u1.id), "household members share one list");
    assert.notEqual(await categoryScopeId(u3.id), await categoryScopeId(u1.id), "outsiders have their own");
    const partnerTree = await getTaxonomy(u2.id);
    assert.equal(partnerTree.length, tree.length, "partner sees the same list, seeded once");

    const listed: { categories: Array<{ name: string; kind: string; transactions: number; subcategories: Array<{ name: string; transactions: number }> }>; notOnList: Array<{ name: string }> } =
      await call("list_categories");
    const fun = listed.categories.find((c) => c.name === "Fun & subscriptions")!;
    assert.equal(fun.subcategories.find((x) => x.name === "Streaming & media")!.transactions, 4);
    assert.ok(listed.notOnList.some((x) => x.name === "Groceries"), "old names still in use are reported");

    // add + rename cascades to transactions
    assert.equal((await call("edit_categories", { action: "add", category: "Fun & subscriptions", subcategory: "Movies" }) as { ok: boolean }).ok, true);
    const renamed: { ok: boolean; updatedTransactions: number } =
      await call("edit_categories", { action: "rename", category: "Fun & subscriptions", subcategory: "Streaming & media", newName: "Streaming" });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.updatedTransactions, 4, "renaming a subcategory updates its transactions");
    const netflix: Envelope = await call("search_transactions", { query: "NETFLIX", limit: 10 });
    assert.ok(netflix.transactions.every((x) => x.subcategory === "Streaming"));

    // merge a subcategory into another
    const merged: { ok: boolean } = await call("edit_categories", { action: "merge", category: "Fun & subscriptions", subcategory: "Streaming", intoCategory: "Fun & subscriptions", intoSubcategory: "Movies" });
    assert.equal(merged.ok, true);
    const netflix2: Envelope = await call("search_transactions", { query: "NETFLIX", limit: 10 });
    assert.ok(netflix2.transactions.every((x) => x.subcategory === "Movies"));

    // deleting something in use is refused; unused is fine
    const refused: { ok: boolean } = await call("edit_categories", { action: "delete", category: "Fun & subscriptions", subcategory: "Movies" });
    assert.equal(refused.ok, false, "in-use subcategory can't be deleted");
    assert.equal((await call("edit_categories", { action: "delete", category: "Work & professional", subcategory: "Work expenses" }) as { ok: boolean }).ok, true);

    // a category's kind decides how it counts
    const before: Array<{ category: string; total: number }> =
      await call("get_spending_by_category", { days: 120, groupBy: "total", kind: "consumption" });
    assert.ok(before.some((r) => r.category === "Fun & subscriptions"));
    await call("edit_categories", { action: "set_kind", category: "Fun & subscriptions", kind: "saving" });
    const after: Array<{ category: string; total: number }> =
      await call("get_spending_by_category", { days: 120, groupBy: "total", kind: "consumption" });
    assert.ok(!after.some((r) => r.category === "Fun & subscriptions"), "a saving-kind category leaves spending");
    const saved: Array<{ category: string; total: number }> =
      await call("get_spending_by_category", { days: 120, groupBy: "total", kind: "savings" });
    near(saved.find((r) => r.category === "Fun & subscriptions")!.total, 61.96, "and counts as saving");
    await call("edit_categories", { action: "set_kind", category: "Fun & subscriptions", kind: "spending" });

    // renaming a whole category carries its transactions and keeps their subcategories
    const catRename: { ok: boolean; updatedTransactions: number } =
      await call("edit_categories", { action: "rename", category: "Fun & subscriptions", newName: "Entertainment & media" });
    assert.equal(catRename.updatedTransactions, 4);
    const netflix3: Envelope = await call("search_transactions", { query: "NETFLIX", limit: 10 });
    assert.ok(netflix3.transactions.every((x) => x.category === "Entertainment & media" && x.subcategory === "Movies"));

    // names not on the list can be moved onto it
    const { reassignUnlisted } = await import("@/lib/finance/taxonomy");
    const moved = await reassignUnlisted(u1.id, "Groceries", { category: "Food", subcategory: "Groceries" });
    assert.equal(moved.ok, true);
    const groceries: Envelope = await call("search_transactions", { query: "WHOLE FOODS", limit: 10 });
    assert.ok(groceries.transactions.every((x) => x.category === "Food" && x.subcategory === "Groceries"));
  });

  await t.test("set_account_group: override + clear", async () => {
    await call("set_account_group", { accountId: BRK.id, group: "cash" });
    let rows: Array<{ group: string; balance: number }> = await call("get_balances_by_group");
    near(rows.find((r) => r.group === "cash")!.balance, 17000, "brokerage now counts as cash");
    await call("set_account_group", { accountId: BRK.id, group: "clear" });
    rows = await call("get_balances_by_group");
    near(rows.find((r) => r.group === "brokerage")!.balance, 10000, "clear restores system group");
  });

  await t.test("family members: held-for tagging, exclusion, gifts, member views", async () => {
    // Tag the brokerage as held for Emma — member auto-created, history rebuilt.
    const tagged: { ok: boolean; heldFor: string | null } = await call("set_account_held_for", { accountId: BRK.id, heldFor: "Emma" });
    assert.equal(tagged.ok, true);
    assert.equal(tagged.heldFor, "Emma");

    // Net worth excludes her money and reports it separately.
    const nw: { assets: number; heldForFamilyTotal: number; heldForAccountCount: number; accountCount: number } =
      await call("get_net_worth");
    near(nw.assets, 27000, "assets exclude Emma's brokerage");
    near(nw.heldForFamilyTotal, 10000, "held-for total reported");
    assert.equal(nw.heldForAccountCount, 1);
    assert.equal(nw.accountCount, 5, "own account count excludes hers");

    // Group balances and own portfolio/holdings exclude her accounts.
    const groups: Array<{ group: string; balance: number }> = await call("get_balances_by_group");
    assert.ok(!groups.some((g) => g.group === "brokerage"), "brokerage group gone from own balances");
    const pfOwn: { totalValue: number; positionsCount: number } = await call("get_portfolio_summary");
    near(pfOwn.totalValue, 20000, "own portfolio = 401k only");
    assert.equal(pfOwn.positionsCount, 1);
    const ownHoldings: Array<{ ticker: string | null }> = await call("get_holdings");
    assert.ok(!ownHoldings.some((h) => h.ticker === "AAPL"), "own holdings exclude Emma's AAPL");

    // Member-scoped views (case-insensitive name lookup).
    const pfEmma: { familyMember: string | null; totalValue: number; topPositions: Array<{ ticker: string | null }> } =
      await call("get_portfolio_summary", { familyMember: "emma" });
    assert.equal(pfEmma.familyMember, "Emma");
    near(pfEmma.totalValue, 10000, "Emma's portfolio value");
    assert.equal(pfEmma.topPositions[0].ticker, "AAPL");
    const emmaHoldings: Array<{ ticker: string | null }> = await call("get_holdings", { familyMember: "Emma" });
    assert.deepEqual(emmaHoldings.map((h) => h.ticker), ["AAPL"]);
    const unknown: { error?: string; availableMembers?: string[] } =
      await call("get_portfolio_summary", { familyMember: "Nobody" });
    assert.ok(unknown.error, "unknown member returns an error");
    assert.deepEqual(unknown.availableMembers, ["Emma"]);

    const members: Array<{ name: string; totalValue: number; accounts: Array<{ name: string }> }> =
      await call("get_family_members");
    assert.equal(members.length, 1);
    assert.equal(members[0].name, "Emma");
    near(members[0].totalValue, 10000, "member roll-up total");
    assert.equal(members[0].accounts.length, 1);

    // Backfill populated her daily history; today's point = current balance.
    const hist: { _chart: { data: Array<{ net: number }> } } =
      await call("chart_net_worth_history", { days: 30, familyMember: "Emma" });
    assert.ok(hist._chart.data.length >= 28, "member snapshots backfilled");
    near(hist._chart.data[hist._chart.data.length - 1].net, 10000, "latest member value = balance");

    // Gifts: money arriving in her account is a gift; her dividends are hers,
    // not the user's income.
    await db.insert(s.transactions).values([
      { accountId: BRK.id, userId: u1.id, externalTxId: "gift-1", date: d(2), amount: "1000", name: "CONTRIBUTION FROM CHECKING", isTransfer: true },
      { accountId: BRK.id, userId: u1.id, externalTxId: "div-1", date: d(2), amount: "25", name: "AAPL DIVIDEND", aiCategory: "Income — Dividend" },
    ]);
    const [flow]: Array<{ consumption: number; savings: number; gifts: number; income: number; net: number }> =
      await call("get_consumption_vs_savings", { days: 20, groupBy: "total" });
    near(flow.gifts, 1000, "contribution counts as a gift; dividend excluded");
    near(flow.income, 3000, "Emma's dividend is not the user's income");
    near(flow.savings, 500, "gifts are not savings");
    near(flow.net, 3000 - flow.consumption - 500 - 1000, "net subtracts gifts");

    // Untag: her balance rejoins the user's net worth.
    const cleared: { ok: boolean; heldFor: string | null } = await call("set_account_held_for", { accountId: BRK.id, heldFor: "clear" });
    assert.equal(cleared.heldFor, null);
    const nwAfter: { assets: number; heldForFamilyTotal: number } = await call("get_net_worth");
    near(nwAfter.assets, 37000, "assets restored after clearing");
    near(nwAfter.heldForFamilyTotal, 0, "nothing held for family");
  });

  /* ------------------------------------------------------------------ */
  /* Coverage                                                            */
  /* ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ */
  /* Retention: captured transactions outlive their connection           */
  /* ------------------------------------------------------------------ */

  await t.test("deleting a connection keeps its accounts and transactions", async () => {
    const { eq, and, isNull } = await import("drizzle-orm");

    const [ru] = await db.insert(s.users).values({ email: "retain@test.local", name: "R" }).returning();
    const [rc] = await db
      .insert(s.connections)
      .values({ userId: ru.id, accessUrlCipher: "x", orgName: "RetainBank" })
      .returning();
    const [ra] = await db
      .insert(s.financialAccounts)
      .values({
        connectionId: rc.id,
        userId: ru.id,
        externalAccountId: "retain-ext-1",
        name: "Retain Checking",
        type: "depository",
        accountGroup: "cash",
        currentBalance: "500",
      })
      .returning();
    await db.insert(s.transactions).values({
      accountId: ra.id,
      userId: ru.id,
      externalTxId: "retain-tx-1",
      date: d(10),
      amount: "-25",
      name: "OLD COFFEE",
    });

    // The removal path: archive the accounts, then drop the connection row.
    await db
      .update(s.financialAccounts)
      .set({ archivedAt: new Date() })
      .where(eq(s.financialAccounts.connectionId, rc.id));
    await db.delete(s.connections).where(eq(s.connections.id, rc.id));

    // The account survives, orphaned and archived — NOT cascade-deleted.
    const [acct] = await db
      .select()
      .from(s.financialAccounts)
      .where(eq(s.financialAccounts.id, ra.id));
    assert.ok(acct, "account must survive its connection being deleted");
    assert.equal(acct.connectionId, null, "connection_id is set null, not cascaded");
    assert.ok(acct.archivedAt, "orphaned account is archived");

    // The transaction survives.
    const txs = await db
      .select()
      .from(s.transactions)
      .where(eq(s.transactions.accountId, ra.id));
    assert.equal(txs.length, 1, "captured transactions are never deleted");
    assert.equal(txs[0].name, "OLD COFFEE");

    // Archived balances stop counting toward net worth.
    const nw = await findTool("get_net_worth")!.execute({}, { userId: ru.id });
    assert.equal((nw as { assets: number }).assets, 0, "archived balance must not count");

    // Re-syncing the same external account re-adopts the existing row, so the
    // history reattaches instead of forking into a second account.
    const [rc2] = await db
      .insert(s.connections)
      .values({ userId: ru.id, accessUrlCipher: "x", orgName: "RetainBank" })
      .returning();
    await db
      .update(s.financialAccounts)
      .set({ connectionId: rc2.id, archivedAt: null })
      .where(
        and(
          eq(s.financialAccounts.userId, ru.id),
          eq(s.financialAccounts.externalAccountId, "retain-ext-1"),
          isNull(s.financialAccounts.connectionId),
        ),
      );
    const rows = await db
      .select()
      .from(s.financialAccounts)
      .where(eq(s.financialAccounts.userId, ru.id));
    assert.equal(rows.length, 1, "reconnect adopts the existing row, no duplicate account");
    assert.equal(rows[0].id, ra.id, "same account row, so its transactions come back with it");
    assert.equal(rows[0].archivedAt, null, "re-adopted account is active again");
  });

  await t.test("import_transactions: dedupe, transfer flag, feed-overlap guard, scoping", async () => {
    // Isolated user so the background snapshot/categorize it kicks off can't
    // disturb the shared fixtures.
    const [iu] = await db.insert(s.users).values({ email: "importer@test.local", name: "Importer" }).returning();
    const [ia] = await db
      .insert(s.financialAccounts)
      .values({
        userId: iu.id,
        externalAccountId: "import-ext-1",
        name: "Import Checking (9999)",
        type: "depository",
        subtype: "checking",
        accountGroup: "cash",
        currentBalance: "100",
        source: "simplefin",
      })
      .returning();
    // The live feed's history starts 5 days ago.
    await db.insert(s.transactions).values({
      accountId: ia.id, userId: iu.id, externalTxId: "feed-1", date: d(5), amount: "-12", name: "FEED ROW",
    });
    const day = (n: number) => d(n).toISOString().slice(0, 10);
    const rows = [
      { date: day(30), amount: -4.5, name: "STARBUCKS 08882", reference: "s-001" },
      { date: day(30), amount: -4.5, name: "STARBUCKS 08882", reference: "s-002" },
      { date: day(20), amount: -800, name: "CAPITAL ONE AUTOPAY PYMT", reference: "s-003" },
      { date: day(2), amount: -60, name: "ALSO IN FEED", reference: "s-004" },
    ];
    type R = { ok: boolean; inserted: number; duplicatesSkipped: number; overlapSkipped: number; firstSyncedDate: string | null; error?: string };

    const first: R = await call("import_transactions", { accountId: ia.id, rows }, iu.id);
    assert.equal(first.ok, true);
    assert.equal(first.inserted, 3, "same-day same-amount rows with distinct references both land");
    assert.equal(first.overlapSkipped, 1, "row dated inside the feed window is held back");
    assert.equal(first.firstSyncedDate, day(5));

    const again: R = await call("import_transactions", { accountId: ia.id, rows }, iu.id);
    assert.equal(again.inserted, 0, "re-import is a no-op");
    assert.equal(again.duplicatesSkipped, 3);

    const forced: R = await call("import_transactions", { accountId: ia.id, rows, allowOverlap: true }, iu.id);
    assert.equal(forced.inserted, 1, "allowOverlap imports the held-back row");

    const imported = await db.select().from(s.transactions).where(eq(s.transactions.accountId, ia.id));
    assert.equal(imported.length, 5);
    assert.equal(imported.find((x) => x.name === "CAPITAL ONE AUTOPAY PYMT")?.isTransfer, true, "card payment flagged as transfer");
    // The guard keys off feed rows only — imported rows never move the cutoff.
    const later: R = await call("import_transactions", { accountId: ia.id, rows: [{ date: day(40), amount: -1, name: "OLDER", reference: "s-005" }] }, iu.id);
    assert.equal(later.firstSyncedDate, day(5));

    const outsider: R = await call("import_transactions", { accountId: ia.id, rows }, u3.id);
    assert.equal(outsider.ok, false, "cannot import into another household's account");

    const audit = findTool("import_transactions")!.auditArgs!({ accountId: ia.id, rows, allowOverlap: null }) as Record<string, unknown>;
    assert.deepEqual(audit, { accountId: ia.id, rowCount: 4, firstDate: day(30), lastDate: day(2), allowOverlap: false }, "audit log keeps a summary, not the rows");
  });

  await t.test("AI off: payee defaults from manual choices, always-review payees wait", async () => {
    const [mu] = await db.insert(s.users).values({ email: "manual@test.local", name: "Manual" }).returning();
    const [ma] = await db
      .insert(s.financialAccounts)
      .values({ userId: mu.id, externalAccountId: "manual-ext-1", name: "Manual Card (8888)", type: "credit", accountGroup: "credit", currentBalance: "0", source: "simplefin" })
      .returning();
    const tx = async (name: string, daysAgo: number, extra: Partial<typeof s.transactions.$inferInsert> = {}) => {
      const [row] = await db
        .insert(s.transactions)
        .values({ accountId: ma.id, userId: mu.id, externalTxId: `m-${Math.random()}`, date: d(daysAgo), amount: "-20", name, ...extra })
        .returning();
      return row;
    };
    const off: { ok: boolean } = await call("set_ai_categorization", { enabled: false }, mu.id);
    assert.equal(off.ok, true);
    // Earlier history: one manual choice, one AI pick.
    await tx("CORNER CAFE", 30, { overrideCategory: "Food", overrideSubcategory: "Coffee & snacks" });
    await tx("MYSTERY SHOP", 30, { aiCategory: "Shopping", aiClassifiedAt: new Date(), autoCategorySource: "ai" });
    await tx("AMAZON MKTPL", 30, { overrideCategory: "Shopping", overrideSubcategory: "Household supplies" });
    await call("set_payee_review", { payee: "AMAZON MKTPL", alwaysReview: true }, mu.id);
    const cafe = await tx("CORNER CAFE", 1);
    const mystery = await tx("MYSTERY SHOP", 1);
    const fresh = await tx("BRAND NEW PLACE", 1);
    const amazon = await tx("AMAZON MKTPL", 1);

    const { categorizeUncategorized } = await import("@/lib/finance/categorize");
    const report = await categorizeUncategorized(mu.id);
    assert.equal(report.fromCache, 1, "only the manually categorized payee is filled in");
    const get = async (id: string) => (await db.select().from(s.transactions).where(eq(s.transactions.id, id)))[0];
    const c = await get(cafe.id);
    assert.deepEqual([c.aiCategory, c.aiSubcategory, c.autoCategorySource], ["Food", "Coffee & snacks", "payee"], "copied from your last choice");
    assert.equal((await get(mystery.id)).aiCategory, null, "an earlier AI pick is never copied with AI off");
    assert.equal((await get(fresh.id)).aiCategory, null, "a new payee waits for you");
    assert.equal((await get(amazon.id)).aiCategory, null, "an always-review payee waits even with history");

    const refused: { ok: boolean; error: string } = await call("run_categorization", { mode: "all", limit: 10 }, mu.id);
    assert.equal(refused.ok, false, "AI recategorization is refused while AI is off");
    assert.match(refused.error, /AI categorization is off/);

    // Status filter sees the three states.
    const { transactionWhere } = await import("@/lib/finance/transactionFilters");
    const count = async (status: "needs" | "ai" | "payee" | "manual") =>
      (await db.select({ id: s.transactions.id }).from(s.transactions)
        .leftJoin(s.financialAccounts, eq(s.financialAccounts.id, s.transactions.accountId))
        .where(await transactionWhere(mu.id, { status }))).length;
    assert.equal(await count("payee"), 1);
    assert.equal(await count("ai"), 1);
    assert.equal(await count("manual"), 2);
    assert.equal(await count("needs"), 3);

    // Payee review: list, categorize a whole payee, notes, always-review view.
    type Payees = { total: number; payees: Array<{ key: string; count: number; manual: number; lastChoice: number; needs: number; unreviewed: number; alwaysReview: boolean; note: string | null; categories: Array<{ category: string | null }> }> };
    const all: Payees = await call("list_payees", { show: "all" }, mu.id);
    const cafeP = all.payees.find((p) => p.key === "corner cafe")!;
    assert.deepEqual([cafeP.count, cafeP.manual, cafeP.lastChoice], [2, 1, 1]);
    const attention: Payees = await call("list_payees", { show: "attention" }, mu.id);
    assert.ok(attention.payees.some((p) => p.key === "brand new place"), "uncategorized payee needs attention");
    assert.ok(!attention.payees.some((p) => p.key === "amazon mktpl"), "always-review payees are listed separately");
    const review: Payees = await call("list_payees", { show: "review" }, mu.id);
    assert.deepEqual(review.payees.map((p) => p.key), ["amazon mktpl"]);
    const set: { ok: boolean; updated: number } = await call("categorize_payee", { payee: "brand new place", category: "Food", subcategory: "Restaurants & takeout" }, mu.id);
    assert.deepEqual([set.ok, set.updated], [true, 1]);
    const refusedCat: { ok: boolean } = await call("categorize_payee", { payee: "brand new place", category: "Nope" }, mu.id);
    assert.equal(refusedCat.ok, false, "categories must be on the list");
    const after: Payees = await call("list_payees", { show: "attention" }, mu.id);
    assert.ok(!after.payees.some((p) => p.key === "brand new place"), "a categorized payee leaves the attention list");
    await call("set_payee_review", { payee: "mystery shop", note: "Corner hardware store" }, mu.id);
    const found: Payees = await call("list_payees", { show: "all", search: "hardware" }, mu.id);
    assert.deepEqual(found.payees.map((p) => [p.key, p.note]), [["mystery shop", "Corner hardware store"]], "notes are searchable");
    // A later transaction from the newly categorized payee follows the choice.
    const later = await tx("BRAND NEW PLACE", 0);
    await categorizeUncategorized(mu.id);
    assert.equal((await get(later.id)).aiCategory, "Food", "the payee's new default applies");

    // A manual category decides transfer status, whatever the bank feed guessed.
    const ins = await tx("LIFE INS CO EDI PYMNTS TRANSFER", 3, { isTransfer: true });
    await call("categorize_payee", { payee: "life ins co edi pymnts transfer", category: "Insurance", subcategory: "Life" }, mu.id);
    assert.equal((await get(ins.id)).overrideIsTransfer, false, "a non-transfer category clears the feed's transfer guess");
    const spent: Array<{ category: string }> = await call("get_spending_by_category", { days: 30, groupBy: "total", kind: "consumption" }, mu.id);
    assert.ok(spent.some((r) => r.category === "Insurance"), "so it counts as spending");
    await call("edit_categories", { action: "set_kind", category: "Insurance", kind: "transfer" }, mu.id);
    assert.equal((await get(ins.id)).overrideIsTransfer, true, "changing a category's kind carries through to its transactions");
    await call("edit_categories", { action: "set_kind", category: "Insurance", kind: "spending" }, mu.id);
    assert.equal((await get(ins.id)).overrideIsTransfer, false);
    const card = await tx("PAYMENT THANK YOU", 2, { amount: "50" });
    await call("set_transaction_category", { transactionId: card.id, category: "Not counted", subcategory: "Card payment" }, mu.id);
    assert.equal((await get(card.id)).overrideIsTransfer, true, "Not counted categories are transfers");
    await call("set_transaction_category", { transactionId: card.id, category: null }, mu.id);
    assert.equal((await get(card.id)).overrideIsTransfer, null, "clearing the category clears the manual flag too");
  });

  await t.test("trips: household-wide, tag any category, totals net of refunds", async () => {
    const [ta] = await db
      .insert(s.financialAccounts)
      .values({ userId: u2.id, externalAccountId: "trip-ext-1", name: "Trip Card (4242)", type: "credit", accountGroup: "credit", currentBalance: "0", source: "simplefin" })
      .returning();
    const at = (iso: string) => new Date(`${iso}T15:00:00.000Z`);
    const tx = async (name: string, iso: string, amount: string, extra: Partial<typeof s.transactions.$inferInsert> = {}) => {
      const [row] = await db
        .insert(s.transactions)
        .values({ accountId: ta.id, userId: u2.id, externalTxId: `trip-${Math.random()}`, date: at(iso), amount, name, ...extra })
        .returning();
      return row;
    };
    const flight = await tx("UNITED AIRLINES TICKET", "2023-01-05", "-400", { overrideCategory: "Travel", overrideSubcategory: "Flights" });
    const dinner = await tx("ZZTRIP BISTRO", "2023-03-11", "-80", { overrideCategory: "Food", overrideSubcategory: "Restaurants & takeout" });
    const museum = await tx("ZZTRIP MUSEUM", "2023-03-12", "-30", { aiCategory: "Fun & subscriptions", autoCategorySource: "ai" });
    const refund = await tx("ZZTRIP MUSEUM REFUND", "2023-03-13", "10", { aiCategory: "Fun & subscriptions", autoCategorySource: "ai" });
    const payment = await tx("ZZTRIP CARD PAYMENT", "2023-03-12", "200", { isTransfer: true });
    const outside = await tx("ZZTRIP AFTER", "2023-03-20", "-50");

    // u1 creates the trip; u2 (same household) sees it; names are unique per household.
    const made: { ok: boolean; trip: { id: string } } = await call("edit_trips", { action: "add", name: "2023-03 Test City", startDate: "2023-03-11", endDate: "2023-03-12" }, u1.id);
    assert.equal(made.ok, true);
    const dup: { ok: boolean } = await call("edit_trips", { action: "add", name: "2023-03 test city" }, u2.id);
    assert.equal(dup.ok, false, "trip names are unique in a household, ignoring case");
    const backwards: { ok: boolean } = await call("edit_trips", { action: "add", name: "Backwards", startDate: "2023-03-12", endDate: "2023-03-11" }, u1.id);
    assert.equal(backwards.ok, false, "a trip can't end before it starts");

    // Candidates: the trip's dates ±1 day, from any household member's accounts.
    type Detail = { id: string; spend: number; count: number; byCategory: Array<{ category: string; spend: number }>; transactions: Array<{ id: string }>; candidates: Array<{ id: string }> };
    const cand: Detail = await call("list_trips", { trip: "2023-03 Test City", candidates: true }, u2.id);
    const candIds = cand.candidates.map((x) => x.id);
    for (const r of [dinner, museum, refund, payment]) assert.ok(candIds.includes(r.id), "in-window charge suggested");
    assert.ok(!candIds.includes(outside.id), "charges after the window aren't suggested");
    assert.ok(!candIds.includes(flight.id), "flights booked months ahead need a search");
    const searched: Detail = await call("list_trips", { trip: made.trip.id, search: "united airlines" }, u1.id);
    assert.deepEqual(searched.candidates.map((x) => x.id), [flight.id], "search reaches any date");

    // Outsiders can neither see nor tag.
    const outsider: { trips: unknown[] } = await call("list_trips", {}, u3.id);
    assert.equal(outsider.trips.length, 0);
    const refusedTag: { ok: boolean } = await call("set_transaction_trip", { trip: "2023-03 Test City", transactionIds: [dinner.id] }, u3.id);
    assert.equal(refusedTag.ok, false, "another household's trip is invisible");

    const tagged: { ok: boolean; updated: number } = await call(
      "set_transaction_trip",
      { trip: "2023-03 Test City", transactionIds: [flight.id, dinner.id, museum.id, refund.id, payment.id] },
      u1.id,
    );
    assert.deepEqual([tagged.ok, tagged.updated], [true, 5]);
    const { trips: list }: { trips: Detail[] } = await call("list_trips", {}, u2.id);
    const trip = list.find((x) => x.id === made.trip.id)!;
    assert.equal(trip.count, 5);
    near(trip.spend, 400 + 80 + 30 - 10, "trip total: money out minus refunds, transfers left out");
    near(trip.byCategory.find((c) => c.category === "Travel")!.spend, 400, "flights count");
    near(trip.byCategory.find((c) => c.category === "Food")!.spend, 80, "and meals outside Travel");

    // Transaction list filter by trip.
    const { transactionWhere } = await import("@/lib/finance/transactionFilters");
    const byTrip = await db.select({ id: s.transactions.id }).from(s.transactions)
      .leftJoin(s.financialAccounts, eq(s.financialAccounts.id, s.transactions.accountId))
      .where(await transactionWhere(u1.id, { trip: made.trip.id }));
    assert.equal(byTrip.length, 5);

    // Clearing a tag, renaming, and deleting (which only untags).
    await call("set_transaction_trip", { trip: null, transactionIds: [payment.id] }, u1.id);
    const renamed: { ok: boolean } = await call("edit_trips", { action: "update", trip: made.trip.id, name: "2023-03 Renamed", endDate: null }, u2.id);
    assert.equal(renamed.ok, true);
    const detail: Detail = await call("list_trips", { trip: "2023-03 renamed" }, u1.id);
    assert.equal(detail.transactions.length, 4);
    const del: { ok: boolean; untagged: number } = await call("edit_trips", { action: "delete", trip: "2023-03 Renamed" }, u1.id);
    assert.deepEqual([del.ok, del.untagged], [true, 4]);
    const [d1] = await db.select().from(s.transactions).where(eq(s.transactions.id, dinner.id));
    assert.deepEqual([d1.tripId, d1.overrideCategory], [null, "Food"], "deleting a trip keeps the categories");
  });

  await t.test("every registered tool was exercised", () => {
    const missing = financeTools.map((x) => x.name).filter((n) => !called.has(n));
    assert.deepEqual(missing, [], `uncovered tools: ${missing.join(", ")}`);
  });

  await (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
});
