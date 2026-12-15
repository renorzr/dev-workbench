ALTER TABLE `actions` ADD `review_batch` text;--> statement-breakpoint
ALTER TABLE `deployments` ADD `batch_action_id` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `review_batch_size` integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `review_lock_id` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `accepting_batch_id` text;--> statement-breakpoint
ALTER TABLE `tickets` ADD `needs_batch` integer DEFAULT false NOT NULL;