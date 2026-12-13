CREATE TABLE `ticket_acceptances` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ticket_id` text NOT NULL,
	`result_id` text NOT NULL,
	`deployment_id` text,
	`commit_sha` text NOT NULL,
	`git_ref` text NOT NULL,
	`inputs` text NOT NULL,
	`unaccepted_inputs` text NOT NULL,
	`accepted_by` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`finished_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`result_id`) REFERENCES `ticket_results`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`deployment_id`) REFERENCES `deployments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_acceptance_result` ON `ticket_acceptances` (`ticket_id`,`result_id`);--> statement-breakpoint
CREATE INDEX `ticket_acceptance_queue` ON `ticket_acceptances` (`project_id`,`status`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_acceptance_writer` ON `ticket_acceptances` (`project_id`) WHERE "ticket_acceptances"."status" = 'REGISTERING';