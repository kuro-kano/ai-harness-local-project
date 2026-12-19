CREATE TABLE `harness_calls` (
	`session_id` text NOT NULL,
	`tool_use_id` text NOT NULL,
	`answer_json` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	PRIMARY KEY(`session_id`, `tool_use_id`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
