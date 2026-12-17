export interface TimerHandle {
  cancel(): void;
}

export interface Clock {
  wall_now_ms(): number;
  mono_now_ms(): number;
  setTimeout(callback: () => void, delay_ms: number): TimerHandle;
}

export type IdPrefix =
  | 's'
  | 'ep'
  | 'ls'
  | 'case'
  | 'art'
  | 'req'
  | 'preview'
  | 'sub'
  | 'case-run'
  | 'casedef'
  // AutoTest 真实任务与计划需要持久化稳定 ID，复用注入的 IdPort 而不是本地计数器。
  | 'task'
  | 'sched';
export interface IdPort {
  next(prefix: IdPrefix): string;
}

export type LogFields = Record<string, string | number | boolean | null | undefined>;
export interface LoggerPort {
  log(level: 'debug' | 'info' | 'warn' | 'error', event: string, fields: LogFields): void;
}

export interface SecretsPort {
  get(ref: string): Promise<string | null>;
  has(ref: string): Promise<boolean>;
}

export interface WorkspacePort {
  getWorkspaceRoot(): Promise<string | null>;
  getDataDir(): Promise<string>;
  resolveEvidenceRoot(configured: string | null): Promise<string>;
}

export interface ProcessHandle {
  readonly pid: number;
  readonly owned: true;
  killTree(signal?: 'SIGTERM' | 'SIGKILL'): Promise<void>;
  waitExit(timeout_ms: number): Promise<{ exited: boolean; code: number | null; signal: string | null }>;
  readonly stdout?: AsyncIterable<Uint8Array> | undefined;
  readonly stderr?: AsyncIterable<Uint8Array> | undefined;
  /** Collects bounded output; implementations stop retaining after max_bytes. */
  collect?(maxBytes?: number): Promise<{
    stdout: string;
    stderr: string;
    stdout_bytes: number;
    stderr_bytes: number;
    truncated: boolean;
  }>;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface ProcessPort {
  spawnOwned(spec: {
    command: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: 'ignore' | 'pipe';
    stdout?: 'pipe' | 'ignore';
    stderr?: 'pipe' | 'ignore';
  }): Promise<ProcessHandle>;
  httpFetch(req: {
    url: string;
    method: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
    signal: AbortSignal;
    timeout_ms: number;
  }): Promise<HttpResponse>;
}

export interface HostPorts {
  clock: Clock;
  ids: IdPort;
  logger: LoggerPort;
  secrets: SecretsPort;
  workspace: WorkspacePort;
  process: ProcessPort;
}
