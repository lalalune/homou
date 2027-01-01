ALTER TABLE `mailboxes` ADD `provider` text DEFAULT 'google' NOT NULL;--> statement-breakpoint
ALTER TABLE `mailboxes` ADD `config` text;