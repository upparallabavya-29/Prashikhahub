/** Reads RabbitMQ's management API, for the one scenario that needs to know how many messages were set aside. */
export function rabbitDeadLetters(): () => Promise<number | undefined> {
  const base = process.env.RABBIT_MGMT_URL;
  if (!base) return async () => undefined;
  const user = process.env.RABBIT_USER ?? 'parikshahub';
  const password = process.env.RABBITMQ_PASSWORD ?? 'local-demo-rabbit';
  return async () => {
    try {
      const response = await fetch(`${base}/api/queues/%2F`, { headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` } });
      if (!response.ok) return undefined;
      const queues = (await response.json()) as { name: string; messages?: number }[];
      return queues.filter((q) => q.name.endsWith('.dead')).reduce((sum, q) => sum + (q.messages ?? 0), 0);
    } catch {
      return undefined;
    }
  };
}
