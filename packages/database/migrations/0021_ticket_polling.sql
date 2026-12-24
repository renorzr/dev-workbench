CREATE INDEX `events_project_recent` ON `events` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `events_type_project` ON `events` (`type`,`project_id`);--> statement-breakpoint
CREATE INDEX `events_project_timeline` ON `events` (`project_id`,`created_at`) WHERE NOT ("events"."type" = 'run.updated' AND json_type("events"."payload", '$.method') IS NOT NULL);--> statement-breakpoint
CREATE INDEX `outbox_pending` ON `outbox_events` (`delivered_at`) WHERE "outbox_events"."delivered_at" IS NULL;