CREATE TABLE `sso_flow` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_id` text NOT NULL,
	`issuer` text NOT NULL,
	`purpose` text NOT NULL,
	`client` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`state_hash` text NOT NULL,
	`nonce` text NOT NULL,
	`code_verifier` text,
	`tab_binding` text NOT NULL,
	`node_id` text,
	`node_public_key` text,
	`node_kind` text,
	`node_label` text,
	`person_id` text,
	`status` text NOT NULL,
	`error` text,
	`linked_by` text,
	`ticket_hash` text,
	`ticket_expires_at` integer,
	`ip` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`provider_id`) REFERENCES `sso_provider`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_flow_state_uq` ON `sso_flow` (`state_hash`);--> statement-breakpoint
CREATE INDEX `sso_flow_created_idx` ON `sso_flow` (`created_at`);--> statement-breakpoint
CREATE TABLE `sso_identity` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_id` text NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`person_id` text NOT NULL,
	`email` text,
	`name` text,
	`linked_by` text NOT NULL,
	`linked_at` integer NOT NULL,
	`last_sign_in_at` integer,
	FOREIGN KEY (`provider_id`) REFERENCES `sso_provider`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_identity_sub_uq` ON `sso_identity` (`issuer`,`subject`);--> statement-breakpoint
CREATE UNIQUE INDEX `sso_identity_person_uq` ON `sso_identity` (`provider_id`,`person_id`);--> statement-breakpoint
CREATE TABLE `sso_provider` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`issuer` text NOT NULL,
	`client_id` text NOT NULL,
	`client_secret` text NOT NULL,
	`ca_pem` text,
	`redirect_base` text NOT NULL,
	`prompt` text,
	`allowed_domains` text DEFAULT '[]' NOT NULL,
	`link_by_email` integer DEFAULT true NOT NULL,
	`auto_create` integer DEFAULT false NOT NULL,
	`auto_create_site_id` text,
	`session_days` integer,
	`app_enabled` integer DEFAULT false NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`required` integer DEFAULT false NOT NULL,
	`discovery` text,
	`discovered_at` integer,
	`jwks` text,
	`jwks_fetched_at` integer,
	`last_test_at` integer,
	`last_test_error` text,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`auto_create_site_id`) REFERENCES `site`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `session` ADD `hard_expires_at` integer;