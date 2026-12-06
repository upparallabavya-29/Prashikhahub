import type { EventType } from './events';

export interface QueueSpec {
  /** Event types routed to this queue. */
  types: EventType[];
  /** Unacknowledged messages per consumer: this is the back-pressure limit. */
  prefetch: number;
  /** Delay before each retry; after the last one the message is dead-lettered. */
  retryDelaysMs: number[];
}

/**
 * All queues in the platform. Every process declares all of them before it
 * publishes, so an event can never be routed nowhere because its consumer has
 * not started yet.
 *
 * Priority lanes are separate queues with separate consumers: a reissued admit
 * card never waits behind the bulk run, because it is not in the same queue.
 */
export const queues = {
  'exam.eligibility': {
    types: ['applicants.eligible'],
    prefetch: 4,
    retryDelaysMs: [1_000, 5_000, 30_000, 120_000],
  },
  'exam.allocation': {
    types: ['allocation.requested'],
    prefetch: 1,
    retryDelaysMs: [5_000, 30_000, 120_000],
  },
  'cards.subjects': {
    types: ['applicants.eligible', 'allocation.seats', 'applicant.photo-updated'],
    prefetch: 4,
    retryDelaysMs: [1_000, 5_000, 30_000, 120_000],
  },
  'cards.render.bulk': {
    types: ['cards.render-bulk'],
    prefetch: 1,
    retryDelaysMs: [2_000, 10_000, 60_000],
  },
  'cards.render.urgent': {
    types: ['cards.render-urgent'],
    prefetch: 4,
    retryDelaysMs: [500, 2_000, 10_000],
  },
  'evaluation.subjects': {
    types: ['applicants.eligible', 'allocation.seats', 'attendance.recorded'],
    prefetch: 4,
    retryDelaysMs: [1_000, 5_000, 30_000, 120_000],
  },
  'evaluation.ingest': {
    types: ['scans.batch-uploaded'],
    prefetch: 2,
    retryDelaysMs: [2_000, 10_000, 60_000],
  },
  'evaluation.scoring': {
    types: ['scoring.requested'],
    prefetch: 2,
    retryDelaysMs: [2_000, 10_000, 60_000],
  },
  'public.cards': {
    types: ['admitcards.ready', 'admitcard.invalidated'],
    prefetch: 8,
    retryDelaysMs: [1_000, 5_000, 30_000, 120_000],
  },
  'public.results': {
    types: ['results.revision-published'],
    prefetch: 4,
    retryDelaysMs: [1_000, 5_000, 30_000, 120_000],
  },
  'notifications.seats': {
    types: ['allocation.centre-cancelled'],
    prefetch: 4,
    retryDelaysMs: [1_000, 5_000, 30_000, 120_000],
  },
  'notifications.results': {
    types: ['results.revision-published'],
    prefetch: 4,
    retryDelaysMs: [1_000, 5_000, 30_000, 120_000],
  },
} satisfies Record<string, QueueSpec>;

export type QueueName = keyof typeof queues;
