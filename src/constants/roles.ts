export const Roles = {
    MANAGER: "MANAGER",
    ADMIN: "ADMIN",
    HEAD_OF_DEPARTMENT: "HEAD_OF_DEPARTMENT",
    TEAM_LEADER: "TEAM_LEADER",
    USER: "USER",
} as const;




export type Roles = keyof typeof Roles;
