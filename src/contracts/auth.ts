import { z } from "zod";
import { GameSchema, IdSchema } from "./common";

// Browser-safe auth transport only. Authorization, persistence and the
// AUTH_PASSWORD_ENABLED enforcement all live server-side (src/server/auth).
// The client may construct and send these shapes; it can never toggle the
// deployment password switch or grant itself a session.

export const DisplayNameSchema = z.string().min(1).max(256);
export const EmailFieldSchema = z.string().min(3).max(320);
export const PasswordFieldSchema = z.string().min(8).max(1024);
export const CurrentPasswordFieldSchema = z.string().min(1).max(1024);
export const OpaqueTokenFieldSchema = z.string().min(1).max(1024);

export const AuthUserSchema = z.strictObject({
  id: IdSchema,
  display_name: DisplayNameSchema,
  operator: z.boolean(),
  email_verified: z.boolean(),
  has_password: z.boolean(),
  google_linked: z.boolean(),
});
export type AuthUser = Readonly<z.infer<typeof AuthUserSchema>>;

export const AuthenticatedStatusSchema = z.strictObject({
  authenticated: z.literal(true),
  user: AuthUserSchema,
});
export const AnonymousStatusSchema = z.strictObject({
  authenticated: z.literal(false),
  // Read-only disclosure so the UI can hide the password form when disabled.
  // Enforcement stays server-side; this is never a writable client switch.
  password_auth_enabled: z.boolean(),
});
export const SessionStatusSchema = z.discriminatedUnion("authenticated", [
  AuthenticatedStatusSchema,
  AnonymousStatusSchema,
]);
export type SessionStatus = Readonly<z.infer<typeof SessionStatusSchema>>;

export const PreferencesSchema = z.strictObject({
  preferred_game: GameSchema.nullable(),
  profile_public: z.boolean(),
  inventory_public: z.boolean(),
});
export type Preferences = Readonly<z.infer<typeof PreferencesSchema>>;
export const PreferencesUpdateSchema = PreferencesSchema;

export const PasswordRegisterRequestSchema = z.strictObject({
  email: EmailFieldSchema,
  password: PasswordFieldSchema,
  display_name: DisplayNameSchema,
});
export const PasswordLoginRequestSchema = z.strictObject({
  email: EmailFieldSchema,
  password: CurrentPasswordFieldSchema,
});
export const PasswordResetRequestSchema = z.strictObject({
  email: EmailFieldSchema,
});
export const PasswordResetConfirmSchema = z.strictObject({
  token: OpaqueTokenFieldSchema,
  new_password: PasswordFieldSchema,
});
export const PasswordChangeRequestSchema = z.strictObject({
  current_password: CurrentPasswordFieldSchema,
  new_password: PasswordFieldSchema,
});
export const VerifyEmailRequestSchema = z.strictObject({
  token: OpaqueTokenFieldSchema,
});

export const EmailVerificationStateSchema = z.strictObject({
  email_verified: z.boolean(),
});
export type EmailVerificationState = Readonly<z.infer<typeof EmailVerificationStateSchema>>;

// Google OIDC handshake payloads. start returns a state bound to the browser
// session and an authorization URL; callback returns the session status.
export const GoogleStartResponseSchema = z.strictObject({
  authorization_url: z.string().min(1),
  state: z.string().min(1).max(256),
});
export type GoogleStartResponse = Readonly<z.infer<typeof GoogleStartResponseSchema>>;
