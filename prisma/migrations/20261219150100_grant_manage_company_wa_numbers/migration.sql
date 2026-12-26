-- Separate migration: a new enum value cannot be used in the transaction that adds it.
UPDATE "Role"
SET "permissions" = array_append("permissions", 'MANAGE_COMPANY_WA_NUMBERS'::"Permissions")
WHERE "name" IN ('ADMIN', 'MANAGER')
  AND NOT ('MANAGE_COMPANY_WA_NUMBERS'::"Permissions" = ANY("permissions"));
