ALTER TABLE `plans` ADD `auto_accept_json` text;--> statement-breakpoint
ALTER TABLE `sessions` ADD `auto_accept` integer DEFAULT false NOT NULL;