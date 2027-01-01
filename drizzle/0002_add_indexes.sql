CREATE INDEX IF NOT EXISTS `knowledge_docs_tenant_id_idx` ON `knowledge_docs` (`tenant_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `messages_tenant_phone_created_idx` ON `messages` (`tenant_id`, `customer_phone`, `created_at`);
