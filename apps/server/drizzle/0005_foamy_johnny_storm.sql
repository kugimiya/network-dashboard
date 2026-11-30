ALTER TABLE `machines` ADD `show_on_dashboard` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `machines` ADD `metrics` text DEFAULT '["cpu","memory","load","storage","temperature","uptime"]' NOT NULL;--> statement-breakpoint
ALTER TABLE `services` ADD `show_on_dashboard` integer DEFAULT true NOT NULL;