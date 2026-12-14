/** Tiny Prometheus-compatible metrics registry (counters and gauges, optional labels). */
export class Metrics {
  private readonly counters = new Map<string, { help: string; values: Map<string, number> }>();
  private readonly gauges = new Map<string, { help: string; read: () => number }>();

  counter(name: string, help: string): (by?: number, labels?: Record<string, string>) => void {
    const entry = { help, values: new Map<string, number>() };
    this.counters.set(name, entry);
    return (by = 1, labels) => {
      const key = labels ? formatLabels(labels) : '';
      entry.values.set(key, (entry.values.get(key) ?? 0) + by);
    };
  }

  gauge(name: string, help: string, read: () => number): void {
    this.gauges.set(name, { help, read });
  }

  value(name: string, labels?: Record<string, string>): number {
    return (
      this.counters.get(name)?.values.get(labels ? formatLabels(labels) : '') ?? this.gauges.get(name)?.read() ?? 0
    );
  }

  render(): string {
    const lines: string[] = [];
    for (const [name, { help, values }] of this.counters) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`);
      if (values.size === 0) lines.push(`${name} 0`);
      for (const [labels, v] of values) lines.push(`${name}${labels} ${v}`);
    }
    for (const [name, { help, read }] of this.gauges) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${read()}`);
    }
    return lines.join('\n') + '\n';
  }
}

function formatLabels(labels: Record<string, string>): string {
  const parts = Object.keys(labels)
    .sort()
    .map((k) => `${k}="${String(labels[k]).replace(/["\\\n]/g, '_')}"`);
  return `{${parts.join(',')}}`;
}
