// Working-hours window. Pure; safe to unit test with node directly.
export type Hours = { days: ReadonlyArray<number>; start: string; end: string; timeZone: string };

const toMinutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + (m || 0);
};

const localParts = (ms: number, timeZone: string) => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { day, minute: Number(get("hour")) * 60 + Number(get("minute")) };
};

export const isOpen = (ms: number, h: Hours) => {
  const { day, minute } = localParts(ms, h.timeZone);
  return h.days.includes(day) && minute >= toMinutes(h.start) && minute < toMinutes(h.end);
};

// Milliseconds until the window is open (0 when open now). Walks forward a minute at a time, at most 8 days.
export const msUntilOpen = (now: number, h: Hours) => {
  if (isOpen(now, h)) return 0;
  const start = Math.ceil(now / 60_000) * 60_000;
  for (let t = start; t < now + 8 * 86_400_000; t += 60_000) if (isOpen(t, h)) return t - now;
  return 8 * 86_400_000;
};
