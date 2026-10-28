export function validateTestEndpoint(value: string, optIn: string | undefined): URL;
export function withDisposablePostgres<T>(env: NodeJS.ProcessEnv, action: (url: string) => Promise<T>): Promise<T>;
