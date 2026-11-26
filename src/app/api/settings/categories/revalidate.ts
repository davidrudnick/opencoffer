import { revalidatePath } from "next/cache";

/** Pages that show categories or totals that depend on them. */
export function revalidateCategoryPaths() {
  for (const p of ["/settings/categories", "/settings/budgets", "/dashboard", "/dashboard/charts", "/dashboard/transactions"]) {
    revalidatePath(p);
  }
}
