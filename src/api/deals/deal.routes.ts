import express from "express";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { Permissions } from "../../constants/permissions.js";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import {
  listDealsQuerySchema,
  changeStageSchema,
  notInterestedSchema,
  submitProposalSchema,
  submitConfirmationProposalSchema,
  rejectReviewSchema,
} from "./deal.schema.js";
import { createDealWarningSchema } from "../deal-warnings/deal-warning.schema.js";
import {
  createDealWarning,
  getWarningsForDeal,
} from "../deal-warnings/deal-warning.services.js";
import {
  createScopedNoteBodySchema,
  listNotesQuerySchema,
} from "../notes/note.schema.js";
import {
  createNoteForDeal,
  getNotesForDeal,
} from "../notes/note.services.js";
import { getNoteFiles, uploadNoteFiles } from "../notes/note.attachments.js";
import {
  getDeals,
  getDealById,
  changeDealStage,
  markCustomerNotInterested,
  markCustomerInterested,
  submitDealLossProposal,
  submitDealProposal,
  submitDealConfirmationProposal,
  approveDealConfirmation,
  rejectDealConfirmation,
  withdrawDealRequest,
  approveDealClosing,
  rejectDealClosing,
  approveCustomerLoss,
  rejectCustomerLoss,
} from "./deal.services.js";
import type { DealStatusType } from "../../constants/permissions.js";

const router = express.Router();

router.use(protect);

/**
 * GET /api/deals
 * List deals scoped by user role/permissions with pagination and filters.
 * Supports companyId and comma-separated or repeated status values.
 */
router.get("/", authorize(Permissions.READ_DEALS), validate({ query: listDealsQuerySchema }), async (req, res, next) => {
  try {
    const filters = {
      status: req.query.status as DealStatusType[] | undefined,
      companyId: req.query.companyId as string | undefined,
      teamId: req.query.teamId as string,
      stageId: req.query.stageId as string,
      assignedToId: req.query.assignedToId as string,
      customerId: req.query.customerId as string,
      page: Math.max(1, parseInt(req.query.page as string) || 1),
      limit: Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20)),
    };

    const result = await getDeals(req.user, filters);
    return successResponse(res, 200, "تم جلب الصفقات بنجاح", result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/deals/:id
 * Retrieve single deal details, customer chat, and activity timeline
 */
router.get("/:id", authorize(Permissions.READ_DEALS), async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const deal = await getDealById(id, req.user);
    return successResponse(res, 200, "تم جلب بيانات الصفقة بنجاح", deal);
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/deals/:id/stage
 * Move deal between pipeline stages
 */
router.put(
  "/:id/stage",
  authorize(Permissions.CHANGE_DEAL_STAGE),
  validate({ body: changeStageSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const { stageId } = req.body;
      const updated = await changeDealStage(id, stageId, req.user);
      return successResponse(res, 200, "تم تغيير مرحلة الصفقة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deals/:id/not-interested
 * Marks customer status as NOT_INTERESTED ONLY (does not change deal status)
 */
router.post(
  "/:id/not-interested",
  authorize(Permissions.UPDATE_DEAL),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await markCustomerNotInterested(id, req.user);
      return successResponse(res, 200, "تم تصنيف العميل كـ غير مهتم بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deals/:id/loss
 * Sales submits a deal loss proposal (allowed at any open stage; preserves customer interest status)
 */
router.post(
  "/:id/loss",
  authorize(Permissions.UPDATE_DEAL),
  validate({ body: notInterestedSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const { lossReason } = req.body;
      const updated = await submitDealLossProposal(id, lossReason, req.user);
      return successResponse(
        res,
        200,
        "تم تقديم طلب اعتماد خسارة الصفقة وأرشفة المحادثة للمراجعة بنجاح",
        updated
      );
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deals/:id/interested
 * Marks customer status as INTERESTED ONLY (does not change deal status)
 */
router.post(
  "/:id/interested",
  authorize(Permissions.UPDATE_DEAL),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await markCustomerInterested(id, req.user);
      return successResponse(res, 200, "تم تصنيف العميل كـ مهتم بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deals/:id/submit-proposal
 * Sales enters closing details and submits for approval
 */
router.post(
  "/:id/submit-proposal",
  authorize(Permissions.UPDATE_DEAL),
  validate({ body: submitProposalSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await submitDealProposal(id, req.body, req.user);
      return successResponse(res, 200, "تم تقديم تفاصيل إغلاق الصفقة للمراجعة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

/** Sales submits travel confirmation details for review. */
router.post(
  "/:id/confirmation-proposal",
  authorize(Permissions.UPDATE_DEAL),
  validate({ body: submitConfirmationProposalSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await submitDealConfirmationProposal(id, req.body, req.user);
      return successResponse(res, 200, "تم تقديم طلب تأكيد الصفقة للمراجعة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * POST /api/deals/:id/withdraw-request
 * Submitter (or deal owner / Admin) withdraws a pending closing or loss request
 */
router.post("/:id/withdraw-request", async (req, res, next) => {
  try {
    const id = req.params.id as string;
    const updated = await withdrawDealRequest(id, req.user);
    return successResponse(res, 200, "تم التراجع عن الطلب وإعادة الصفقة للمتابعة بنجاح", updated);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/deals/:id/approve-closing
 * Reviewer approves closing (WON)
 */
router.post(
  "/:id/approve-closing",
  authorize(Permissions.MANAGE_DEALS_STATUS),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await approveDealClosing(id, req.user);
      return successResponse(res, 200, "تم اعتماد الصفقة كرابحة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/:id/approve-confirmation",
  authorize(Permissions.MANAGE_DEALS_STATUS),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await approveDealConfirmation(id, req.user);
      return successResponse(res, 200, "تم تأكيد الصفقة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * POST /api/deals/:id/reject-closing
 * Reviewer rejects closing (returns to sales)
 */
router.post(
  "/:id/reject-closing",
  authorize(Permissions.MANAGE_DEALS_STATUS),
  validate({ body: rejectReviewSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const { reviewNote } = req.body;
      const updated = await rejectDealClosing(id, reviewNote, req.user);
      return successResponse(res, 200, "تم رفض الصفقة وإعادتها للمندوب مع الملاحظات", updated);
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  "/:id/reject-confirmation",
  authorize(Permissions.MANAGE_DEALS_STATUS),
  validate({ body: rejectReviewSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await rejectDealConfirmation(id, req.body.reviewNote, req.user);
      return successResponse(res, 200, "تم رفض طلب تأكيد الصفقة وإعادته للمتابعة", updated);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * POST /api/deals/:id/approve-loss
 * Reviewer approves deal loss (LOST, chat remains archived)
 */
router.post(
  "/:id/approve-loss",
  authorize(Permissions.MANAGE_DEALS_STATUS),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await approveCustomerLoss(id, req.user);
      return successResponse(res, 200, "تم اعتماد خسارة الصفقة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deals/:id/reject-loss
 * Reviewer rejects deal loss (unarchives chat and returns to sales)
 */
router.post(
  "/:id/reject-loss",
  authorize(Permissions.MANAGE_DEALS_STATUS),
  validate({ body: rejectReviewSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const { reviewNote } = req.body;
      const updated = await rejectCustomerLoss(id, reviewNote, req.user);
      return successResponse(
        res,
        200,
        "تم رفض خسارة الصفقة وإلغاء أرشفة المحادثة وإعادة الصفقة للمتابعة",
        updated
      );
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deals/:id/warnings
 * Add a disciplinary warning / negative note on deal
 */
router.post(
  "/:id/warnings",
  authorize(Permissions.CREATE_DEAL_WARNING),
  validate({ body: createDealWarningSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const warning = await createDealWarning(id, req.body, req.user);
      return successResponse(res, 201, "تم تسجيل الإنذار على الصفقة بنجاح", warning);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/deals/:id/warnings
 * Get all warnings associated with a deal
 */
router.get(
  "/:id/warnings",
  authorize(Permissions.READ_DEAL_WARNINGS),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const warnings = await getWarningsForDeal(id, req.user);
      return successResponse(res, 200, "تم جلب إنذارات الصفقة بنجاح", warnings);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deals/:id/notes
 * Add a personal or shared note on a deal (automatically linked to the deal's customer)
 */
router.post(
  "/:id/notes",
  uploadNoteFiles,
  validate({ body: createScopedNoteBodySchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const note = await createNoteForDeal(id, req.body, req.user, getNoteFiles(req));
      return successResponse(res, 201, "تم إضافة الملاحظة على الصفقة بنجاح", note);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/deals/:id/notes
 * List notes for a deal (author's PRIVATE notes + all SHARED notes; optional includeCustomerNotes=true)
 */
router.get(
  "/:id/notes",
  validate({ query: listNotesQuerySchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const result = await getNotesForDeal(id, req.query as any, req.user);
      return successResponse(res, 200, "تم جلب ملاحظات الصفقة بنجاح", result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
