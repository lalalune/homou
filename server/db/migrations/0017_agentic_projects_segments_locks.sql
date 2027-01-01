CREATE TABLE `api_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`prefix` text NOT NULL,
	`scopes` text DEFAULT '["*"]' NOT NULL,
	`outbound_mode` text DEFAULT 'follow_user' NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_tokens_tokenHash_unique` ON `api_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `api_tokens_user` ON `api_tokens` (`user_id`);--> statement-breakpoint
CREATE TABLE `contact_locks` (
	`target_key` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`fencing_token` integer DEFAULT 1 NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `contact_locks_expires` ON `contact_locks` (`expires_at`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`domain` text,
	`description` text,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_slug_unique` ON `projects` (`slug`);--> statement-breakpoint
CREATE INDEX `projects_status` ON `projects` (`status`);--> statement-breakpoint
CREATE TABLE `segments` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`pipeline_id` text,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`status` text DEFAULT 'testing' NOT NULL,
	`ignored_reason` text,
	`icp_summary` text,
	`disqualifiers` text,
	`demand_score` integer,
	`aeo_score` integer,
	`notes` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`pipeline_id`) REFERENCES `pipelines`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `segments_project` ON `segments` (`project_id`);--> statement-breakpoint
CREATE INDEX `segments_pipeline` ON `segments` (`pipeline_id`);--> statement-breakpoint
CREATE INDEX `segments_status` ON `segments` (`status`);--> statement-breakpoint
ALTER TABLE `blocklist` ADD `digest` text;--> statement-breakpoint
ALTER TABLE `blocklist` ADD `sticky` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `blocklist_digest` ON `blocklist` (`digest`);--> statement-breakpoint
ALTER TABLE `companies` ADD `domain` text;--> statement-breakpoint
ALTER TABLE `companies` ADD `project_id` text REFERENCES projects(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `companies` ADD `segment_id` text REFERENCES segments(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `companies_domain` ON `companies` (`domain`);--> statement-breakpoint
CREATE INDEX `companies_project` ON `companies` (`project_id`);--> statement-breakpoint
CREATE INDEX `companies_segment` ON `companies` (`segment_id`);--> statement-breakpoint
ALTER TABLE `contacts` ADD `project_id` text REFERENCES projects(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `contacts` ADD `segment_id` text REFERENCES segments(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `contacts_project` ON `contacts` (`project_id`);--> statement-breakpoint
CREATE INDEX `contacts_segment` ON `contacts` (`segment_id`);--> statement-breakpoint
ALTER TABLE `messages` ADD `token_id` text;--> statement-breakpoint
ALTER TABLE `opportunities` ADD `project_id` text REFERENCES projects(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `opportunities` ADD `segment_id` text REFERENCES segments(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `opps_project` ON `opportunities` (`project_id`);--> statement-breakpoint
CREATE INDEX `opps_segment` ON `opportunities` (`segment_id`);--> statement-breakpoint
ALTER TABLE `pipelines` ADD `project_id` text REFERENCES projects(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `pipelines_project` ON `pipelines` (`project_id`);