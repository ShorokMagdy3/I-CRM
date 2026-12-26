import { Router } from "express";
import rateLimit from "express-rate-limit";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import { protect, restrictTo } from "../../middlewares/protectRoutes.js";
import { Roles } from "../../constants/roles.js";
import type { AccountDeletionStatus } from "../../../generated/prisma/index.js";
import {
  completeDeletionRequest,
  confirmDeletionRequest,
  createPublicDeletionRequest,
  listDeletionRequests,
  rejectDeletionRequest,
} from "./accountDeletion.service.js";
import {
  confirmDeletionSchema,
  deletionRequestParamsSchema,
  listDeletionRequestsQuerySchema,
  publicDeletionRequestSchema,
} from "./accountDeletion.schema.js";

const router = Router();

export const accountDeletionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

export const DELETION_REQUEST_ACCEPTED_MESSAGE =
  "If an account matches these details, a confirmation link has been sent to its email.";

router.post(
  "/delete-request",
  accountDeletionLimiter,
  validate({ body: publicDeletionRequestSchema }),
  async (req, res, next) => {
    try {
      await createPublicDeletionRequest(req.body);
      return successResponse(res, 202, DELETION_REQUEST_ACCEPTED_MESSAGE);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/delete-request/confirm",
  accountDeletionLimiter,
  validate({ body: confirmDeletionSchema }),
  async (req, res, next) => {
    try {
      await confirmDeletionRequest(req.body.token);
      return successResponse(res, 200, "Your account deletion request has been confirmed.");
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/delete-requests",
  protect,
  restrictTo(Roles.ADMIN),
  validate({ query: listDeletionRequestsQuerySchema }),
  async (req, res, next) => {
    try {
      const { status } = req.query as { status?: AccountDeletionStatus };
      return successResponse(res, 200, undefined, await listDeletionRequests(status));
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/delete-requests/:id/complete",
  protect,
  restrictTo(Roles.ADMIN),
  validate({ params: deletionRequestParamsSchema }),
  async (req, res, next) => {
    try {
      const request = await completeDeletionRequest(req.params.id as string);
      return successResponse(res, 200, "Account data deleted.", request);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/delete-requests/:id/reject",
  protect,
  restrictTo(Roles.ADMIN),
  validate({ params: deletionRequestParamsSchema }),
  async (req, res, next) => {
    try {
      const request = await rejectDeletionRequest(req.params.id as string);
      return successResponse(res, 200, "Deletion request rejected and account re-enabled.", request);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
