let n = 0;
export function tag(who) { n += 1; return "SHARED_MARKER:" + who + ":" + n; }
