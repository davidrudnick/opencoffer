ALTER TABLE "financial_accounts" DROP CONSTRAINT "financial_accounts_connection_id_connections_id_fk";
--> statement-breakpoint
ALTER TABLE "securities" DROP CONSTRAINT "securities_connection_id_connections_id_fk";
--> statement-breakpoint
ALTER TABLE "securities" ALTER COLUMN "connection_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "financial_accounts" ADD COLUMN "archived_at" timestamp;--> statement-breakpoint
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "securities" ADD CONSTRAINT "securities_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "financial_accounts_adopt_idx" ON "financial_accounts" USING btree ("user_id","external_account_id");