import "server-only";
import type { Queryable } from "../auth/session";
import { GameSchema, IdSchema, type Game } from "../../contracts/common";
import { readHoldings } from "../sharing/service";
import { inventoryCsv, decklist } from "./format";
export class ExportService {
  constructor(private readonly db: Queryable, private readonly actor: { user_id: string; session_id: string } | null) {}
  private holdings(subjectId?: string) {
    if (subjectId) return readHoldings(this.db, { subject_id: IdSchema.parse(subjectId) });
    if (!this.actor) throw new Error("FORBIDDEN");
    return readHoldings(this.db, this.actor);
  }
  async csv(subjectId?: string): Promise<string> { return inventoryCsv(await this.holdings(subjectId)); }
  async decklist(game: Game, subjectId?: string) { return decklist(await this.holdings(subjectId), GameSchema.parse(game)); }
}
