CREATE TABLE `deployments` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ticket_id` text NOT NULL,
	`job_id` text NOT NULL,
	`run_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`status` text NOT NULL,
	`phase` text NOT NULL,
	`url` text,
	`config` text,
	`config_hash` text,
	`source_hash` text,
	`snapshot` text,
	`artifact_path` text NOT NULL,
	`previous_deployment_id` text,
	`pid` integer,
	`process_start` text,
	`stop_confirmed` integer DEFAULT false NOT NULL,
	`error` text,
	`recovery_attempts` integer DEFAULT 0 NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `queue_jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
ALTER TABLE `actions` ADD `deployment_ticket_id` text REFERENCES tickets(id);--> statement-breakpoint
ALTER TABLE `projects` ADD `deployment_mode` text DEFAULT 'AUTO' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `deployment_config_path` text DEFAULT '.workbench/deploy.json' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `current_deployment_id` text;