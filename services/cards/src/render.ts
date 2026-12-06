import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import qrcode from 'qrcode-generator';
import { pngProblem } from '../../../packages/shared/src/png';
import { qrToken } from '../../../packages/shared/src/qr';

export interface CardInput {
  applicantId: string;
  fullName: string;
  dateOfBirth: string;
  centre: string;
  shift: number;
  seatNo: number;
  photo: Uint8Array;
  version: number;
}

export const SHIFT_TIMES: Record<number, string> = { 1: 'Day 1, 09:00', 2: 'Day 1, 14:00', 3: 'Day 2, 09:00' };

/** What decides whether a card needs to be made again. */
export function inputHashOf(s: {
  fullName: string | null;
  dateOfBirth: string | null;
  photoVersion: number;
  photoKey: string | null;
  centre: string | null;
  shift: number | null;
  seatNo: number | null;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([s.fullName, s.dateOfBirth, s.photoVersion, s.photoKey, s.centre, s.shift, s.seatNo]))
    .digest('hex');
}

/**
 * Makes the PDF. The bytes depend only on the input: the document carries no clock, so
 * making the same card twice, for example after a crash, gives identical bytes.
 */
export async function renderCard(input: CardInput, qrSecret: string): Promise<Uint8Array> {
  const problem = pngProblem(input.photo);
  if (problem) throw new Error(`photo for ${input.applicantId} is damaged: ${problem}`);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Admit card ${input.applicantId} v${input.version}`);
  pdf.setProducer('ParikshaHub');
  pdf.setCreator('ParikshaHub');
  pdf.setCreationDate(new Date(0));
  pdf.setModificationDate(new Date(0));
  const page = pdf.addPage([420, 300]);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const photo = await pdf.embedPng(input.photo);

  page.drawRectangle({ x: 8, y: 8, width: 404, height: 284, borderColor: rgb(0.1, 0.2, 0.4), borderWidth: 1.5 });
  page.drawText('Saptagiri State Recruitment Board', { x: 24, y: 266, size: 13, font: bold, color: rgb(0.1, 0.2, 0.4) });
  page.drawText('ADMIT CARD', { x: 24, y: 248, size: 10, font: regular });
  const rows: [string, string][] = [
    ['Name', input.fullName],
    ['Candidate ID', input.applicantId],
    ['Date of birth', input.dateOfBirth],
    ['Centre', input.centre],
    ['Shift', `${input.shift} (${SHIFT_TIMES[input.shift] ?? ''})`],
    ['Seat', String(input.seatNo)],
  ];
  rows.forEach(([label, value], i) => {
    page.drawText(`${label}:`, { x: 24, y: 218 - i * 24, size: 9, font: regular, color: rgb(0.35, 0.35, 0.35) });
    page.drawText(value, { x: 100, y: 218 - i * 24, size: 11, font: bold });
  });
  page.drawImage(photo, { x: 310, y: 170, width: 84, height: 105 });

  const code = qrcode(0, 'M');
  code.addData(qrToken(input.applicantId, input.version, qrSecret));
  code.make();
  const modules = code.getModuleCount();
  const cell = 2.6;
  const qrX = 310;
  const qrY = 24;
  for (let r = 0; r < modules; r += 1) {
    for (let c = 0; c < modules; c += 1) {
      if (code.isDark(r, c)) page.drawRectangle({ x: qrX + c * cell, y: qrY + (modules - 1 - r) * cell, width: cell, height: cell, color: rgb(0, 0, 0) });
    }
  }
  page.drawText(`Card version ${input.version}`, { x: 24, y: 40, size: 8, font: regular, color: rgb(0.35, 0.35, 0.35) });
  page.drawText('Scan the code to check this card is current. Replaced cards are not valid.', { x: 24, y: 26, size: 7, font: regular, color: rgb(0.35, 0.35, 0.35) });
  return pdf.save({ useObjectStreams: false });
}
