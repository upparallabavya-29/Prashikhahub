/**
 * A deliberately naive allocator used only as a test oracle. It shares no code
 * with the real one: every seat is an individual object, and "can everyone else
 * still be seated?" is answered by exhaustive search instead of the five
 * conditions. It is only usable on tiny inputs.
 */
interface Person {
  applicantId: string;
  appliedAt: number;
  preferences: readonly string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

interface Room {
  centre: string;
  district: string;
  shift: number;
  seats: { B: number; G: number; S: number; U: number };
}

export interface Seat {
  centre: string;
  district: string;
  shift: number;
  type: 'B' | 'G' | 'S' | 'U';
  seatNo: number;
  ground: boolean;
  scribe: boolean;
  taken: boolean;
}

export const fits = (p: { needsGroundFloor: boolean; needsScribe: boolean }, s: { ground: boolean; scribe: boolean }) =>
  (!p.needsGroundFloor || s.ground) && (!p.needsScribe || s.scribe);

export function buildSeats(rooms: readonly Room[]): Seat[] {
  const seats: Seat[] = [];
  for (const room of rooms) {
    let seatNo = 0;
    for (const type of ['B', 'G', 'S', 'U'] as const) {
      for (let i = 0; i < room.seats[type]; i += 1) {
        seats.push({
          centre: room.centre,
          district: room.district,
          shift: room.shift,
          type,
          seatNo: ++seatNo,
          ground: type === 'B' || type === 'G',
          scribe: type === 'B' || type === 'S',
          taken: false,
        });
      }
    }
  }
  return seats;
}

/** Exhaustive search: is there any way to give all `people` distinct suitable free seats? */
export function canSeatEveryone(people: readonly Person[], seats: readonly Seat[]): boolean {
  const failed = new Set<string>();
  const counts = new Map<string, { ground: boolean; scribe: boolean; left: number }>();
  for (const seat of seats) {
    if (seat.taken) continue;
    const entry = counts.get(seat.type) ?? { ground: seat.ground, scribe: seat.scribe, left: 0 };
    entry.left += 1;
    counts.set(seat.type, entry);
  }
  const kinds = [...counts.values()];
  const search = (index: number): boolean => {
    if (index === people.length) return true;
    const key = `${index}:${kinds.map((k) => k.left).join(',')}`;
    if (failed.has(key)) return false;
    for (const kind of kinds) {
      if (kind.left === 0 || !fits(people[index]!, kind)) continue;
      kind.left -= 1;
      const ok = search(index + 1);
      kind.left += 1;
      if (ok) return true;
    }
    failed.add(key);
    return false;
  };
  return search(0);
}

export function referenceAllocate(
  people: readonly Person[],
  rooms: readonly Room[],
  policy: 'balanced' | 'in-order',
) {
  const seats = buildSeats(rooms);
  const order = [...people].sort((a, b) => a.appliedAt - b.appliedAt || (a.applicantId < b.applicantId ? -1 : 1));
  if (!canSeatEveryone(order, seats)) return { status: 'blocked' as const };

  const typeOrder = (p: Person) => {
    if (p.needsGroundFloor && p.needsScribe) return ['B'];
    if (p.needsGroundFloor) return ['G', 'B'];
    if (p.needsScribe) return ['S', 'B'];
    return ['U', 'G', 'S', 'B'];
  };
  const ratio = (match: (s: Seat) => boolean) => {
    const all = seats.filter(match);
    return all.filter((s) => s.taken).length / all.length;
  };
  const placed = new Set<string>();
  const refused = new Set<string>();
  const result: object[] = [];
  const districts = [...new Set(rooms.map((r) => r.district))].sort();

  for (let round = 0; round < 4; round += 1) {
    for (const person of order) {
      if (placed.has(person.applicantId)) continue;
      const wanted = round < 3 ? [person.preferences[round]!] : districts;
      search: for (const district of wanted) {
        for (const type of typeOrder(person)) {
          const open = seats.filter((s) => !s.taken && s.district === district && s.type === type);
          if (open.length === 0) continue;
          const others = order.filter((o) => o !== person && !placed.has(o.applicantId));
          open[0]!.taken = true;
          const safe = canSeatEveryone(others, seats);
          open[0]!.taken = false;
          if (!safe) {
            refused.add(person.applicantId);
            continue;
          }
          open.sort(
            (a, b) =>
              (policy === 'balanced'
                ? ratio((s) => s.shift === a.shift) - ratio((s) => s.shift === b.shift)
                : 0) ||
              a.shift - b.shift ||
              ratio((s) => s.shift === a.shift && s.centre === a.centre) -
                ratio((s) => s.shift === b.shift && s.centre === b.centre) ||
              (a.centre < b.centre ? -1 : a.centre > b.centre ? 1 : 0) ||
              a.seatNo - b.seatNo,
          );
          const seat = open[0]!;
          seat.taken = true;
          placed.add(person.applicantId);
          result.push({
            applicantId: person.applicantId,
            centre: seat.centre,
            shift: seat.shift,
            seatType: seat.type,
            seatNo: seat.seatNo,
            preferenceRank: round + 1,
            refused: refused.has(person.applicantId),
          });
          break search;
        }
      }
    }
  }
  return { status: 'allocated' as const, assignments: result };
}
