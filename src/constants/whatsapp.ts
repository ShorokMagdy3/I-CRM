// Shared between the send worker (which throws it) and the send route (which maps it
// to the WINDOW_CLOSED response the frontend already handles).
export const WINDOW_CLOSED_MESSAGE =
  "نافذة الـ 24 ساعة منتهية لدى واتساب. لا يمكن إرسال رسائل عادية، يرجى إرسال رسالة قالب (Template).";
