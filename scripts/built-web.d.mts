export type BuiltWebDiagnostic = {
  port: number; build_sha256: string | null; resources: Record<string, string>; pid: number | null;
  spawned: boolean; spawn_error: string | null; exit_code: number | null; signal: string | null;
  last_status: number | null; transport: string | null; probes: number;
  child_output_seen: boolean; child_categories: string[];
};
export function withBuiltWeb<T>(action: (env: NodeJS.ProcessEnv) => Promise<T>, env?: NodeJS.ProcessEnv, options?: { binary?: string; args?: string[]; timeoutMs?: number; sameOriginMutations?: boolean; onDiagnostic?: (diagnostic: BuiltWebDiagnostic) => void | Promise<void> }): Promise<T>;
