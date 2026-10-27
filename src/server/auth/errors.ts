import "server-only";

// Typed auth errors surfaced as safe error codes. Messages are generic and
// redaction-safe; no credential/identity detail is ever embedded.

export class AuthError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message?: string) {
    super(message ?? code);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

export class PasswordAuthDisabledError extends AuthError {
  constructor() {
    super("FORBIDDEN", 403, "Password authentication is disabled for this deployment");
    this.name = "PasswordAuthDisabledError";
  }
}

export class InvalidCredentialsError extends AuthError {
  constructor() {
    super("UNAUTHENTICATED", 401, "Invalid credentials");
    this.name = "InvalidCredentialsError";
  }
}

export class EmailTakenError extends AuthError {
  constructor() {
    super("CONFLICT", 409, "An account with this email already exists");
    this.name = "EmailTakenError";
  }
}

export class GoogleSubjectTakenError extends AuthError {
  constructor() {
    super("CONFLICT", 409, "An account with this Google identity already exists");
    this.name = "GoogleSubjectTakenError";
  }
}
