ALTER TABLE `agent_threads` ADD `conversation_id` text REFERENCES conversations(id);--> statement-breakpoint
CREATE INDEX `messages_history` ON `messages` (`conversation_id`,`created_at`);