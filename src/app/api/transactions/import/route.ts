import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/lib/db/client";
import { financialAccounts } from "@/lib/db/schema";
import { snapshotNetWorthForUser } from "@/lib/finance/netWorthSnapshot";
import { importSchema } from "@/lib/finance/importRows";
import { insertImportRows } from "@/lib/finance/importTransactions";

function revalidateTransactionPaths() {
  revalidatePath("/dashboard");
  revalidatePath("/dashboard/charts");
  revalidatePath("/dashboard/transactions");
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = importSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });

  const [account] = await db
    .select({
      id: financialAccounts.id,
      currency: financialAccounts.isoCurrencyCode,
      type: financialAccounts.type,
    })
    .from(financialAccounts)
    .where(and(eq(financialAccounts.id, parsed.data.accountId), eq(financialAccounts.userId, session.user.id)))
    .limit(1);

  if (!account) return NextResponse.json({ error: "account not found" }, { status: 404 });

  const { inserted } = await insertImportRows(
    { id: account.id, userId: session.user.id, currency: account.currency, type: account.type },
    parsed.data.rows,
  );

  revalidateTransactionPaths();
  void snapshotNetWorthForUser(session.user.id).catch((error) => {
    console.error("[transactions/import] snapshot failed:", error);
  });
  import("@/lib/finance/categorize")
    .then((m) => m.categorizeUncategorized(session.user.id))
    .then((r) => console.log("[transactions/import] categorize:", r))
    .catch((error) => console.error("[transactions/import] categorize failed:", error));

  return NextResponse.json({ inserted, skipped: parsed.data.rows.length - inserted });
}
