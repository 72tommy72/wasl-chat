export type DownReason = 'timeout' | 'unavailable';

export type DependencyHealth =
  { status: 'up'; latencyMs: number } | { status: 'down'; latencyMs: number; reason: DownReason };

export interface Liveness {
  status: 'up';
  uptimeSeconds: number;
  timestamp: string;
}

/**
 * - `up`: every dependency is reachable.
 * - `degraded`: PostgreSQL is up but Redis is not. The API still serves requests (Redis-backed
 *   features degrade), so this answers 200 and should raise an alert rather than drain traffic.
 * - `down`: PostgreSQL is unreachable; this instance cannot serve requests (503).
 */
export type ReadinessStatus = 'up' | 'degraded' | 'down';

export interface Readiness {
  status: ReadinessStatus;
  checks: {
    database: DependencyHealth;
    redis: DependencyHealth;
  };
}
