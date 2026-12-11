ALTER TABLE `tasks` ADD `planner_finished_at` integer;--> statement-breakpoint
-- A draft that ended with a plan ended when its plan was stored. When a stopped or failed draft ended was not recorded: it stays null.
UPDATE `tasks` SET `planner_finished_at` = (SELECT max(`created_at`) FROM `planner_turns` WHERE `planner_turns`.`task_id` = `tasks`.`id` AND `planner_turns`.`plan_id` IS NOT NULL) WHERE `planner_status` = 'ready';
