CREATE TABLE `ticket_integrations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ticket_id` text NOT NULL,
	`result_id` text NOT NULL,
	`purpose` text NOT NULL,
	`branch` text NOT NULL,
	`result_commit` text NOT NULL,
	`before_commit` text,
	`merged_commit` text,
	`status` text NOT NULL,
	`error` text,
	`finished_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`result_id`) REFERENCES `ticket_results`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `integration_queue` ON `ticket_integrations` (`project_id`,`status`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `integration_result` ON `ticket_integrations` (`ticket_id`,`result_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `integration_writer` ON `ticket_integrations` (`project_id`) WHERE "ticket_integrations"."status" = 'RUNNING';--> statement-breakpoint
ALTER TABLE `actions` ADD `integration_context` text;