// Fills in the stoppages that have no listed time, in proportion to the distance between stops.
// Estimates are flagged so that they are never shown as timetable times, and are never saved.

const DEFAULT_SPEED_KMPH = 30;

type TimedStop = { scheduledTime: string; stop?: { lat?: number | null; lng?: number | null } | null };

function km(a: TimedStop, b: TimedStop): number | null {
  const p = a.stop, q = b.stop;
  if (p?.lat == null || p.lng == null || q?.lat == null || q.lng == null) return null;
  const rad = Math.PI / 180;
  const h = Math.sin(((q.lat - p.lat) * rad) / 2) ** 2 +
    Math.cos(p.lat * rad) * Math.cos(q.lat * rad) * Math.sin(((q.lng - p.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

const toMins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const toTime = (m: number) => {
  const n = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
};

export function estimateTimes<T extends TimedStop>(stops: T[]): (T & { estimated: boolean })[] {
  const out = stops.map(s => ({ ...s, estimated: false }));
  const timed = stops.map((s, i) => (s.scheduledTime ? i : -1)).filter(i => i >= 0);
  if (!timed.length) return out;

  const fill = (i: number, mins: number) => {
    out[i].scheduledTime = toTime(mins);
    out[i].estimated = true;
  };
  let totalKm = 0;
  let totalMins = 0;

  // Between two listed times: share the gap by distance, or evenly if a location is unknown
  for (let k = 0; k + 1 < timed.length; k++) {
    const a = timed[k], b = timed[k + 1];
    const start = toMins(stops[a].scheduledTime);
    const gap = (toMins(stops[b].scheduledTime) - start + 1440) % 1440;
    const legs: (number | null)[] = [];
    for (let i = a; i < b; i++) legs.push(km(stops[i], stops[i + 1]));
    const known = legs.every(l => l !== null) && legs.some(l => l! > 0);
    const weights = known ? (legs as number[]) : legs.map(() => 1);
    const total = weights.reduce((x, y) => x + y, 0);
    let done = 0;
    for (let i = a + 1; i < b; i++) {
      done += weights[i - a - 1];
      fill(i, start + (gap * done) / total);
    }
    if (known) {
      totalKm += total;
      totalMins += gap;
    }
  }

  // Before the first or after the last listed time: use the trip's own average speed
  const average = totalMins ? (totalKm / totalMins) * 60 : 0;
  const speed = average >= 10 && average <= 60 ? average : DEFAULT_SPEED_KMPH;
  const extend = (from: number, step: 1 | -1) => {
    let mins = toMins(stops[from].scheduledTime);
    for (let i = from + step; i >= 0 && i < stops.length; i += step) {
      const d = km(stops[i - step], stops[i]);
      if (d === null) return;
      mins += step * (d / speed) * 60;
      fill(i, mins);
    }
  };
  extend(timed[0], -1);
  extend(timed[timed.length - 1], 1);
  return out;
}
