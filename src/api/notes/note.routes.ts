import express from "express";
import { protect } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import {
  createNoteBodySchema,
  noteIdParamsSchema,
  togglePinBodySchema,
  updateNoteBodySchema,
} from "./note.schema.js";
import {
  createNote,
  deleteNote,
  togglePinNote,
  updateNote,
} from "./note.services.js";
import { getNoteFiles, uploadNoteFiles } from "./note.attachments.js";

const router = express.Router();

router.use(protect);

/**
 * POST /api/notes
 * Create a note linked to a deal and/or customer (JSON, or multipart with "files")
 */
router.post(
  "/",
  uploadNoteFiles,
  validate({ body: createNoteBodySchema }),
  async (req, res, next) => {
    try {
      const note = await createNote(req.body, req.user, getNoteFiles(req));
      return successResponse(res, 201, "تم إضافة الملاحظة بنجاح", note);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * PATCH /api/notes/:id
 * Update note content, visibility (PRIVATE | SHARED), or isPinned.
 * Multipart "files" adds attachments; removeAttachmentIds deletes existing ones.
 */
router.patch(
  "/:id",
  uploadNoteFiles,
  validate({ params: noteIdParamsSchema, body: updateNoteBodySchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await updateNote(id, req.body ?? {}, req.user, getNoteFiles(req));
      return successResponse(res, 200, "تم تحديث الملاحظة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * PATCH /api/notes/:id/pin
 * Toggle (or explicitly set) isPinned on a note
 */
router.patch(
  "/:id/pin",
  validate({ params: noteIdParamsSchema, body: togglePinBodySchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const updated = await togglePinNote(id, req.user, req.body?.isPinned);
      return successResponse(
        res,
        200,
        updated.isPinned ? "تم تثبيت الملاحظة بنجاح" : "تم إلغاء تثبيت الملاحظة بنجاح",
        updated,
      );
    } catch (err) {
      next(err);
    }
  },
);

/**
 * DELETE /api/notes/:id
 * Delete a note (author only, or Admin for SHARED notes)
 */
router.delete(
  "/:id",
  validate({ params: noteIdParamsSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      await deleteNote(id, req.user);
      return successResponse(res, 200, "تم حذف الملاحظة بنجاح", { id });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
