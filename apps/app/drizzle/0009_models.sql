CREATE TABLE `models` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`model` text NOT NULL,
	`efforts_json` text,
	`auto_mode` integer,
	`state` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`checked_at` integer
);
