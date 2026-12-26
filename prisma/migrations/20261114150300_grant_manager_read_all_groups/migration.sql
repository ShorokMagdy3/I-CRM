UPDATE "Role"
SET "permissions" = (
  SELECT array_agg(DISTINCT permission)
  FROM unnest(
    "Role"."permissions" || ARRAY['READ_ALL_GROUPS'::"Permissions"]
  ) AS permission
)
WHERE "name" = 'MANAGER';
