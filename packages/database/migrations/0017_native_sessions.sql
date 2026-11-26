CREATE TABLE `conversation_native_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`generation` integer NOT NULL,
	`agent_runtime` text NOT NULL,
	`provider_session_id` text NOT NULL,
	`session_directory` text NOT NULL,
	`requested_model_id` text,
	`pinned_model_id` text,
	`language_mode` text NOT NULL,
	`context_mode` text NOT NULL,
	`cli_version` text NOT NULL,
	`launch_profile_id` text NOT NULL,
	`policy_version` integer NOT NULL,
	`disclosure_version` text NOT NULL,
	`source_binding` text,
	`repository_binding` text,
	`status` text NOT NULL,
	`inflight_turn_id` text,
	`launched_at` integer,
	`confirmed_turns` integer DEFAULT 0 NOT NULL,
	`checkpoint_sequence` integer DEFAULT 0 NOT NULL,
	`last_confirmed_turn_id` text,
	`last_confirmed_at` integer,
	`sent_reference_ids_json` text DEFAULT '[]' NOT NULL,
	`context_measurement_json` text,
	`invalidation_reason` text,
	`invalidated_at` integer,
	`cleanup_status` text,
	`cleanup_error` text,
	`cleaned_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "conversation_native_sessions_runtime_check" CHECK("conversation_native_sessions"."agent_runtime" IN ('claude')),
	CONSTRAINT "conversation_native_sessions_status_check" CHECK("conversation_native_sessions"."status" IN ('active', 'invalidated')),
	CONSTRAINT "conversation_native_sessions_generation_check" CHECK("conversation_native_sessions"."generation" >= 1),
	CONSTRAINT "conversation_native_sessions_invalidated_check" CHECK(("conversation_native_sessions"."status" = 'invalidated') = ("conversation_native_sessions"."invalidation_reason" IS NOT NULL) AND ("conversation_native_sessions"."status" = 'invalidated') = ("conversation_native_sessions"."cleanup_status" IS NOT NULL)),
	CONSTRAINT "conversation_native_sessions_launched_check" CHECK("conversation_native_sessions"."launched_at" IS NULL OR "conversation_native_sessions"."inflight_turn_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_native_sessions_provider_session_id_unique` ON `conversation_native_sessions` (`provider_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_native_sessions_one_active_idx` ON `conversation_native_sessions` (`conversation_id`) WHERE status = 'active';--> statement-breakpoint
CREATE INDEX `conversation_native_sessions_cleanup_idx` ON `conversation_native_sessions` (`cleanup_status`);--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_native_sessions_generation_unique` ON `conversation_native_sessions` (`conversation_id`,`generation`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `native_session_accepted_at` integer;--> statement-breakpoint
ALTER TABLE `conversations` ADD `native_session_disclosure_version` text;