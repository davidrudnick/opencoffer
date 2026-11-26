import { auth } from "@/auth";
import { redirect } from "next/navigation";
import { AppBar } from "@/components/AppBar";
import { listPayees } from "@/lib/finance/payees";
import { getTaxonomy } from "@/lib/finance/taxonomy";
import { PayeesClient } from "./PayeesClient";

export const dynamic = "force-dynamic";

const DEFAULT_SINCE = "2025-01-01";

export default async function PayeesPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const userId = session.user.id;
  const [initial, taxonomy] = await Promise.all([
    listPayees(userId, { since: DEFAULT_SINCE, show: "attention", limit: 50 }),
    getTaxonomy(userId),
  ]);
  return (
    <>
      <AppBar title="Payees" subtitle="Categorize each payee once; new transactions follow your choice" />
      <div className="p-4 pb-24 md:p-8 md:pb-8">
        <PayeesClient
          initial={initial}
          defaultSince={DEFAULT_SINCE}
          categories={taxonomy.map((c) => ({ name: c.name, kind: c.kind, subcategories: c.subcategories.map((x) => x.name) }))}
        />
      </div>
    </>
  );
}
