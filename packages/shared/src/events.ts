import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { currentTraceId } from './trace';

/**
 * Every message on the broker uses this envelope. Payload schemas strip unknown
 * fields, so an older consumer tolerates a producer that has added fields.
 * A breaking change needs a new `version` and a new schema entry; consumers
 * accept every version listed here, so old and new producers can run side by side.
 */
export const envelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  occurredAt: z.iso.datetime(),
  producer: z.string().min(1),
  traceId: z.string().min(1),
  payload: z.unknown(),
});

export type Envelope = z.infer<typeof envelopeSchema>;

const district = z.string().regex(/^D\d{2}$/);
const shift = z.number().int().min(1).max(3);

export const eligibleApplicantSchema = z.object({
  applicantId: z.string().min(1),
  appliedAt: z.number().int().nonnegative(),
  preferences: z.tuple([district, district, district]),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
});

export type EligibleApplicant = z.infer<typeof eligibleApplicantSchema>;

/** Version 2 adds the profile that cards and evaluation need. */
export const eligibleApplicantV2Schema = eligibleApplicantSchema.extend({
  fullName: z.string().min(1),
  dateOfBirth: z.iso.date(),
  photoVersion: z.number().int().positive(),
});

export const seatSchema = z.object({
  applicantId: z.string().min(1),
  centre: z.string().min(1),
  shift,
  seatNo: z.number().int().positive(),
});

export const cardReadySchema = z.object({
  applicantId: z.string().min(1),
  version: z.number().int().positive(),
  objectKey: z.string().min(1),
  centre: z.string().min(1),
  shift,
  /** For the public QR check: initials only, never the full name. */
  maskedName: z.string().min(1),
});

export const publishedResultSchema = z.object({
  applicantId: z.string().min(1),
  dateOfBirth: z.iso.date(),
  shift,
  rawQuarters: z.number().int(),
  normalised: z.number(),
  rank: z.number().int().positive(),
  correct: z.number().int().nonnegative(),
  wrong: z.number().int().nonnegative(),
  blank: z.number().int().nonnegative(),
  releaseId: z.number().int().positive(),
  explanation: z.unknown().optional(),
});

export const eventSchemas = {
  'applicants.eligible': {
    1: z.object({ applicants: z.array(eligibleApplicantSchema).min(1).max(2000) }),
    2: z.object({ applicants: z.array(eligibleApplicantV2Schema).min(1).max(2000) }),
  },
  'applicant.photo-updated': {
    1: z.object({ applicantId: z.string().min(1), photoVersion: z.number().int().positive(), photoKey: z.string().min(1) }),
  },
  'allocation.requested': {
    1: z.object({ runId: z.uuid() }),
  },
  'allocation.published': {
    1: z.object({
      runId: z.uuid(),
      outputHash: z.string().length(64),
      applicantCount: z.number().int().nonnegative(),
    }),
  },
  'allocation.seats': {
    1: z.object({ runId: z.uuid(), runSeq: z.number().int().positive(), seats: z.array(seatSchema).min(1).max(2000) }),
  },
  /** A centre was cancelled: only the candidates who had to move, each with where they were and where they are now. */
  'allocation.centre-cancelled': {
    1: z.object({
      runId: z.uuid(),
      runSeq: z.number().int().positive(),
      centre: z.string().min(1),
      reason: z.string().min(1),
      moves: z
        .array(
          z.object({
            applicantId: z.string().min(1),
            fromCentre: z.string().min(1),
            fromShift: shift,
            toCentre: z.string().min(1),
            toShift: shift,
            seatNo: z.number().int().positive(),
          }),
        )
        .min(1)
        .max(1000),
    }),
  },
  /**
   * What the Exam service now believes about candidates' attendance, as the mark that won (the one made last), never
   * in the order the centre happened to deliver them. Consumers keep the newest `markedAt` they have seen.
   */
  'attendance.recorded': {
    1: z.object({
      records: z
        .array(z.object({ applicantId: z.string().min(1), status: z.enum(['present', 'absent']), markedAt: z.iso.datetime() }))
        .min(1)
        .max(1000),
    }),
  },
  'cards.render-bulk': {
    1: z.object({ fromOrdinal: z.number().int().nonnegative(), toOrdinal: z.number().int().positive() }),
  },
  'cards.render-urgent': {
    1: z.object({ applicantId: z.string().min(1) }),
  },
  'admitcards.ready': {
    1: z.object({ cards: z.array(cardReadySchema).min(1).max(500) }),
  },
  'admitcard.invalidated': {
    1: z.object({ applicantId: z.string().min(1), version: z.number().int().positive(), reason: z.string().min(1) }),
  },
  'scans.batch-uploaded': {
    1: z.object({ batchId: z.string().min(1) }),
  },
  'scoring.requested': {
    1: z.object({ releaseId: z.number().int().positive(), fromOrdinal: z.number().int().nonnegative(), toOrdinal: z.number().int().positive() }),
  },
  'results.revision-published': {
    1: z.object({
      revision: z.number().int().positive(),
      publishAt: z.iso.datetime(),
      reason: z.string().min(1),
      /** Number of results in the whole revision: readers go live only once they hold all of them. */
      total: z.number().int().positive(),
      results: z.array(publishedResultSchema).min(1).max(500),
    }),
  },
} as const;

export type EventType = keyof typeof eventSchemas;
type SchemaOf<T extends EventType> = (typeof eventSchemas)[T][keyof (typeof eventSchemas)[T]];
export type EventPayload<T extends EventType> = z.infer<SchemaOf<T>>;

const latest = (type: EventType) => Math.max(...Object.keys(eventSchemas[type]).map(Number));

export function createEvent<T extends EventType>(
  producer: string,
  type: T,
  payload: EventPayload<T>,
  traceId: string = currentTraceId(),
  version: number = latest(type),
): Envelope {
  return {
    id: randomUUID(),
    type,
    version,
    occurredAt: new Date().toISOString(),
    producer,
    traceId,
    payload,
  };
}

/** A message that can never be processed; it goes straight to the dead-letter queue. */
export class PoisonMessageError extends Error {
  override name = 'PoisonMessageError';
}

export function parsePayload<T extends EventType>(type: T, envelope: Envelope): EventPayload<T> {
  if (envelope.type !== type) {
    throw new PoisonMessageError(`Expected ${type}, received ${envelope.type}`);
  }
  const versions = eventSchemas[type] as Record<number, z.ZodType>;
  const schema = versions[envelope.version];
  if (!schema) throw new PoisonMessageError(`Unsupported ${type} version ${envelope.version}`);
  const result = schema.safeParse(envelope.payload);
  if (!result.success) {
    throw new PoisonMessageError(`Invalid ${type} payload: ${result.error.message}`);
  }
  return result.data as EventPayload<T>;
}
