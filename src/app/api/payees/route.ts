import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { listPayees } from "@/lib/finance/payees";

/** Payees for the review page: ?since=YYYY-MM-DD&show=attention|done|review|all&q=&limit=&offset= */
export async function GET(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const u = new URL(req.url);
  const show = (["attention", "done", "review", "all"] as const).find((v) => v === u.searchParams.get("show")) ?? "attention";
  const since = u.searchParams.get("since");
  const result = await listPayees(session.user.id, {
    since: since && /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : null,
    show,
    search: u.searchParams.get("q"),
    limit: Number(u.searchParams.get("limit")) || 50,
    offset: Number(u.searchParams.get("offset")) || 0,
  });
  return NextResponse.json(result);
}
