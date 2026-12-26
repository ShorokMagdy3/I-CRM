import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const user = {
  id: "agent-1",
  name: "Agent",
  companyId: "company-1",
  role: { id: "role-1", name: "USER", permissions: ["CREATE_REQUEST"] },
};

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = user;
    next();
  },
  authorize: (...permissions: string[]) => (req: any, res: any, next: any) => {
    if (permissions.every((permission) => req.user.role.permissions.includes(permission))) {
      return next();
    }
    return res.status(403).json({ success: false, message: "ممنوع: صلاحيات غير كافية" });
  },
}));

vi.mock("../../customers/customers.routes.js", () => ({
  getUserCompanyId: vi.fn(async (currentUser: typeof user) => currentUser.companyId ?? null),
}));

vi.mock("../request.services.js", () => ({
  assignRequestManually: vi.fn().mockResolvedValue({ id: "request-1" }),
  autoDistributeRequests: vi.fn().mockResolvedValue({ assignedCount: 2, assignments: [] }),
  createManualRequest: vi.fn().mockResolvedValue({ id: "request-1" }),
  createPullRequest: vi.fn().mockResolvedValue({ id: "pull-1", requestId: null }),
  getDistributionSettings: vi.fn().mockResolvedValue({ reopenAfterDays: 30, maxOpenPerAgent: 10 }),
  getScopedRequestUserIds: vi.fn().mockResolvedValue(null),
  listRequests: vi.fn().mockResolvedValue({ requests: [], total: 0, page: 1, limit: 20, totalPages: 0 }),
  resolvePullRequest: vi.fn().mockResolvedValue({ id: "pull-1", status: "APPROVED" }),
  unassignRequest: vi.fn().mockResolvedValue({ id: "request-1", status: "NEW", assignedToId: null }),
  updateAgentRequestLimit: vi.fn().mockResolvedValue({ id: "agent-2", maxOpenRequests: 15 }),
}));

import requestRoutes from "../request.routes.js";
import {
  assignRequestManually,
  autoDistributeRequests,
  createManualRequest,
  createPullRequest,
  getDistributionSettings,
  listRequests,
  resolvePullRequest,
  unassignRequest,
  updateAgentRequestLimit,
} from "../request.services.js";
import errorHandler from "../../../middlewares/errorHandler.js";

const app = express();
app.use(express.json());
app.use("/api/requests", requestRoutes);
app.use(errorHandler);

beforeEach(() => {
  vi.clearAllMocks();
  user.companyId = "company-1";
  user.role.name = "USER";
  user.role.permissions = ["CREATE_REQUEST"];
});

describe("Requests API access", () => {
  it("requires CREATE_REQUEST for manual creation", async () => {
    user.role.permissions = [];

    const response = await request(app)
      .post("/api/requests")
      .send({ phone: "+201012345678" });

    expect(response.status).toBe(403);
    expect(createManualRequest).not.toHaveBeenCalled();
  });

  it("rejects manual creation for a different company", async () => {
    const response = await request(app)
      .post("/api/requests")
      .send({ companyId: "company-2", phone: "+201012345678" });

    expect(response.status).toBe(403);
    expect(createManualRequest).not.toHaveBeenCalled();
  });

  it("creates within the authenticated user's company", async () => {
    const response = await request(app)
      .post("/api/requests")
      .send({ phone: "+201012345678", name: "عميل" });

    expect(response.status).toBe(201);
    expect(createManualRequest).toHaveBeenCalledWith(
      { companyId: "company-1", phone: "201012345678", name: "عميل" },
      user,
    );
  });

  it("uses the manager's company for settings even with READ_ALL_REQUESTS", async () => {
    user.role.name = "MANAGER";
    user.role.permissions = ["READ_ALL_REQUESTS", "MANAGE_DISTRIBUTION_SETTINGS"];

    const response = await request(app).get("/api/requests/settings");

    expect(response.status).toBe(200);
    expect(getDistributionSettings).toHaveBeenCalledWith("company-1");
  });

  it("rejects a MANAGER without a company from listing global requests", async () => {
    user.companyId = null as any;
    user.role.name = "MANAGER";
    user.role.permissions = ["READ_ALL_REQUESTS"];

    const response = await request(app).get("/api/requests");

    expect(response.status).toBe(400);
    expect(listRequests).not.toHaveBeenCalled();
  });

  it("allows ADMIN to list global requests even without a company", async () => {
    user.companyId = null as any;
    user.role.name = "ADMIN";
    user.role.permissions = ["READ_ALL_REQUESTS"];

    const response = await request(app).get("/api/requests");

    expect(response.status).toBe(200);
    expect(listRequests).toHaveBeenCalledWith(null, user, 1, 20, undefined, undefined, undefined);
  });

  it("requires ASSIGN_REQUESTS and passes the company-scoped user assignment", async () => {
    user.role.permissions = ["ASSIGN_REQUESTS"];

    const response = await request(app)
      .post("/api/requests/request-1/assign")
      .send({ userId: "agent-2" });

    expect(response.status).toBe(200);
    expect(assignRequestManually).toHaveBeenCalledWith(
      "request-1",
      "company-1",
      user,
      { userId: "agent-2" },
    );
  });

  it("allows assigning a request to a team via teamId", async () => {
    user.role.name = "MANAGER";
    user.role.permissions = ["ASSIGN_REQUESTS"];

    const response = await request(app)
      .post("/api/requests/request-1/assign")
      .send({ teamId: "team-1" });

    expect(response.status).toBe(200);
    expect(assignRequestManually).toHaveBeenCalledWith(
      "request-1",
      "company-1",
      user,
      { teamId: "team-1" },
    );
  });

  it("unassigns a request via POST /:id/unassign", async () => {
    user.role.permissions = ["ASSIGN_REQUESTS"];

    const response = await request(app)
      .post("/api/requests/request-1/unassign")
      .send({});

    expect(response.status).toBe(200);
    expect(unassignRequest).toHaveBeenCalledWith(
      "request-1",
      "company-1",
      user,
      { clearTeam: undefined },
    );
  });

  it("triggers auto-distribute via POST /auto-distribute", async () => {
    user.role.permissions = ["ASSIGN_REQUESTS"];

    const response = await request(app).post("/api/requests/auto-distribute");

    expect(response.status).toBe(200);
    expect(autoDistributeRequests).toHaveBeenCalledWith("company-1", user);
  });

  it("updates per-agent request limit via PATCH /agents/:userId/limit", async () => {
    user.role.permissions = ["MANAGE_DISTRIBUTION_SETTINGS"];

    const response = await request(app)
      .patch("/api/requests/agents/agent-2/limit")
      .send({ maxOpenRequests: 15 });

    expect(response.status).toBe(200);
    expect(updateAgentRequestLimit).toHaveBeenCalledWith("company-1", "agent-2", 15);
  });

  it("no longer exposes manual POST /:id/close endpoint", async () => {
    user.role.permissions = ["ASSIGN_REQUESTS"];

    const response = await request(app).post("/api/requests/request-1/close");

    expect(response.status).toBe(404);
  });

  it("rejects manual assignment without ASSIGN_REQUESTS", async () => {
    const response = await request(app)
      .post("/api/requests/request-1/assign")
      .send({ userId: "agent-2" });

    expect(response.status).toBe(403);
    expect(assignRequestManually).not.toHaveBeenCalled();
  });

  it("requests a new request without requiring a requestId", async () => {
    user.role.permissions = ["RECEIVE_REQUESTS"];

    const response = await request(app)
      .post("/api/requests/pull")
      .send({});

    expect(response.status).toBe(201);
    expect(createPullRequest).toHaveBeenCalledWith(
      "company-1",
      user,
      undefined,
    );
  });

  it("passes the optional pull limit override to the resolver", async () => {
    user.role.permissions = ["ASSIGN_REQUESTS"];

    const response = await request(app)
      .post("/api/requests/pull/pull-1/approve")
      .send({ overrideLimit: true });

    expect(response.status).toBe(200);
    expect(resolvePullRequest).toHaveBeenCalledWith(
      "pull-1",
      "company-1",
      user,
      "APPROVED",
      true,
    );
  });

  it("defaults the optional pull approval body to no limit override", async () => {
    user.role.permissions = ["ASSIGN_REQUESTS"];

    const response = await request(app)
      .post("/api/requests/pull/pull-1/approve");

    expect(response.status).toBe(200);
    expect(resolvePullRequest).toHaveBeenCalledWith(
      "pull-1",
      "company-1",
      user,
      "APPROVED",
      false,
    );
  });

  it("filters only unassigned requests via ?unassigned=true", async () => {
    user.role.name = "MANAGER";
    user.role.permissions = ["READ_ALL_REQUESTS"];

    const response = await request(app).get("/api/requests?unassigned=true");

    expect(response.status).toBe(200);
    expect(listRequests).toHaveBeenCalledWith(
      "company-1",
      user,
      1,
      20,
      undefined,
      undefined,
      { assignedToIds: [], unassigned: true },
    );
  });

  it("returns only unassigned requests when ?unassigned=true is passed alongside assignedToId", async () => {
    user.role.name = "MANAGER";
    user.role.permissions = ["READ_ALL_REQUESTS"];

    const response = await request(app).get("/api/requests?unassigned=true&assignedToId=emp-1");

    expect(response.status).toBe(200);
    expect(listRequests).toHaveBeenCalledWith(
      "company-1",
      user,
      1,
      20,
      undefined,
      undefined,
      { assignedToIds: [], unassigned: true },
    );
  });

  it("does not apply unassigned-only filter when ?unassigned=false", async () => {
    user.role.name = "MANAGER";
    user.role.permissions = ["READ_ALL_REQUESTS"];

    const response = await request(app).get("/api/requests?unassigned=false");

    expect(response.status).toBe(200);
    expect(listRequests).toHaveBeenCalledWith(
      "company-1",
      user,
      1,
      20,
      undefined,
      undefined,
      undefined,
    );
  });

  it("rejects invalid unassigned query value", async () => {
    const response = await request(app).get("/api/requests?unassigned=maybe");

    expect(response.status).toBe(400);
    expect(listRequests).not.toHaveBeenCalled();
  });
});
