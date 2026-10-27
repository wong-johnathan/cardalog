import "server-only";
import type { Queryable } from "./session";
import type { Preferences } from "../../contracts/auth";
import type { Game } from "../../contracts/common";

// Account preferences read/write (preferred game + sharing toggles). Owned by
// B2; the actor is always the account owner (object-level self authorization
// enforced by the caller). PreferredGame.game_code and ShareSetting columns are
// the single source of truth.

export async function getPreferences(db: Queryable, userId: string): Promise<Preferences> {
  const gameRows = await db.query(`SELECT game_code FROM "PreferredGame" WHERE user_id = $1`, [userId]);
  const shareRows = await db.query(`SELECT profile_public, inventory_public FROM "ShareSetting" WHERE user_id = $1`, [userId]);
  const gameCode = gameRows.rows[0]?.game_code as Game | null | undefined;
  const share = shareRows.rows[0] as { profile_public: boolean; inventory_public: boolean } | undefined;
  return {
    preferred_game: gameCode ?? null,
    profile_public: share?.profile_public ?? false,
    inventory_public: share?.inventory_public ?? false,
  };
}

// NOTE: in a guarded deployment the PreferredGame/ShareSetting UPDATE writes are
// admitted only by an existing-user preference recipe; without it the
// auth_admit_v1 gate rejects them (fail closed). Reads above are always safe.
export async function updatePreferences(db: Queryable, userId: string, preferences: Preferences): Promise<Preferences> {
  await db.query(`UPDATE "PreferredGame" SET game_code = $1 WHERE user_id = $2`, [preferences.preferred_game, userId]);
  await db.query(
    `UPDATE "ShareSetting" SET profile_public = $1, inventory_public = $2, updated_at = now() WHERE user_id = $3`,
    [preferences.profile_public, preferences.inventory_public, userId],
  );
  return preferences;
}
