ALTER TABLE "financial_accounts" ADD COLUMN "institution_name" text;--> statement-breakpoint
ALTER TABLE "financial_accounts" ADD COLUMN "institution_domain" text;--> statement-breakpoint
ALTER TABLE "financial_accounts" ADD COLUMN "balance_date" timestamp;