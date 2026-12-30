CREATE TABLE "relay_sealed_push_addresses" (
	"address_hash" varchar(64) PRIMARY KEY,
	"platform" varchar(16) NOT NULL,
	"bundle_id" varchar(255),
	"aps_environment" varchar(16),
	"push_token" text NOT NULL,
	"expires_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_relay_sealed_push_addresses_token" ON "relay_sealed_push_addresses" ("push_token","expires_at");--> statement-breakpoint
CREATE INDEX "idx_relay_sealed_push_addresses_expires" ON "relay_sealed_push_addresses" ("expires_at");