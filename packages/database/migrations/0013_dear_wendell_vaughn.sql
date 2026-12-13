ALTER TABLE `actions` ADD `test_scope` text;--> statement-breakpoint
ALTER TABLE `actions` ADD `validation_only` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `actions` ADD `validation_source_action_id` text;--> statement-breakpoint
ALTER TABLE `actions` ADD `validation_snapshot` text;