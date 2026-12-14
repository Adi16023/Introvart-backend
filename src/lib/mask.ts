const HIDDEN_PHONE = "Hidden for privacy";
const HIDDEN_EMAIL = "Hidden for privacy";
const CONTACT_KEY = /phone|mobile|email/i;

/**
 * Replaces customer phone numbers and email addresses anywhere inside a response with a placeholder.
 * Artists see the customer's name and delivery address (they need those to pack the parcel) but never how to reach them.
 */
export function hideCustomerContacts<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => hideCustomerContacts(entry)) as T;
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (CONTACT_KEY.test(key) && (typeof entry === "string" || typeof entry === "number")) {
      out[key] = /email/i.test(key) ? HIDDEN_EMAIL : HIDDEN_PHONE;
    } else out[key] = hideCustomerContacts(entry);
  }
  return out as T;
}
