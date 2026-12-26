import { Prisma } from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import crypto from "crypto";

export interface AttributionRecord {
  id: string;
  customer_id: string;
  channel: string;
  campaign_id: string | null;
  ad_id: string | null;
  created_at: Date;
}

/**
 * Saves or updates attribution metadata for a customer.
 */
export async function saveCustomerAttribution(data: {
  customerId: string;
  campaignId?: string | null;
  adId?: string | null;
  rawMessage?: string | null;
}) {
  const id = crypto.randomUUID();

  try {
    await prisma.$executeRaw`
      INSERT INTO customer_attributions (id, customer_id, channel, attribution_type, campaign_id, ad_id, raw_message, updated_at)
      VALUES (${id}, ${data.customerId}, 'TIKTOK', 'DETERMINISTIC', ${data.campaignId || null}, ${data.adId || null}, ${data.rawMessage || null}, NOW())
      ON CONFLICT (customer_id) DO UPDATE
      SET channel = 'TIKTOK',
          attribution_type = 'DETERMINISTIC',
          campaign_id = COALESCE(EXCLUDED.campaign_id, customer_attributions.campaign_id),
          ad_id = COALESCE(EXCLUDED.ad_id, customer_attributions.ad_id),
          raw_message = COALESCE(EXCLUDED.raw_message, customer_attributions.raw_message),
          updated_at = NOW();
    `;
    console.log(`[Attribution] Customer ${data.customerId} tagged with TikTok Campaign ${data.campaignId || "N/A"}`);
  } catch (err: any) {
    console.error("[Attribution Error]:", err.message);
  }
}

/**
 * Retrieves attribution details for a specific customer.
 */
export async function getCustomerAttribution(customerId: string): Promise<AttributionRecord | null> {
  try {
    const rows: AttributionRecord[] = await prisma.$queryRaw`
      SELECT id, customer_id, channel, campaign_id, ad_id, created_at
      FROM customer_attributions
      WHERE customer_id = ${customerId}
      LIMIT 1
    `;
    return rows[0] || null;
  } catch (err: any) {
    return null;
  }
}

/**
 * Returns summary stats for TikTok customer acquisition.
 * When companyId (single or array) is provided, stats are strictly scoped to those companies.
 * When dateRange is provided, filters by ca.created_at.
 */
export async function getTikTokLeadStats(
  companyId?: string | string[] | null,
  dateRange?: { gte?: Date; lte?: Date } | null,
) {
  try {
    const companyIds = Array.isArray(companyId)
      ? companyId.filter(Boolean)
      : companyId
        ? [companyId]
        : [];

    const conditions: Prisma.Sql[] = [Prisma.sql`ca.channel = 'TIKTOK'`];
    if (companyIds.length === 1) {
      conditions.push(Prisma.sql`c."companyId" = ${companyIds[0]}`);
    } else if (companyIds.length > 1) {
      conditions.push(Prisma.sql`c."companyId" = ANY(${companyIds})`);
    }
    if (dateRange?.gte) {
      conditions.push(Prisma.sql`ca.created_at >= ${dateRange.gte}`);
    }
    if (dateRange?.lte) {
      conditions.push(Prisma.sql`ca.created_at <= ${dateRange.lte}`);
    }

    const whereSql = Prisma.join(conditions, " AND ");
    const needsCustomerJoin = companyIds.length > 0;

    const [totalRow, byCampaign, recentLeads] = await Promise.all([
      needsCustomerJoin
        ? prisma.$queryRaw<any[]>`
            SELECT COUNT(*)::int as count
            FROM customer_attributions ca
            JOIN "Customer" c ON c.id = ca.customer_id
            WHERE ${whereSql}
          `
        : prisma.$queryRaw<any[]>`
            SELECT COUNT(*)::int as count
            FROM customer_attributions ca
            WHERE ${whereSql}
          `,
      needsCustomerJoin
        ? prisma.$queryRaw<any[]>`
            SELECT COALESCE(ca.campaign_id, 'UNKNOWN') as campaign_id, COUNT(*)::int as count
            FROM customer_attributions ca
            JOIN "Customer" c ON c.id = ca.customer_id
            WHERE ${whereSql}
            GROUP BY ca.campaign_id
            ORDER BY count DESC
          `
        : prisma.$queryRaw<any[]>`
            SELECT COALESCE(ca.campaign_id, 'UNKNOWN') as campaign_id, COUNT(*)::int as count
            FROM customer_attributions ca
            WHERE ${whereSql}
            GROUP BY ca.campaign_id
            ORDER BY count DESC
          `,
      prisma.$queryRaw<any[]>`
          SELECT ca.id, ca.campaign_id, ca.ad_id, ca.created_at, c.phone, c.name
          FROM customer_attributions ca
          JOIN "Customer" c ON c.id = ca.customer_id
          WHERE ${whereSql}
          ORDER BY ca.created_at DESC
          LIMIT 10
        `,
    ]);

    return {
      totalTikTokLeads: totalRow[0]?.count || 0,
      campaignBreakdown: byCampaign,
      recentLeads,
    };
  } catch (err: any) {
    console.error("[Attribution Stats Error]:", err.message);
    return {
      totalTikTokLeads: 0,
      campaignBreakdown: [],
      recentLeads: [],
    };
  }
}

