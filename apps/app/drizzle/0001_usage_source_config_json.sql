ALTER TABLE `sessions` ADD `config_json` text;--> statement-breakpoint
ALTER TABLE `usage` ADD `source` text DEFAULT 'gateway' NOT NULL;