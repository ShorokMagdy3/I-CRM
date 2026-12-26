import type { Role, User } from "../generated/prisma/index.js";

declare global {
  type UserWithRole = User & {
    role: Role;
    headedDepartment?: { id: string } | null;
    ledTeam?: { id: string } | null;
    managedCompany?: { id: string; name?: string; slug?: string } | null;
    company?: { id: string; name: string; slug: string } | null;
    department?: { id: string; name: string } | null;
    team?: { id: string; name: string } | null;
  };

  namespace Express {
    interface Request {
      user?: UserWithRole;
    }
  }
}

export {};


