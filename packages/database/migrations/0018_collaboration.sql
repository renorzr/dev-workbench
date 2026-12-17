CREATE TABLE `studio_links` (
	`ticket_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`version` integer NOT NULL,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`asset_id`) REFERENCES `studio_assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ticket_asset` ON `studio_links` (`ticket_id`,`asset_id`);--> statement-breakpoint
CREATE TABLE `studio_versions` (
	`asset_id` text NOT NULL,
	`version` integer NOT NULL,
	`items` text NOT NULL,
	`session_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `studio_assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `asset_version` ON `studio_versions` (`asset_id`,`version`);--> statement-breakpoint
CREATE TABLE `collaborations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`ticket_id` text,
	`job_id` text,
	`run_id` text,
	`title` text NOT NULL,
	`tool` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer NOT NULL,
	`items` text NOT NULL,
	`versions` text NOT NULL,
	`summary` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`ticket_id`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`job_id`) REFERENCES `queue_jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `collab_project` ON `collaborations` (`project_id`,`state`);--> statement-breakpoint
CREATE INDEX `collab_job` ON `collaborations` (`job_id`,`state`);--> statement-breakpoint
CREATE TABLE `studio_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`version` integer NOT NULL,
	`source` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `studio_project` ON `studio_assets` (`project_id`);
--> statement-breakpoint
CREATE TRIGGER close_unfinished_collaborations AFTER UPDATE OF status ON queue_jobs
WHEN NEW.status IN ('CANCELLED','FAILED','COMPLETED') OR (NEW.status='PAUSED' AND COALESCE(NEW.error,'') <> '等待人工协作')
BEGIN
 UPDATE collaborations SET state='CANCELLED',revision=revision+1,updated_at=NEW.updated_at
 WHERE job_id=NEW.id AND state IN ('OPEN','SEALED');
END;
