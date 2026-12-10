ALTER TABLE `usage` ADD `kind` text DEFAULT 'session' NOT NULL;--> statement-breakpoint
-- Rows from before the column: without a session, a task's row is its Planner's (P2) and a row of no task is the plan-limit check (P1). Local jobs come in P4.
UPDATE `usage` SET `kind` = 'planner' WHERE `session_id` IS NULL AND `task_id` IS NOT NULL;--> statement-breakpoint
UPDATE `usage` SET `kind` = 'limits_check' WHERE `session_id` IS NULL AND `task_id` IS NULL;
