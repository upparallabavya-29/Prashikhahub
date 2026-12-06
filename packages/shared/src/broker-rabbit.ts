import amqp from 'amqplib';
import type { Broker, Handler } from './broker';
import { envelopeSchema, PoisonMessageError, type Envelope } from './events';
import type { Logger } from './logger';
import { queues, type QueueName, type QueueSpec } from './topology';
import { withTrace } from './trace';

const EXCHANGE = 'parikshahub.events';
const retryQueue = (queue: string, delayMs: number) => `${queue}.retry.${delayMs}`;
const deadQueue = (queue: string) => `${queue}.dead`;

export async function connectRabbit(url: string, log: Logger): Promise<Broker> {
  const connection = await amqp.connect(url, { heartbeat: 120 });
  let closing = false;
  connection.on('error', (error) => log.error({ error }, 'broker connection error'));
  connection.on('close', () => {
    // Exit and let the container runtime restart us; unacked messages are redelivered.
    if (!closing) {
      log.fatal('broker connection lost');
      process.exit(1);
    }
  });

  const publisher = await connection.createConfirmChannel();
  await declareTopology(publisher);

  const send = (exchange: string, key: string, body: Buffer, headers: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      publisher.publish(
        exchange,
        key,
        body,
        { persistent: true, contentType: 'application/json', headers },
        (error) => (error ? reject(error) : resolve()),
      );
    });

  return {
    async publish(envelope: Envelope) {
      await send(EXCHANGE, envelope.type, Buffer.from(JSON.stringify(envelope)), {});
    },

    async consume(queue: QueueName, handler: Handler) {
      const spec: QueueSpec = queues[queue];
      const channel = await connection.createChannel();
      await channel.prefetch(spec.prefetch);
      await channel.consume(queue, async (message) => {
        if (!message) return;
        const attempt = Number(message.properties.headers?.['x-attempt'] ?? 0);
        try {
          const envelope = parseEnvelope(message.content);
          await withTrace(envelope.traceId, () => handler(envelope));
          channel.ack(message);
        } catch (error) {
          const delay = error instanceof PoisonMessageError ? undefined : spec.retryDelaysMs[attempt];
          const target = delay === undefined ? deadQueue(queue) : retryQueue(queue, delay);
          const reason = error instanceof Error ? error.message : String(error);
          log[delay === undefined ? 'error' : 'warn']({ queue, attempt, target, reason }, 'message failed');
          // Copy first, acknowledge second: a crash in between duplicates, never loses.
          await send('', target, message.content, { 'x-attempt': attempt + 1, 'x-error': reason.slice(0, 500) });
          channel.ack(message);
        }
      });
    },

    async close() {
      closing = true;
      await connection.close();
    },
  };
}

function parseEnvelope(content: Buffer): Envelope {
  try {
    return envelopeSchema.parse(JSON.parse(content.toString('utf8')));
  } catch (error) {
    throw new PoisonMessageError(`Unreadable message: ${(error as Error).message}`);
  }
}

async function declareTopology(channel: amqp.ConfirmChannel) {
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
  for (const [name, spec] of Object.entries(queues) as [string, QueueSpec][]) {
    await channel.assertQueue(name, { durable: true });
    await channel.assertQueue(deadQueue(name), { durable: true });
    for (const delay of spec.retryDelaysMs) {
      // Messages wait here, then expire back into the main queue.
      await channel.assertQueue(retryQueue(name, delay), {
        durable: true,
        messageTtl: delay,
        deadLetterExchange: '',
        deadLetterRoutingKey: name,
      });
    }
    for (const type of spec.types) await channel.bindQueue(name, EXCHANGE, type);
  }
}
