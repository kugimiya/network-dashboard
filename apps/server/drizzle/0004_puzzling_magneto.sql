ALTER TABLE `services` ADD `healthcheck_intranet_url` text;--> statement-breakpoint
ALTER TABLE `services` ADD `healthcheck_internet_url` text;--> statement-breakpoint
-- Existing single-URL services become intranet probes.
UPDATE `services` SET `healthcheck_intranet_url` = `healthcheck_url` WHERE `healthcheck_url` IS NOT NULL;
