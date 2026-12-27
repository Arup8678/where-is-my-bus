import prisma from '../lib/prisma';
import { estimateTimes } from './estimateTimes';
import { LocationEngine } from './locationEngine';
import { BusStatus } from '../types/shared';

// Alias dictionary for stop name variations
const STOP_ALIASES: Record<string, string[]> = {
  midnapore: ['medinipur', 'midnapur', 'midnapore'],
  medinipur: ['medinipur', 'midnapur', 'midnapore'],
  kolkata: ['kolkata', 'calcutta', 'esplanade', 'karunamoyee', 'santragachi'],
  howrah: ['howrah', 'howrah station', 'santragachi'],
  burdwan: ['burdwan', 'bardhaman', 'bardhaman station'],
  bardhaman: ['burdwan', 'bardhaman'],
  durgapur: ['durgapur', 'durgapur station'],
  silda: ['silda', 'shilda', 'sildha'],
  raipur: ['raipur', 'raypur'],
  jhargram: ['jhargram', 'jhar gram'],
  tatanagar: ['tatanagar', 'jamshedpur', 'tata'],
  contai: ['contai', 'kanthi'],
  digha: ['digha', 'digha beach'],
  purulia: ['purulia', 'purulia town'],
};

function matchStop(stopObj: any, query: string): boolean {
  if (!query || !stopObj) return false;
  const q = query.toLowerCase().trim();
  const sName = stopObj.name?.toLowerCase() ?? '';
  const sBn = stopObj.nameBn?.toLowerCase() ?? '';

  if (sName.includes(q) || q.includes(sName)) return true;
  if (sBn && (sBn.includes(q) || q.includes(sBn))) return true;

  // Check alias dictionary
  for (const [, aliases] of Object.entries(STOP_ALIASES)) {
    if (aliases.some(a => a.includes(q) || q.includes(a))) {
      if (aliases.some(a => sName.includes(a))) return true;
    }
  }

  // Check database stop aliases
  if (Array.isArray(stopObj.aliases)) {
    if (stopObj.aliases.some((a: any) => a.alias?.toLowerCase().includes(q))) return true;
  }
  return false;
}

const plain = (s?: string | null) => (s ?? '').toLowerCase().replace(/[()]/g, '').replace(/\s+/g, ' ').trim();

// Stops meant by a query. Exact names win, so that a search for "Rampurhat" does not
// also match a stop called "Ram"; partial matching is only the fallback.
function findStopIds(stops: any[], query: string): string[] {
  const q = plain(query);
  const names = new Set([q]);
  for (const aliases of Object.values(STOP_ALIASES)) {
    if (aliases.includes(q)) aliases.forEach(a => names.add(a));
  }
  const exact = stops.filter(s =>
    // "Durgapur" also covers "Durgapur (Station)"
    [s.name, s.nameBn, ...s.aliases.map((a: any) => a.alias)].some(
      n => n && (names.has(plain(n)) || names.has(plain(n.replace(/\(.*\)/, ''))))
    )
  );
  return (exact.length ? exact : stops.filter(s => matchStop(s, query))).map(s => s.id);
}

export class SearchEngine {
  static async search(from: string, to: string) {
    const qFrom = from.toLowerCase().trim();
    const qTo = to.toLowerCase().trim();

    const stops = await prisma.stop.findMany({ include: { aliases: true } });
    const fromIds = new Set(findStopIds(stops, qFrom));
    const toIds = new Set(findStopIds(stops, qTo));
    if (!fromIds.size || !toIds.size) return [];

    // Load only the active trips that call at both ends
    const trips = await prisma.trip.findMany({
      where: {
        isActive: true,
        AND: [
          { stops: { some: { stopId: { in: Array.from(fromIds) } } } },
          { stops: { some: { stopId: { in: Array.from(toIds) } } } },
        ],
      },
      include: {
        stops: { include: { stop: true }, orderBy: { sequence: 'asc' } },
        route: { include: { bus: true } },
        delays: { where: { expiresAt: null }, take: 1, orderBy: { setAt: 'desc' } },
      },
    });

    const results: any[] = [];

    for (const trip of trips) {
      const timetable = estimateTimes(trip.stops);
      const fromStops = timetable.filter((s: any) => fromIds.has(s.stopId));
      const toStops = timetable.filter((s: any) => toIds.has(s.stopId));

      for (const fs of fromStops) {
        for (const ts of toStops) {
          // Departure must be before arrival in the sequence
          if (fs.sequence < ts.sequence) {
            const delayMinutes = trip.delays[0]?.delayMinutes || 0;
            const loc = LocationEngine.getCurrentLocation(trip as any, delayMinutes);

            // Determine status for this particular segment
            const passedIds = loc.passedStops.map((p: any) => p.stopId);
            let segmentStatus: string;
            if (passedIds.includes(ts.stopId) || loc.status === BusStatus.COMPLETED) {
              segmentStatus = BusStatus.COMPLETED;
            } else if (passedIds.includes(fs.stopId)) {
              segmentStatus = delayMinutes > 0 ? BusStatus.DELAYED : BusStatus.RUNNING;
            } else {
              segmentStatus = BusStatus.ESTIMATED;
            }

            results.push({
              tripId: trip.id,
              busId: trip.route.bus.id,
              busName: trip.route.bus.name,
              routeName: trip.route.name,
              contactNo: trip.route.bus.contactNo,
              altName: trip.route.bus.altName,
              operator: trip.route.bus.operator,
              busType: trip.route.bus.busType,
              isAc: trip.route.bus.isAc,
              fromStop: { ...fs, stopName: fs.stop.name, stopNameBn: fs.stop.nameBn },
              toStop: { ...ts, stopName: ts.stop.name, stopNameBn: ts.stop.nameBn },
              status: segmentStatus,
              locationSource: loc.locationSource,
              estimatedLocation: loc.currentLocation,
              delayMinutes,
              allStops: timetable.map((s: any) => ({ ...s, stopName: s.stop.name, stopNameBn: s.stop.nameBn })),
            });
          }
        }
      }
    }

    // One result per trip: a query such as "Durgapur" can match several stops on the same trip.
    // Keep the shortest ride, boarding at the last match and leaving at the first.
    const best = new Map<string, any>();
    const ride = (r: any) => r.toStop.sequence - r.fromStop.sequence;
    for (const item of results) {
      const existing = best.get(item.tripId);
      if (!existing || ride(item) < ride(existing)) best.set(item.tripId, item);
    }

    // Next departure first (India time); buses that already left today come after, unlisted times last
    const [h, m] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' }).split(':').map(Number);
    const wait = (r: any) => {
      const t = r.fromStop.scheduledTime;
      return t ? (Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) - (h * 60 + m) + 1440) % 1440 : 1440;
    };
    return Array.from(best.values()).sort((a, b) => wait(a) - wait(b));
  }
}
