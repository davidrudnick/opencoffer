import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auth } from "@/auth";
import { categorizePayee } from "@/lib/finance/payees";

const body = z.object({
  payeeKey: z.string().trim().min(1).max(500),
  category: z.string().trim().min(1).max(64),
  subcategory: z.string().trim().min(1).max(64).nullable(),
});

/** Set a category on every transaction of a payee, as your own choice. */
export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const result = await categorizePayee(session.user.id, parsed.data.payeeKey, parsed.data.category, parsed.data.subcategory);
  if (!result.ok) return NextResponse.json(result, { status: 400 });
  for (const p of ["/dashboard", "/dashboard/charts", "/dashboard/transactions", "/dashboard/payees"]) revalidatePath(p);
  return NextResponse.json(result);
}
