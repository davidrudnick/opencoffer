import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { tripCandidates } from "@/lib/finance/trips";

/** Transactions that may belong to the trip: ?q= searches all dates; otherwise the trip's dates ±1 day (or ?from=&to=). */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const u = new URL(req.url);
  const r = await tripCandidates(session.user.id, id, {
    search: u.searchParams.get("q"),
    from: u.searchParams.get("from"),
    to: u.searchParams.get("to"),
  });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 404 });
  return NextResponse.json(r);
}
