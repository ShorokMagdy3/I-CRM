-- 20261124120000_add_whatsapp_templates granted MANAGE_TEMPLATES to every role that can write
-- WhatsApp messages. Sending now only needs READ_WRITE_WHATSAPP, so creating, syncing and
-- deleting templates goes back to ADMIN and MANAGER. Custom roles can be granted it again.
UPDATE "Role"
SET "permissions" = array_remove("permissions", 'MANAGE_TEMPLATES'::"Permissions")
WHERE "name" NOT IN ('ADMIN', 'MANAGER')
  AND 'MANAGE_TEMPLATES'::"Permissions" = ANY("permissions");
