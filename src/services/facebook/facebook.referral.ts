export type AdChannel = "FACEBOOK" | "INSTAGRAM";

export interface FacebookReferral {
  channel: AdChannel;
  method: "CTWA_REFERRAL" | "REF_TOKEN";
  adId: string | null;
  campaignId: string | null;
  ctwaClid: string | null;
  headline: string | null;
  sourceUrl: string | null;
  rawMessage: string | null;
}

// [REF-FB-campaign-ad] أو [REF-IG-campaign-ad]
const REF_TOKEN_REGEX = /(?:REF-(FB|IG)-|(FB|IG)_)(?<campaignId>\d+)-(?<adId>\d+)/i;

export function parseFacebookReferral(message: any): FacebookReferral | null {
  if (!message) return null;

  const rawText: string = message.type === "text" ? message.text?.body ?? "" : "";

  // 1) Click-to-WhatsApp ad
  const ref = message.referral;
  if (ref && (ref.source_type === "ad" || ref.source_id || ref.ctwa_clid)) {
    const isInstagram = /instagram\.com|(^|\/\/|\.)ig\.me\b/i.test(String(ref.source_url ?? ""));
    return {
      channel: isInstagram ? "INSTAGRAM" : "FACEBOOK",
      method: "CTWA_REFERRAL",
      adId: ref.source_id ? String(ref.source_id) : null,
      campaignId: null, 
      ctwaClid: ref.ctwa_clid ? String(ref.ctwa_clid) : null,
      headline: ref.headline ?? null,
      sourceUrl: ref.source_url ?? null,
      rawMessage: rawText || null,
    };
  }

  const match = rawText.match(REF_TOKEN_REGEX);
  if (match?.groups) {
    const platform = (match[1] ?? match[2] ?? "FB").toUpperCase();
    return {
      channel: platform === "IG" ? "INSTAGRAM" : "FACEBOOK",
      method: "REF_TOKEN",
      adId: match.groups.adId ?? null,
      campaignId: match.groups.campaignId ?? null,
      ctwaClid: null,
      headline: null,
      sourceUrl: null,
      rawMessage: rawText,
    };
  }

  return null;
}