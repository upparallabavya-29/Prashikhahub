/**
 * How fast one process renders admit cards (CPU only: no database, no object storage).
 *   npx tsx tools/bench-cards.ts [count]
 */
import { makePng } from '../packages/shared/src/png';
import { renderCard } from '../services/cards/src/render';

const count = Number(process.argv[2] ?? 300);
const photo = makePng(160, 200, (x, y) => [(x * 3) & 255, (y * 2) & 255, (x + y) & 255]);
let bytes = 0;
const started = performance.now();
for (let i = 0; i < count; i += 1) {
  const pdf = await renderCard({ applicantId: `A-${i}`, fullName: `Candidate ${i}`, dateOfBirth: '2000-01-01', centre: 'C001', shift: (i % 3) + 1, seatNo: i, photo, version: 1 }, 'bench-secret');
  bytes += pdf.length;
}
const seconds = (performance.now() - started) / 1000;
console.log(JSON.stringify({ cards: count, seconds: Math.round(seconds * 100) / 100, cardsPerSecond: Math.round(count / seconds), averagePdfBytes: Math.round(bytes / count), memoryMB: Math.round(process.memoryUsage().rss / 1048576) }));
