import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { auth } from "@/auth";
import { setTransactionsTrip } from "@/lib/finance/trips";

const body = z.object({
  tripId: z.string().uuid().nullable(),
  transactionIds: z.array(z.string().uuid()).min(1).max(1000),
});

/** Tag transactions with a trip, or clear their trip with tripId = null. */
export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  const r = await setTransactionsTrip(session.user.id, parsed.data.tripId, parsed.data.transactionIds);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 400 });
  revalidatePath("/dashboard/trips", "layout");
  revalidatePath("/dashboard/transactions");
  return NextResponse.json(r);
}
