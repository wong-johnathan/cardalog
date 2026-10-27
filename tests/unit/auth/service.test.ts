import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { AuthService } from "../../../src/server/auth/service";
import { PasswordAuthDisabledError } from "../../../src/server/auth/errors";
import type { AuthenticatedSubject, TransactionalQueryable } from "../../../src/server/auth/session";

function mockDb() {
  const query = vi.fn(async () => ({ rows: [] as Record<string, unknown>[], rowCount: 0 }));
  const transaction = vi.fn(async (fn: (q: unknown) => Promise<unknown>) => fn({ query }));
  return { query, transaction } as unknown as TransactionalQueryable;
}

const SUBJECT: AuthenticatedSubject = {
  user_id: "uid",
  session_id: "sid",
  display_name: "A",
  operator: false,
  email_verified: false,
  has_password: true,
  google_linked: false,
};

describe("AuthService password-disable is enforced centrally", () => {
  it("register/login/reset/change reject with 403 and ZERO db calls when disabled", async () => {
    const db = mockDb();
    const service = new AuthService({ db, config: { enabled: false } });

    await expect(
      service.register({ provider: "password", email: "a@example.com", password: "password123", display_name: "A" }, { command: "auth.register.v1", idempotencyKey: "k" }),
    ).rejects.toBeInstanceOf(PasswordAuthDisabledError);

    await expect(service.login("a@example.com", "password123")).rejects.toBeInstanceOf(PasswordAuthDisabledError);
    await expect(service.resetRequest("a@example.com")).rejects.toBeInstanceOf(PasswordAuthDisabledError);
    await expect(service.resetConfirm("token", "newpassword123")).rejects.toBeInstanceOf(PasswordAuthDisabledError);
    await expect(service.changePassword(SUBJECT, "old", "newpassword123")).rejects.toBeInstanceOf(PasswordAuthDisabledError);

    expect(db.query).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("google registration is NOT gated by the password switch", async () => {
    const db = mockDb();
    const service = new AuthService({ db, config: { enabled: false } });
    // registerUser will drive the guarded recipe; the switch must not pre-empt it.
    await expect(
      service.register({ provider: "google", google_sub: "opaque-sub", display_name: "G" }, { command: "auth.register.v1", idempotencyKey: "k" }),
    ).rejects.not.toBeInstanceOf(PasswordAuthDisabledError);
  });

  it("email verification is ALSO gated by the password switch", async () => {
    const db = mockDb();
    const service = new AuthService({ db, config: { enabled: false } });
    await expect(service.verifyEmail("token")).rejects.toBeInstanceOf(PasswordAuthDisabledError);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("session reports anonymous + password_auth_enabled when enabled and no token", async () => {
    const db = mockDb();
    const service = new AuthService({ db, config: { enabled: true } });
    await expect(service.session(null)).resolves.toEqual({ authenticated: false, password_auth_enabled: true });
  });

  it("login fails with generic UNAUTHENTICATED for missing/disabled/bad-password accounts", async () => {
    const db = mockDb();
    (db.query as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const service = new AuthService({ db, config: { enabled: true } });
    await expect(service.login("missing@example.com", "password123")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
});
