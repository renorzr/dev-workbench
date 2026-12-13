CREATE TABLE `resource_cleanup_claims` (
	`project_id` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `deployments` ADD `artifact_status` text DEFAULT 'ACTIVE' NOT NULL;--> statement-breakpoint
ALTER TABLE `deployments` ADD `artifact_cleanup_reason` text;--> statement-breakpoint
ALTER TABLE `deployments` ADD `artifact_cleanup_checked_at` integer;--> statement-breakpoint
ALTER TABLE `deployments` ADD `artifact_cleaned_at` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `auto_cleanup_enabled` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `artifact_retention_days` integer DEFAULT 7 NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `resource_status` text DEFAULT 'ACTIVE' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `cleanup_reason` text;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `cleanup_checked_at` integer;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `cleaned_at` integer;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `cleanup_result_id` text;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `cleanup_evidence` text;