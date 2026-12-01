export class QaError extends Error {
  constructor(
    readonly code: 'driver_missing' | 'agent_failed' | 'timeout',
    message: string,
  ) {
    super(message);
    this.name = 'QaError';
  }
}
