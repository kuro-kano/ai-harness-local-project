ALTER TABLE `tasks` ADD `planner_model` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `planner_sdk_session_id` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `planner_token_hash` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `planner_status` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `planner_error_json` text;--> statement-breakpoint
CREATE UNIQUE INDEX `tasks_planner_token_hash_unique` ON `tasks` (`planner_token_hash`);