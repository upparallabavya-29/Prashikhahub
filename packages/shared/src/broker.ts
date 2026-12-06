import type { Envelope } from './events';
import type { QueueName } from './topology';

export type Handler = (envelope: Envelope) => Promise<void>;

export interface Broker {
  /** Resolves only once the broker has taken responsibility for the message. */
  publish(envelope: Envelope): Promise<void>;
  consume(queue: QueueName, handler: Handler): Promise<void>;
  close(): Promise<void>;
}
