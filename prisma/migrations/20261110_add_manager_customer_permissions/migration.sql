UPDATE "Role"
SET "permissions" = array_append("permissions", 'READ_CUSTOMERS'::"Permissions")
WHERE "name" = 'MANAGER'
  AND NOT ('READ_CUSTOMERS'::"Permissions" = ANY("permissions"));

UPDATE "Role"
SET "permissions" = array_append("permissions", 'CREATE_CUSTOMER'::"Permissions")
WHERE "name" = 'MANAGER'
  AND NOT ('CREATE_CUSTOMER'::"Permissions" = ANY("permissions"));

UPDATE "Role"
SET "permissions" = array_append("permissions", 'BROADCAST_CUSTOMERS'::"Permissions")
WHERE "name" = 'MANAGER'
  AND NOT ('BROADCAST_CUSTOMERS'::"Permissions" = ANY("permissions"));

UPDATE "Role"
SET "permissions" = array_append("permissions", 'UPDATE_CUSTOMER_STATUS'::"Permissions")
WHERE "name" = 'MANAGER'
  AND NOT ('UPDATE_CUSTOMER_STATUS'::"Permissions" = ANY("permissions"));
