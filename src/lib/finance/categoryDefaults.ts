/**
 * The default two-level category list and how each category counts, with no
 * database access, so browser code can use it too. The household's editable
 * list lives in the `categories` table (see taxonomy.ts) and starts from this.
 */
export const CATEGORY_KINDS = ["spending", "saving", "income", "transfer"] as const;
export type CategoryKind = (typeof CATEGORY_KINDS)[number];

export const KIND_LABELS: Record<CategoryKind, string> = {
  spending: "Spending",
  saving: "Saving & investing",
  income: "Income",
  transfer: "Not counted",
};

export type DefaultCategory = { name: string; kind: CategoryKind; subcategories: string[] };

export const DEFAULT_TAXONOMY: DefaultCategory[] = [
  { name: "Taxes", kind: "spending", subcategories: ["Federal income tax", "Social Security & Medicare", "Illinois income tax", "Tax payments & prep"] },
  { name: "Housing", kind: "spending", subcategories: ["Mortgage", "Repairs & maintenance", "Renovation projects", "Furniture & appliances", "Household services", "Home security"] },
  { name: "Utilities", kind: "spending", subcategories: ["Electric", "Gas", "Water", "Internet & TV", "Mobile phone"] },
  { name: "Kids", kind: "spending", subcategories: ["Childcare", "School tuition", "Activities & camps", "Clothes, toys & gear"] },
  { name: "Food", kind: "spending", subcategories: ["Groceries", "Restaurants & takeout", "Coffee & snacks"] },
  { name: "Transportation", kind: "spending", subcategories: ["Car payment", "Fuel & charging", "Parking & tolls", "Rideshare & transit", "Car maintenance & registration"] },
  { name: "Health", kind: "spending", subcategories: ["Health insurance premiums", "Medical & dental care", "Therapy", "Vision", "Prescriptions", "Healthcare FSA"] },
  { name: "Insurance", kind: "spending", subcategories: ["Home & auto", "Life", "Disability", "Umbrella & other"] },
  { name: "Shopping", kind: "spending", subcategories: ["Household supplies", "Clothing", "Electronics & tech", "Personal care"] },
  { name: "Travel", kind: "spending", subcategories: ["Flights", "Lodging", "Other travel"] },
  { name: "Fun & subscriptions", kind: "spending", subcategories: ["Streaming & media", "Software & cloud", "Outings & entertainment", "Hobbies", "Memberships"] },
  { name: "Giving", kind: "spending", subcategories: ["Charity", "Gifts"] },
  { name: "Work & professional", kind: "spending", subcategories: ["Licensing & board fees", "Work expenses"] },
  { name: "Fees", kind: "spending", subcategories: ["Bank & card fees", "Interest"] },
  { name: "Other", kind: "spending", subcategories: ["Cash & ATM", "Checks", "Miscellaneous"] },
  { name: "Saving & investing", kind: "saving", subcategories: ["401(k)", "457(b)", "After-tax 401(k)", "HSA", "Brokerage", "Kids' 529s", "Trump accounts", "Private investments", "Crypto", "Moved to untracked accounts"] },
  { name: "Income", kind: "income", subcategories: ["Paycheck", "Other pay", "Consulting & side income", "Investment distributions", "Interest & dividends", "Real estate", "Refunds & reimbursements", "Gifts received", "Other income"] },
  { name: "Not counted", kind: "transfer", subcategories: ["Card payment", "Transfer between accounts"] },
];

/** The older flat list, mapped onto the default two-level list. */
export const LEGACY_CATEGORY_MAP: Record<string, { category: string; subcategory: string | null }> = {
  "Food & Dining": { category: "Food", subcategory: "Restaurants & takeout" },
  Groceries: { category: "Food", subcategory: "Groceries" },
  "Coffee & Cafes": { category: "Food", subcategory: "Coffee & snacks" },
  Transportation: { category: "Transportation", subcategory: null },
  Gas: { category: "Transportation", subcategory: "Fuel & charging" },
  Travel: { category: "Travel", subcategory: null },
  Shopping: { category: "Shopping", subcategory: null },
  Entertainment: { category: "Fun & subscriptions", subcategory: "Outings & entertainment" },
  Subscriptions: { category: "Fun & subscriptions", subcategory: null },
  "Bills & Utilities": { category: "Utilities", subcategory: null },
  "Phone & Internet": { category: "Utilities", subcategory: null },
  Healthcare: { category: "Health", subcategory: "Medical & dental care" },
  Insurance: { category: "Insurance", subcategory: null },
  Education: { category: "Kids", subcategory: null },
  "Personal Care": { category: "Shopping", subcategory: "Personal care" },
  "Home & Maintenance": { category: "Housing", subcategory: "Repairs & maintenance" },
  "Rent & Mortgage": { category: "Housing", subcategory: "Mortgage" },
  Taxes: { category: "Taxes", subcategory: "Tax payments & prep" },
  "Charity & Gifts": { category: "Giving", subcategory: null },
  "Cash & ATM": { category: "Other", subcategory: "Cash & ATM" },
  Fees: { category: "Fees", subcategory: "Bank & card fees" },
  Investments: { category: "Saving & investing", subcategory: null },
  "Retirement Contributions": { category: "Saving & investing", subcategory: null },
  "Income — Salary": { category: "Income", subcategory: "Paycheck" },
  "Income — Dividend": { category: "Income", subcategory: "Interest & dividends" },
  "Income — Refund": { category: "Income", subcategory: "Refunds & reimbursements" },
  "Income — Other": { category: "Income", subcategory: "Other income" },
  Transfer: { category: "Not counted", subcategory: "Transfer between accounts" },
  Other: { category: "Other", subcategory: "Miscellaneous" },
};

/**
 * How a category name counts when the household's list doesn't have it:
 * default names first, then the older flat names. Unknown names are spending.
 */
export function fallbackKind(name: string | null | undefined): CategoryKind {
  const n = (name ?? "").trim().replace(" - ", " — ");
  const d = DEFAULT_TAXONOMY.find((c) => c.name === n);
  if (d) return d.kind;
  const legacy = LEGACY_CATEGORY_MAP[n];
  if (legacy) return DEFAULT_TAXONOMY.find((c) => c.name === legacy.category)?.kind ?? "spending";
  return "spending";
}

/** (name, kind) pairs that fallbackKind knows about, for building SQL. */
export function fallbackKindPairs(): Array<[string, CategoryKind]> {
  const pairs = new Map<string, CategoryKind>();
  for (const c of DEFAULT_TAXONOMY) pairs.set(c.name, c.kind);
  for (const name of Object.keys(LEGACY_CATEGORY_MAP)) pairs.set(name, fallbackKind(name));
  pairs.set("Income - Salary", "income");
  pairs.set("Income - Dividend", "income");
  pairs.set("Income - Refund", "income");
  pairs.set("Income - Other", "income");
  return [...pairs.entries()];
}
