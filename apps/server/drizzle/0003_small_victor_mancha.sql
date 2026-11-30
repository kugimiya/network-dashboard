CREATE TABLE `machines` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`local_ip` text NOT NULL,
	`username` text NOT NULL,
	`ssh_port` integer DEFAULT 22 NOT NULL,
	`auth_type` text NOT NULL,
	`password` text,
	`private_key` text,
	`labels` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machines_name_unique` ON `machines` (`name`);--> statement-breakpoint
ALTER TABLE `compose_stacks` ADD `machine_id` text REFERENCES machines(id);--> statement-breakpoint
ALTER TABLE `services` ADD `machine_id` text REFERENCES machines(id);