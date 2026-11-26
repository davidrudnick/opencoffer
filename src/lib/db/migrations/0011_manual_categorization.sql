CREATE TABLE "payee_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope_id" text NOT NULL,
	"payee_key" text NOT NULL,
	"always_review" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "auto_category_source" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ai_categorization" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "payee_settings_scope_key_idx" ON "payee_settings" USING btree ("scope_id","payee_key");--> statement-breakpoint
-- Existing automatic categories all came from the AI (or copies of AI picks).
UPDATE "transactions" SET "auto_category_source" = 'ai' WHERE "ai_category" IS NOT NULL;
