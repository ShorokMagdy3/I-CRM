import { parsePhoneNumberWithError } from "libphonenumber-js";
import { AppError } from "./appError.js";
export function normalizePhoneNumber(raw: string, options?: { strict?: boolean }): string {
    if (!raw?.trim()) {
        throw new AppError("رقم الهاتف مطلوب", 400);
    }
    let cleaned = raw.trim().replace(/[\s\-\(\)\.]/g, '');
    if (cleaned.startsWith('00')) cleaned = cleaned.slice(2);
    const numberToParse = cleaned.startsWith('+') ? cleaned : '+' + cleaned;
    try {
        const phoneNumber = parsePhoneNumberWithError(numberToParse);
        if (!phoneNumber.country || (options?.strict && !phoneNumber.isValid())) {
            throw new AppError(
                `رقم هاتف غير صالح: ${raw}. يرجى إدخال رقم هاتف صحيح مع رمز الدولة (مثل 9665... أو 2010...)`,
                400
            );
        }
        return phoneNumber.number.replace('+', '');
    } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(
            `رقم هاتف غير صالح: ${raw}. يرجى إدخال رقم هاتف صحيح مع رمز الدولة (مثل 9665... أو 2010...)`,
            400
        );
    }
}

export function normalizePhoneWithCode(
    phone: string,
    phoneCode?: string,
    options?: { strict?: boolean }
): string {
    const trimmedCode = phoneCode?.trim();
    if (!trimmedCode) {
        return normalizePhoneNumber(phone, options);
    }

    const codeDigits = trimmedCode.replace(/[\s\-\(\)\.]/g, '').replace(/^\+/, '').replace(/^00/, '');
    if (!/^\d{1,4}$/.test(codeDigits)) {
        throw new AppError("كود الدولة غير صالح (مثل +966 أو +20)", 400);
    }

    const localClean = phone.trim().replace(/[\s\-\(\)\.]/g, '');
    if (!/^\d{4,15}$/.test(localClean)) {
        throw new AppError("رقم الهاتف غير صالح؛ أدخل الأرقام فقط بدون كود الدولة", 400);
    }

    return normalizePhoneNumber(`+${codeDigits}${localClean}`, options);
}







