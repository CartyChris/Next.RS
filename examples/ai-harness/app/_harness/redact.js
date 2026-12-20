// Redaction for exported sessions: emails, phone numbers, URLs that carry credentials, API keys
// and long hex/base64 secrets. Plain URLs are kept verbatim.

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/g;
const TRAILING = /[.,;:!?)\]}]+$/;
const TOKEN_PARAM = /^(?:token|access_token|id_token|refresh_token|auth|authorization|key|api_key|apikey|api-key|secret|client_secret|sig|signature|password|pass|pwd|session|sessionid|sid|code|jwt|x-amz-signature|x-amz-credential|x-goog-signature)$/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const KEYS = [/\bsk-[A-Za-z0-9_-]{16,}/g, /\bAIza[0-9A-Za-z_-]{20,}/g, /\b[0-9a-fA-F]{33,}\b/g];
const BASE64 = /(?<![A-Za-z0-9+/=_-])(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{33,}={0,2}/g;
const PHONE = /(?<![\w+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]\d{2,4}){1,4}(?!\w)/g;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function hasSecret(text) {
  return [...KEYS, BASE64].some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

function tokenUrl(raw) {
  if (hasSecret(raw)) return true;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return true;
  for (const name of url.searchParams.keys()) if (TOKEN_PARAM.test(name)) return true;
  for (const part of url.hash.slice(1).split("&")) if (TOKEN_PARAM.test(part.split("=")[0])) return true;
  return false;
}

function redactText(text) {
  let out = text.replace(EMAIL, "[email]");
  for (const re of KEYS) out = out.replace(re, "[secret]");
  out = out.replace(BASE64, "[secret]");
  return out.replace(PHONE, (m) => (DATE.test(m) || m.replace(/\D/g, "").length < 7 ? m : "[phone]"));
}

/** @param {string} text */
export function redact(text) {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const url = m[0].replace(TRAILING, "");
    out += redactText(text.slice(last, m.index));
    out += tokenUrl(url) ? "[url]" : url;
    last = m.index + url.length;
  }
  return out + redactText(text.slice(last));
}

/** Redacts every string inside a JSON-like value. */
export function redactDeep(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  }
  return value;
}

/** An exported session with document and snippet text redacted; hashes and numbers untouched. */
export function redactSession(session) {
  return {
    ...session,
    redacted: true,
    document: { ...session.document, name: redact(session.document.name) },
    snippets: session.snippets.map((s) => ({ ...s, text: redact(s.text) })),
  };
}
