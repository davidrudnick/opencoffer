import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auth } from "@/auth";
import { setAlwaysReview } from "@/lib/finance/payees";

const body = z.object({
  payeeKey: z.string().trim().min(1).max(500),
  alwaysReview: z.boolean(),
});

/** Mark a payee as always needing a manual category (or undo it). */
export async function PUT(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  await setAlwaysReview(session.user.id, parsed.data.payeeKey, parsed.data.alwaysReview);
  revalidatePath("/dashboard/transactions");
  return NextResponse.json({ ok: true });
}
