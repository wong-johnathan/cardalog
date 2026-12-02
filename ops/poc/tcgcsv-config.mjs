// Operator-only configuration. Runtime processes consult the database approval
// rows, not environment switches. The reference identifies documented private
// use permission; do not put permission documents or secrets in this field.
export const tcgcsvGames = Object.freeze(['MTG','POKEMON','LORCANA','RIFTBOUND']);

export function parseTcgcsvConfig(env) {
  const rawGames=env.TCGCSV_ENABLED_GAMES??'';
  const approvalRef=env.TCGCSV_APPROVAL_REFERENCE??'';
  const games=rawGames===''?[]:rawGames.split(',');
  if(games.some(game=>!tcgcsvGames.includes(game)) || new Set(games).size!==games.length) {
    throw new Error('INVALID_TCGCSV_ENABLED_GAMES');
  }
  if(approvalRef!=='' && !/^[A-Za-z0-9][A-Za-z0-9 .:;_/@()+,-]{0,399}$/.test(approvalRef)) {
    // Safe, single-line dotenv and Compose value; never echoes the reference.
    throw new Error('INVALID_TCGCSV_APPROVAL_REFERENCE');
  }
  if(games.length && !approvalRef) throw new Error('TCGCSV_APPROVAL_REFERENCE_REQUIRED');
  if(games.length && env.POC_DEMO_CATALOGUE!==undefined && env.POC_DEMO_CATALOGUE!=='false') {
    throw new Error('TCGCSV_AND_DEMO_MODES_MUTUALLY_EXCLUSIVE');
  }
  return { games, approvalRef };
}
