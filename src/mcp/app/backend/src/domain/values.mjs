import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export class DomainError extends Error {
  constructor(status, code, details = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function requireValue(condition, field, code = "INVALID_INPUT") {
  if (!condition) throw new DomainError(422, code, { field });
}

export function object(value, field) {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value), field);
  return value;
}

export function string(value, field, { min = 1, max = 200 } = {}) {
  requireValue(typeof value === "string", field);
  const result = value.trim();
  requireValue(result.length >= min && result.length <= max && !result.includes("\u0000"), field);
  return result;
}

export function optionalText(value, field, max = 200) {
  return string(value ?? "", field, { min: 0, max });
}

export function calendarDate(value, field) {
  if (value == null) return null;
  const date = string(value, field, { max: 10 });
  const parsed = new Date(date + "T00:00:00.000Z");
  requireValue(/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date, field);
  return date;
}

export function integer(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  requireValue(Number.isSafeInteger(value) && value >= min && value <= max, field);
  return value;
}

export function list(value, field, max = 200) {
  requireValue(Array.isArray(value) && value.length <= max, field);
  return value;
}

export function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function secretFor(key, label, id) {
  return createHmac("sha256", key).update(label + ":" + id).digest("base64url");
}

export function matchSecret(value, digest) {
  return typeof value === "string" && value.length <= 200 &&
    timingSafeEqual(Buffer.from(hash(value), "hex"), Buffer.from(digest, "hex"));
}

export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function oneOf(value, field, options) {
  requireValue(options.includes(value), field);
  return value;
}

/** 项目内可执行管理操作的身份。owner 是唯一所有者，admin 是额外管理员。 */
export const projectRoles = Object.freeze(["owner", "admin", "member"]);
export const isAdminRole = (role) => role === "owner" || role === "admin";
