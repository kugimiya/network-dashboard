CREATE TABLE `compose_stacks` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`workdir` text NOT NULL,
	`compose_file` text NOT NULL,
	`project_name` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `compose_stacks_slug_unique` ON `compose_stacks` (`slug`);--> statement-breakpoint
ALTER TABLE `services` ADD `compose_stack_id` text REFERENCES compose_stacks(id);--> statement-breakpoint
-- Backfill one compose stack per distinct compose file/workdir, then link old services.
INSERT INTO `compose_stacks` (
	`id`, `slug`, `name`, `description`, `workdir`, `compose_file`, `project_name`, `created_at`, `updated_at`
)
SELECT
	lower(hex(randomblob(16))),
	'imported-' || lower(hex(randomblob(8))),
	'Imported compose stack',
	'',
	`workdir`,
	`compose_file`,
	NULL,
	CAST(strftime('%s', 'now') AS INTEGER) * 1000,
	CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM (
	SELECT DISTINCT `compose_file`, `workdir`
	FROM `services`
	WHERE `kind` = 'docker_compose' AND `compose_file` IS NOT NULL
);--> statement-breakpoint
UPDATE `services`
SET `compose_stack_id` = (
	SELECT `id` FROM `compose_stacks`
	WHERE `compose_stacks`.`compose_file` = `services`.`compose_file`
	  AND `compose_stacks`.`workdir` = `services`.`workdir`
	LIMIT 1
)
WHERE `kind` = 'docker_compose' AND `compose_file` IS NOT NULL;
