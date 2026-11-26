import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { setPayeeNote } from "@/lib/finance/payees";

const body = z.object({
  payeeKey: z.string().trim().min(1).max(500),
  note: z.string().max(500).nullable(),
});

/** Save what a payee is, in your words. */
export async function PUT(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
  await setPayeeNote(session.user.id, parsed.data.payeeKey, parsed.data.note);
  return NextResponse.json({ ok: true });
}
