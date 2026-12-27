/** ETA = kitchen prep + travel. Travel assumes a 20 km/h city average, i.e. 3 minutes per km. */
export const MINUTES_PER_KM = 3;

export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(bLat - aLat) / 2) ** 2 +
    Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
export const travelMinutes = (km: number): number => Math.ceil(km * MINUTES_PER_KM);

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'bengaluru', bombay: 'mumbai', 'new delhi': 'delhi', 'delhi ncr': 'delhi', madras: 'chennai',
  calcutta: 'kolkata', poona: 'pune', gurugram: 'gurgaon',
};
/** Comparison key, so "Bangalore" and "bengaluru " are the same city. */
export const cityKey = (city: string): string => {
  const k = city.trim().toLowerCase().replace(/\s+/g, ' ');
  return CITY_ALIASES[k] ?? k;
};

/** Opening hours in IST. Handles kitchens that close after midnight. */
export function isOpenAt(opens: string | null, closes: string | null, now = new Date()): boolean {
  if (!opens || !closes) return true;
  const mins = (t: string) => {
    const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(t.trim());
    if (!m) return NaN;
    let h = Number(m[1]) % 24;
    if (m[3]) h = (h % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
    return h * 60 + Number(m[2] ?? 0);
  };
  const a = mins(opens);
  const b = mins(closes);
  if (Number.isNaN(a) || Number.isNaN(b) || a === b) return true;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const t = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return a < b ? t >= a && t < b : t >= a || t < b;
}
export const istHour = (now = new Date()): number => new Date(now.getTime() + 330 * 60_000).getUTCHours();
