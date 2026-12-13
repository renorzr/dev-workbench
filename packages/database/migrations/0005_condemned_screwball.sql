CREATE TABLE `ticket_dependencies` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`ticket_id` text NOT NULL,
	`depends_on_id` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`depends_on_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_dependency_edge` ON `ticket_dependencies` (`ticket_id`,`depends_on_id`);--> statement-breakpoint
CREATE INDEX `ticket_dependency_reverse` ON `ticket_dependencies` (`depends_on_id`);--> statement-breakpoint
CREATE TABLE `ticket_results` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ticket_id` text NOT NULL,
	`run_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`commit_sha` text NOT NULL,
	`snapshot` text NOT NULL,
	`inputs` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_result_run` ON `ticket_results` (`run_id`);--> statement-breakpoint
ALTER TABLE `deployments` ADD `result_id` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `ticket_draft_batch` text;--> statement-breakpoint
ALTER TABLE `plans` ADD `dependency_inputs` text;--> statement-breakpoint
ALTER TABLE `tickets` ADD `current_result_id` text;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `dependency_inputs` text;