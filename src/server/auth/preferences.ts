import "server-only";
import type { Queryable } from "./session";
import type { Preferences } from "../../contracts/auth";
import type { Game } from "../../contracts/common";

// Account preferences read (preferred game + sharing toggles). Owned by B2;
// the actor is always the account owner. PreferredGame.game_code and
// ShareSetting columns are the single source of truth. The write path is a
// guarded PREFERENCES recipe driven by AuthService.updatePreferences (one
// dedicated connection through enter_user_v1 -> prepare_user_v1 -> receipt ->
// seal_user_v1), not a raw UPDATE here.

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
