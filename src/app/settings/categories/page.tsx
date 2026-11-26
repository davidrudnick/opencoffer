import { auth } from "@/auth";
import { redirect } from "next/navigation";
import { AppBar } from "@/components/AppBar";
import { categoryUsage, getTaxonomy } from "@/lib/finance/taxonomy";
import { aiCategorizationEnabled } from "@/lib/finance/payees";
import { CategoriesClient } from "./CategoriesClient";

export default async function CategoriesPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const [tree, usage, aiOn] = await Promise.all([
    getTaxonomy(session.user.id),
    categoryUsage(session.user.id),
    aiCategorizationEnabled(session.user.id),
  ]);
  return (
    <>
      <AppBar title="Categories" subtitle="Categories and subcategories used everywhere" />
      <div className="space-y-6 p-4 pb-24 md:p-8 md:pb-8">
        <CategoriesClient initialTree={tree} initialUsage={usage} initialAiOn={aiOn} />
      </div>
    </>
  );
}
