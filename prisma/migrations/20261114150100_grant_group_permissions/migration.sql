UPDATE "Role"
SET "permissions" = (
  SELECT array_agg(DISTINCT permission)
  FROM unnest(
    "Role"."permissions" || ARRAY[
      'READ_GROUPS'::"Permissions",
      'READ_ALL_GROUPS'::"Permissions",
      'CREATE_GROUP'::"Permissions",
      'UPDATE_GROUP'::"Permissions",
      'DELETE_GROUP'::"Permissions"
    ]
  ) AS permission
)
WHERE "name" = 'ADMIN';

UPDATE "Role"
SET "permissions" = (
  SELECT array_agg(DISTINCT permission)
  FROM unnest(
    "Role"."permissions" || ARRAY[
      'READ_GROUPS'::"Permissions",
      'CREATE_GROUP'::"Permissions"
    ]
  ) AS permission
)
WHERE "name" = 'MANAGER';

UPDATE "Role"
SET "permissions" = (
  SELECT array_agg(DISTINCT permission)
  FROM unnest(
    "Role"."permissions" || ARRAY['READ_GROUPS'::"Permissions"]
  ) AS permission
)
WHERE "name" IN ('TEAM_LEADER', 'USER', 'HEAD_OF_DEPARTMENT');
