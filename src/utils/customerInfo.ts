import parsePhoneNumber from "libphonenumber-js";

export function getCountryFlagEmoji(countryCode: string | null): string | null {
  if (!countryCode || countryCode.length !== 2) return null;
  try {
    const codePoints = countryCode
      .toUpperCase()
      .split("")
      .map((char) => 127397 + char.charCodeAt(0));
    return String.fromCodePoint(...codePoints);
  } catch {
    return null;
  }
}

export function formatCustomerInfo<T extends {
  id: string;
  phone: string | null;
  whatsappUserId?: string | null;
  whatsappUsername?: string | null;
  instagramScopedUserId?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
  email?: string | null;
  notes?: string | null;
  [key: string]: any;
}>(customer: T) {
  let country: string | null = null;
  let countryCallingCode: string | null = null;
  let formattedPhone: string | null = customer.phone;

  if (customer.phone) {
    try {
      const phoneToParse = customer.phone.startsWith("+")
        ? customer.phone
        : `+${customer.phone}`;
      const parsed = parsePhoneNumber(phoneToParse);
      if (parsed) {
        country = parsed.country || null;
        countryCallingCode = parsed.countryCallingCode
          ? `+${parsed.countryCallingCode}`
          : null;
        formattedPhone = parsed.formatInternational();
      }
    } catch {
      formattedPhone = customer.phone;
    }
  } else if (customer.whatsappUserId) {
    const bsuidCountry = customer.whatsappUserId.match(/^([A-Z]{2})\./)?.[1];
    if (bsuidCountry) {
      country = bsuidCountry;
    }
  }

  const name = customer.name?.trim() || "";
  let initials = "";
  if (
    name &&
    name !== "عميل جديد" &&
    name !== "غير معروف" &&
    name !== "عميل Instagram"
  ) {
    const parts = name.split(/\s+/).filter(Boolean);
    const firstPart = parts[0];
    const secondPart = parts[1];
    if (parts.length === 1 && firstPart) {
      initials = firstPart.slice(0, 2).toUpperCase();
    } else if (parts.length >= 2 && firstPart && secondPart) {
      const c1 = firstPart[0] || "";
      const c2 = secondPart[0] || "";
      initials = (c1 + c2).toUpperCase();
    }
  }
  if (!initials) {
    initials =
      customer.phone?.slice(-2) ||
      (customer.whatsappUsername ? customer.whatsappUsername.slice(0, 2).toUpperCase() : null) ||
      (customer.whatsappUserId ? "WA" : null) ||
      (customer.instagramScopedUserId ? "IG" : customer.id.slice(-2));
  }

  const colors = [
    "#25D366", "#128C7E", "#075E54", "#34B7F1",
    "#6C5CE7", "#0984E3", "#00B894", "#E17055",
    "#D63031", "#E84393", "#FD79A8", "#636E72"
  ];
  let hash = 0;
  const identity =
    customer.phone ||
    customer.whatsappUserId ||
    customer.instagramScopedUserId ||
    customer.id;
  for (let i = 0; i < identity.length; i++) {
    hash = (hash << 5) - hash + identity.charCodeAt(i);
    hash |= 0;
  }
  const color = colors[Math.abs(hash) % colors.length];

  return {
    ...customer,
    formattedPhone,
    country,
    countryFlag: getCountryFlagEmoji(country),
    countryCallingCode,
    avatar: {
      url: customer.avatarUrl || null,
      initials,
      color,
    },
  };
}
