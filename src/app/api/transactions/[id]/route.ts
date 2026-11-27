import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { auth } from "@/auth";
import { db } from "@/lib/db/client";
import { transactions } from "@/lib/db/schema";
import { getTaxonomy, resolveCategory } from "@/lib/finance/taxonomy";
import { setTransactionsTrip } from "@/lib/finance/trips";

const patch = z.object({
  overrideCategory: z.string().max(64).nullable().optional(),
  overrideSubcategory: z.string().max(64).nullable().optional(),
  overrideMerchant: z.string().max(120).nullable().optional(),
  overrideIsTransfer: z.boolean().nullable().optional(),
  userNotes: z.string().max(500).nullable().optional(),
  isRecurring: z.boolean().optional(),
  /** The trip this transaction belongs to; null clears it. */
  tripId: z.string().uuid().nullable().optional(),
});

const FINANCE_PATHS = [
  "/dashboard",
  "/dashboard/charts",
  "/dashboard/subscriptions",
  "/dashboard/investments",
  "/dashboard/transactions",
  "/dashboard/trips",
];

function revalidateFinancePaths() {
  for (const path of FINANCE_PATHS) revalidatePath(path);
}

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = patch.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const { tripId, ...values } = parsed.data;
  if (tripId !== undefined) {
    const r = await setTransactionsTrip(session.user.id, tripId, [id]);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
  }
  if (values.overrideCategory === null) {
    // Clearing the manual category falls back to the AI's category and subcategory.
    values.overrideSubcategory = null;
  } else if (values.overrideCategory !== undefined || values.overrideSubcategory !== undefined) {
    const [current] = await db
      .select({ overrideCategory: transactions.overrideCategory, aiCategory: transactions.aiCategory, category: transactions.category })
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.userId, session.user.id)));
    if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });
    const cat = values.overrideCategory ?? current.overrideCategory ?? current.aiCategory ?? current.category;
    if (!cat) return NextResponse.json({ error: "Pick a category before a subcategory." }, { status: 400 });
    const resolved = resolveCategory(await getTaxonomy(session.user.id), cat, values.overrideSubcategory ?? null);
    if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
    values.overrideCategory = resolved.category;
    values.overrideSubcategory = resolved.subcategory;
    // A manual category decides transfer status: "Not counted"-kind categories are transfers.
    const tree = await getTaxonomy(session.user.id);
    values.overrideIsTransfer = tree.find((c) => c.name === resolved.category)?.kind === "transfer";
  }
  if (Object.keys(values).length > 0) await db
    .update(transactions)
    .set(values)
    .where(and(eq(transactions.id, id), eq(transactions.userId, session.user.id)));
  revalidateFinancePaths();
  return NextResponse.json({ ok: true });
}
