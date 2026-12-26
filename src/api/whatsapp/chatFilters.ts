/**
 * Chat-list filters shared by the WhatsApp Business screen and the company-numbers screen.
 * They narrow the user's chat scope; they never widen it.
 */

/**
 * Filter on the customer's deals. All given deal filters apply to the SAME deal.
 * hasDeal=false means "no deal matching the other deal filters" (no deal at all when none
 * are given). Returns null when no deal filter was requested.
 */
export function buildChatDealFilter(query: {
  hasDeal?: boolean | undefined;
  dealStatus?: string[] | undefined;
  dealPipelineId?: string | undefined;
  dealStageId?: string | undefined;
}): Record<string, unknown> | null {
  const dealWhere: Record<string, unknown> = {};
  if (query.dealStatus?.length) dealWhere.status = { in: query.dealStatus };
  if (query.dealStageId) dealWhere.stageId = query.dealStageId;
  // Deal.pipelineId is never filled: the pipeline comes from the deal's stage.
  if (query.dealPipelineId) dealWhere.stage = { is: { pipelineId: query.dealPipelineId } };

  if (query.hasDeal === false) {
    return { customer: { is: { deals: { none: dealWhere } } } };
  }
  if (query.hasDeal === true || Object.keys(dealWhere).length > 0) {
    return { customer: { is: { deals: { some: dealWhere } } } };
  }
  return null;
}

/**
 * Filter on the assignee: assignedTo / assignedToId (an id or "unassigned"), assignedToIds,
 * unassigned=true. Returns null when none was requested.
 */
export function buildChatAssigneeFilter(query: {
  assignedTo?: string | undefined;
  assignedToId?: string | undefined;
  assignedToIds?: string[] | undefined;
  unassigned?: boolean | undefined;
}): Record<string, unknown> | null {
  const singleAssigned = query.assignedTo ?? query.assignedToId;
  const requestedEmployeeIds: string[] = Array.isArray(query.assignedToIds) ? [...query.assignedToIds] : [];
  let wantsUnassigned = query.unassigned === true;

  if (singleAssigned === "unassigned") {
    wantsUnassigned = true;
  } else if (typeof singleAssigned === "string" && singleAssigned) {
    requestedEmployeeIds.push(singleAssigned);
  }

  const uniqueEmployeeIds = Array.from(new Set(requestedEmployeeIds));
  if (uniqueEmployeeIds.length > 0 && wantsUnassigned) {
    return { OR: [{ assignedTo: { in: uniqueEmployeeIds } }, { assignedTo: null }] };
  }
  if (uniqueEmployeeIds.length === 1) return { assignedTo: uniqueEmployeeIds[0] };
  if (uniqueEmployeeIds.length > 1) return { assignedTo: { in: uniqueEmployeeIds } };
  if (wantsUnassigned) return { assignedTo: null };
  return null;
}
