PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_project_write_claims` (
	`project_id` text NOT NULL,
	`job_id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `queue_jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_project_write_claims`("project_id", "job_id", "run_id") SELECT "project_id", "job_id", "run_id" FROM `project_write_claims`;--> statement-breakpoint
DROP TABLE `project_write_claims`;--> statement-breakpoint
ALTER TABLE `__new_project_write_claims` RENAME TO `project_write_claims`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
ALTER TABLE `projects` ADD `developer_mode` text DEFAULT 'NATIVE' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `developer_image` text DEFAULT 'dev-workbench/developer:1' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `parallel_tickets` integer DEFAULT 3 NOT NULL;