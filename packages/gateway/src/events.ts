export interface GatewayEvent {
  at: number;
  event: string;
  detail: string;
}

export class EventLog {
  private readonly events: GatewayEvent[] = [];
  private readonly limit: number;

  constructor(limit = 500) {
    this.limit = limit;
  }

  push(at: number, event: string, detail: string): void {
    this.events.push({ at, event, detail });
    if (this.events.length > this.limit) {
      this.events.splice(0, this.events.length - this.limit);
    }
  }

  list(): GatewayEvent[] {
    return [...this.events];
  }
}

export function shortId(value: string): string {
  return value.slice(0, 8);
}
