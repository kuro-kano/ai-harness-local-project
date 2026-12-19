CREATE TABLE `restores` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text,
	`turn` integer,
	`files_json` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `restores_workspace_idx` ON `restores` (`workspace_id`,`id`);--> statement-breakpoint
ALTER TABLE `sessions` ADD `restores_seen` integer DEFAULT 0 NOT NULL;