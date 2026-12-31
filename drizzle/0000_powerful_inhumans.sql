CREATE TABLE `conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`customer_phone` text NOT NULL,
	`customer_name` text,
	`mode` text DEFAULT 'ai' NOT NULL,
	`handoff_reason` text,
	`last_message_preview` text,
	`last_message_at` text NOT NULL,
	`unread_count` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversations_tenant_phone_idx` ON `conversations` (`tenant_id`,`customer_phone`);--> statement-breakpoint
CREATE TABLE `knowledge_docs` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`category` text DEFAULT 'general' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`tenant_id` text NOT NULL,
	`customer_phone` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`message_type` text DEFAULT 'text' NOT NULL,
	`external_message_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_tenant_external_id_idx` ON `messages` (`tenant_id`,`external_message_id`);--> statement-breakpoint
CREATE TABLE `tenants` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`business_description` text,
	`system_prompt` text,
	`ai_provider` text DEFAULT 'deepseek' NOT NULL,
	`ai_model` text DEFAULT 'deepseek-chat' NOT NULL,
	`debounce_ms` integer DEFAULT 4000 NOT NULL,
	`handoff_keywords` text DEFAULT '[]' NOT NULL,
	`non_text_fallback_message` text DEFAULT 'Sorry, I can only read text messages right now. Please type your message.' NOT NULL,
	`whatsapp_phone_number_id` text,
	`whatsapp_access_token_enc` text,
	`whatsapp_verify_token` text NOT NULL,
	`whatsapp_app_secret_enc` text,
	`is_active` integer DEFAULT true NOT NULL,
	`monthly_message_limit` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `usage_monthly` (
	`tenant_id` text NOT NULL,
	`month` text NOT NULL,
	`inbound_messages` integer DEFAULT 0 NOT NULL,
	`outbound_ai_messages` integer DEFAULT 0 NOT NULL,
	`outbound_human_messages` integer DEFAULT 0 NOT NULL,
	`handoffs` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`estimated_cost_usd` real DEFAULT 0 NOT NULL,
	PRIMARY KEY(`tenant_id`, `month`),
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE cascade
);
