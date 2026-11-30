CREATE TABLE `services` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`kind` text NOT NULL,
	`workdir` text NOT NULL,
	`start_command` text,
	`stop_command` text,
	`compose_file` text,
	`compose_service` text,
	`target_url` text,
	`healthcheck_url` text,
	`healthcheck_interval_ms` integer DEFAULT 15000 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `services_slug_unique` ON `services` (`slug`);