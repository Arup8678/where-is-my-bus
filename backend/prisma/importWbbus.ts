// Adds the buses in data/wbbus.json without removing anything else.
// Safe to run again: the same trips are updated in place, never added twice.
import { Prisma, PrismaClient } from '@prisma/client';
import data from './data/wbbus.json';

const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '');

function chunks<T>(list: T[], size = 2000): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}

export async function importWbbus(prisma: PrismaClient) {
  // Stops: reuse an existing stop whose name differs only in case or punctuation
  const loadStops = async () => new Map((await prisma.stop.findMany()).map(s => [key(s.name), s.id]));
  let stopIds = await loadStops();
  const places = (data.stops as [string, string, number?, number?][]).map(([name, nameBn, lat, lng]) => ({
    name, nameBn: nameBn || null, lat: lat ?? null, lng: lng ?? null,
  }));
  await prisma.stop.createMany({
    data: places.filter(p => !stopIds.has(key(p.name))),
    skipDuplicates: true,
  });
  stopIds = await loadStops();
  // Existing stops take the looked-up location when theirs is missing or more than about 5 km out,
  // because the time estimates depend on it
  for (const s of await prisma.stop.findMany()) {
    const p = places.find(x => key(x.name) === key(s.name));
    if (p?.lat == null || p.lng == null) continue;
    if (s.lat == null || s.lng == null || Math.hypot(s.lat - p.lat, s.lng - p.lng) > 0.05) {
      await prisma.stop.update({ where: { id: s.id }, data: { lat: p.lat, lng: p.lng } });
    }
  }

  // Buses
  const busRows = data.buses.map(b => ({
    name: b.name,
    regNo: b.regNo || null,
    altName: b.altName || null,
    operator: b.operator || null,
    busType: b.busType,
    isAc: b.isAc,
    contactNo: b.phones.join(', ') || null,
  }));
  const existing = new Map((await prisma.bus.findMany()).map(b => [b.name, b]));
  await prisma.bus.createMany({ data: busRows.filter(b => !existing.has(b.name)), skipDuplicates: true });
  for (const row of busRows) {
    const old = existing.get(row.name);
    if (old && (Object.keys(row) as (keyof typeof row)[]).some(k => old[k] !== row[k])) {
      await prisma.bus.update({ where: { id: old.id }, data: row });
    }
  }
  const busIds = new Map((await prisma.bus.findMany()).map(b => [b.name, b.id]));

  // Routes
  const routeKey = (name: string, busId: string) => `${busId}|${name}`;
  const wanted = new Map<string, { name: string; busId: string }>();
  for (const b of data.buses) {
    const busId = busIds.get(b.name)!;
    for (const t of b.trips) wanted.set(routeKey(t.route, busId), { name: t.route, busId });
  }
  await prisma.route.createMany({ data: [...wanted.values()], skipDuplicates: true });
  const routeIds = new Map((await prisma.route.findMany()).map(r => [routeKey(r.name, r.busId), r.id]));

  // Trips have fixed ids, which is what makes a second run harmless
  const trips = data.buses.flatMap(b =>
    b.trips.map(t => ({ id: t.id, routeId: routeIds.get(routeKey(t.route, busIds.get(b.name)!))!, stops: t.stops }))
  );
  const tripStops: Prisma.TripStopCreateManyInput[] = trips.flatMap(t =>
    t.stops.map(([name, time], i) => ({ tripId: t.id, stopId: stopIds.get(key(name))!, sequence: i + 1, scheduledTime: time }))
  );
  await prisma.$transaction(
    async tx => {
      const have = new Map((await tx.trip.findMany({ where: { id: { startsWith: 'wbbus-' } } })).map(t => [t.id, t.routeId]));
      await tx.trip.createMany({ data: trips.filter(t => !have.has(t.id)).map(({ id, routeId }) => ({ id, routeId })) });
      for (const t of trips) {
        if (have.has(t.id) && have.get(t.id) !== t.routeId) {
          await tx.trip.update({ where: { id: t.id }, data: { routeId: t.routeId } });
        }
      }
      for (const ids of chunks(trips.map(t => t.id))) await tx.tripStop.deleteMany({ where: { tripId: { in: ids } } });
      for (const rows of chunks(tripStops)) await tx.tripStop.createMany({ data: rows });
    },
    { maxWait: 30_000, timeout: 600_000 }
  );

  // Buses the site already had: hide the older copy (kept in the database, just inactive)
  const imported = new Set(busRows.map(b => b.name));
  const regs = new Set(busRows.map(b => b.regNo).filter(Boolean));
  const older = (await prisma.bus.findMany({ where: { isActive: true } })).filter(
    b => !imported.has(b.name) && [...b.name.matchAll(/\(([A-Z0-9]+)\)/g)].some(m => regs.has(m[1]))
  );
  const olderIds = older.map(b => b.id);
  await prisma.trip.updateMany({ where: { route: { busId: { in: olderIds } } }, data: { isActive: false } });
  await prisma.bus.updateMany({ where: { id: { in: olderIds } }, data: { isActive: false } });

  // Older entries without a matching registration number: hide a trip when a WBBus bus of the
  // same name leaves the same stop at the same time for the same destination
  const active = await prisma.trip.findMany({
    where: { isActive: true },
    include: { route: { include: { bus: true } }, stops: { orderBy: { sequence: 'asc' } } },
  });
  const signature = (t: (typeof active)[number]) =>
    [key(t.route.bus.name.replace(/\s*[([].*$/, '')), t.stops[0]?.stopId, t.stops.at(-1)?.stopId, t.stops[0]?.scheduledTime].join('|');
  const fromWbbus = new Set(active.filter(t => imported.has(t.route.bus.name)).map(signature));
  const repeats = active.filter(t => !imported.has(t.route.bus.name) && t.stops[0]?.scheduledTime && fromWbbus.has(signature(t)));
  await prisma.trip.updateMany({ where: { id: { in: repeats.map(t => t.id) } }, data: { isActive: false } });
  await prisma.bus.updateMany({
    where: { id: { in: repeats.map(t => t.route.busId) }, routes: { every: { trips: { every: { isActive: false } } } } },
    data: { isActive: false },
  });

  console.log(`WBBus import: ${busRows.length} buses, ${trips.length} trips, ${tripStops.length} stop times; ${older.length} older duplicate buses and ${repeats.length} older duplicate trips hidden`);
}

if (require.main === module) {
  const prisma = new PrismaClient();
  importWbbus(prisma)
    .catch(e => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
