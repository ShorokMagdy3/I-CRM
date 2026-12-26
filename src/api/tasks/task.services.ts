import { prisma } from "../../lib/prisma.js";

const taskListSelect = {
    id: true,
    title: true,
    status: true,
    startDate: true,
    endDate: true,
    description: true,
    companyId: true,
    assignedTo: {
        select: {
            id: true,
            name: true,
            email: true,
            companyId: true,
        }
    }
} as const;

export const getAllTasks = async (
    departmentUserIds?: string[] | null,
    companyId?: string | null,
) => {
    const where: any = {};
    if (companyId) {
        where.companyId = companyId;
    }
    if (departmentUserIds) {
        where.assignedTo = { some: { id: { in: departmentUserIds } } };
    }
    return await prisma.task.findMany({
        where,
        select: taskListSelect,
    });
}



export const getUserTasks = async (userId: string, companyId?: string | null) => {
    return await prisma.task.findMany({
        where: {
            ...(companyId ? { companyId } : {}),
            assignedTo: {
                some: { id: userId }
            }
        },
        select: taskListSelect,
    });
}


export const getOneTask = async (
    canReadAll: boolean,
    userId: string,
    id: string,
    departmentUserIds?: string[] | null,
    companyId?: string | null,
) => {
    const readAllCondition = canReadAll
        ? departmentUserIds
            ? { assignedTo: { some: { id: { in: departmentUserIds } } } }
            : {}
        : { assignedTo: { some: { id: userId! } } };
    return await prisma.task.findFirst({
        where: {
            id: id!,
            ...(companyId ? { companyId } : {}),
            ...readAllCondition
        },
        select: taskListSelect,
    });

}

export const getTaskById = async (id: string) => {
    return await prisma.task.findFirst({
        where: {
            id
        }
    })
}