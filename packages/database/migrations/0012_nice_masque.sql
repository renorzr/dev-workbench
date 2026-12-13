ALTER TABLE `deployments` ADD `execution_contract` text;--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `artifact_retention_days`;
--> statement-breakpoint
UPDATE `projects` SET `auto_cleanup_enabled` = 1;
