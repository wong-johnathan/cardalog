export type TcgcsvGame = 'MTG' | 'POKEMON' | 'LORCANA' | 'RIFTBOUND';
export const tcgcsvGames: readonly TcgcsvGame[];
export function parseTcgcsvConfig(env: Readonly<Record<string, string | undefined>>): {
  games: TcgcsvGame[];
  approvalRef: string;
};
