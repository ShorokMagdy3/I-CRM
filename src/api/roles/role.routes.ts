import express, { type Request } from 'express'
import { prisma } from '../../lib/prisma.js';
import { successResponse } from '../../utils/responseHandler.js';
import { validate } from '../../middlewares/validate.js';
import { createRoleSchema, roleParamsSchema, updateRoleSchema } from './role.schema.js';
import { AppError } from '../../utils/appError.js';
import { authorize, protect } from '../../middlewares/protectRoutes.js';
import { Permissions } from '../../../generated/prisma/index.js';
import { Roles } from '../../constants/roles.js';
import { expandRolePermissions, invalidateAuthRoleCache } from '../../lib/authCache.js';
import { io } from '../../socket.js';

const router = express.Router()


router.use(protect)

function getActorCompanyId(user: Express.Request['user']): string | null {
    return user?.companyId || user?.managedCompany?.id || null;
}

// Permissions that act on the whole platform, not on one company. Only ADMIN may grant them;
// a role that already has one keeps it.
const PLATFORM_PERMISSIONS: readonly string[] = [
    Permissions.CREATE_COMPANY,
    Permissions.DELETE_COMPANY,
    Permissions.MANAGE_TIKTOK_APPS,
];

function grantsNewPlatformPermission(requested: readonly string[] | undefined, current: readonly string[] = []): boolean {
    return (requested ?? []).some((p) => PLATFORM_PERMISSIONS.includes(p) && !current.includes(p));
}

router.
    route('/')
    .get(authorize(Permissions.READ_ROLES), async (req, res, next) => {
        const isManager = req.user?.role?.name === Roles.MANAGER;
        const actorCompanyId = getActorCompanyId(req.user);
        const queryCompanyId = typeof req.query.companyId === 'string' && req.query.companyId.trim()
            ? req.query.companyId.trim()
            : null;

        const where: any = {};
        if (isManager) {
            where.name = { notIn: [Roles.ADMIN, Roles.MANAGER] };
        }
        if (actorCompanyId) {
            where.OR = [{ companyId: null }, { companyId: actorCompanyId }];
        } else if (queryCompanyId) {
            where.OR = [{ companyId: null }, { companyId: queryCompanyId }];
        }

        const roles = await prisma.role.findMany(
            Object.keys(where).length > 0 ? { where } : undefined,
        );
        return successResponse(res, undefined, undefined, roles)
    })
    .post(authorize(Permissions.CREATE_ROLE), validate({ body: createRoleSchema }), async (req, res, next) => {
        const { name, permissions, companyId: requestedCompanyId } = req.body;
        const isAdmin = req.user?.role?.name === Roles.ADMIN;
        const actorCompanyId = getActorCompanyId(req.user);

        if (!isAdmin && !actorCompanyId) {
            return next(new AppError('لا يمكن إنشاء دور بدون شركة مرتبطة بحسابك', 403));
        }
        if (!isAdmin && requestedCompanyId && requestedCompanyId !== actorCompanyId) {
            return next(new AppError('غير مسموح بإنشاء دور لشركة أخرى', 403));
        }
        if (!isAdmin && grantsNewPlatformPermission(permissions)) {
            return next(new AppError('غير مسموح بمنح صلاحيات خاصة بالمنصة', 403));
        }

        const roleCompanyId = isAdmin
            ? (requestedCompanyId ?? null)
            : (actorCompanyId ?? requestedCompanyId ?? null);

        if (isAdmin && roleCompanyId) {
            const company = await prisma.company.findUnique({
                where: { id: roleCompanyId },
                select: { id: true },
            });
            if (!company) {
                return next(new AppError('الشركة غير موجودة', 404));
            }
        }

        const role = await prisma.role.create({
            data: {
                name,
                permissions: expandRolePermissions(permissions),
                ...(roleCompanyId ? { companyId: roleCompanyId } : {}),
            },
        });

        return successResponse(res, 201, 'تم إنشاء الدور بنجاح', role);
    })



router
    .route("/:id")
    .get(authorize(Permissions.READ_ROLES), validate({ params: roleParamsSchema }), async (req, res, next) => {
        const { id } = req.params;
        const actorCompanyId = getActorCompanyId(req.user);

        const role = await prisma.role.findUnique({
            where: { id },
        });

        if (!role) {
            return res.status(404).json({
                status: "fail",
                message: "الدور غير موجود",
            });
        }

        if (actorCompanyId && role.companyId && role.companyId !== actorCompanyId) {
            return next(new AppError('غير مسموح بالوصول لدور خاص بشركة أخرى', 403));
        }

        return successResponse(res, undefined, undefined, role);

    })

    .patch(authorize(Permissions.UPDATE_ROLE), validate({ params: roleParamsSchema, body: updateRoleSchema }), async (req, res, next) => {
        const { id } = req.params;
        const { name, permissions, companyId: requestedCompanyId } = req.body;
        const isAdmin = req.user?.role?.name === Roles.ADMIN;
        const actorCompanyId = getActorCompanyId(req.user);

        const data: any = {};
        if (name !== undefined) data.name = name;
        if (permissions !== undefined) data.permissions = expandRolePermissions(permissions);

        const role = await prisma.role.findUnique({
            where: {
                id
            }
        })

        if (!role) {
            return next(new AppError('الدور غير موجود', 404));
        }

        const isProtectedRole = role.name === Roles.MANAGER || role.name === Roles.ADMIN;

        if (isProtectedRole && !isAdmin) {
            return next(new AppError('غير مسموح بتحديث صلاحيات دور المدير أو المشرف', 403));
        }

        if (isProtectedRole && name !== undefined && name !== role.name) {
            return next(new AppError('غير مسموح بتغيير اسم دور المدير أو المشرف', 400));
        }

        if (!isAdmin && (!actorCompanyId || role.companyId !== actorCompanyId)) {
            return next(new AppError('غير مسموح بتحديث دور لا يخص شركتك', 403));
        }

        if (!isAdmin && grantsNewPlatformPermission(permissions, role.permissions)) {
            return next(new AppError('غير مسموح بمنح صلاحيات خاصة بالمنصة', 403));
        }

        if (isAdmin && requestedCompanyId !== undefined) {
            if (requestedCompanyId !== null) {
                const company = await prisma.company.findUnique({
                    where: { id: requestedCompanyId },
                    select: { id: true },
                });
                if (!company) {
                    return next(new AppError('الشركة غير موجودة', 404));
                }
            }
            data.companyId = requestedCompanyId;
        }


        const updatedRole = await prisma.role.update({
            where: { id },
            data
        });

        invalidateAuthRoleCache(id);
        void prisma.user
            .findMany({ where: { roleId: id }, select: { id: true } })
            .then((affectedUsers) => {
                for (const u of affectedUsers) {
                    io.to(`user:${u.id}`).emit("permissionsUpdated", {
                        userId: u.id,
                        roleId: id,
                    });
                }
            })
            .catch(() => {});
        return successResponse(res, 200, "تم تحديث الدور بنجاح", updatedRole);
    })

    .delete(authorize(Permissions.DELETE_ROLE), validate({ params: roleParamsSchema }), async (req, res, next) => {
        const { id } = req.params;
        const actorCompanyId = getActorCompanyId(req.user);
        const role = await prisma.role.findUnique({
            where: {
                id
            }
        })

        if (!role) {
            return next(new AppError('الدور غير موجود', 404));
        }

        if (role.name == Roles.MANAGER || role.name === Roles.ADMIN) {
            return next(new AppError('غير مسموح بحذف دور المدير أو المشرف', 400))
        }

        if (req.user?.role?.name !== Roles.ADMIN && (!actorCompanyId || role.companyId !== actorCompanyId)) {
            return next(new AppError('غير مسموح بحذف دور لا يخص شركتك', 403));
        }
        await prisma.role.delete({
            where: { id },
        });

        invalidateAuthRoleCache(id);
        return successResponse(res, 204, "تم حذف الدور بنجاح", undefined);
    });







export default router