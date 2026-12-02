import type { FixturePage } from '../server/ingestion/adapter';

// Explicitly opt-in authored synthetic content. No price, image/provider fetch,
// real-card representation or claimed coverage. Preserve the original single
// MTG page byte-for-byte: its cursor and receipt are already persistent.
export const demoPage: FixturePage = {
  synthetic:true,source:'SYNTHETIC:v1',game:'MTG',cursor:'poc-demo-v1',previous_cursor:null,
  observed_at:'2026-01-01T00:00:00Z',snapshot_version:'poc-authored-v1',mapping_version:'synthetic-v1',code_version:'B7-v1',
  rows:[{source_id:'poc-demo-variant',source_card_id:'poc-demo-card',source_printing_id:'poc-demo-printing',
    name:'SYNTHETIC PoC demo card — not provider data',set_code:'POC-DEMO',collector_number:'001',language:'en',finish:'NORMAL',
    is_promo:false,release_date:null,attributes:{},faces:[],rights:'AUTHORED_FIXTURE',price_cents:null}],
};

type DemoGame = 'MTG' | 'POKEMON' | 'RIFTBOUND' | 'LORCANA';
const attributes: Record<DemoGame, FixturePage['rows'][number]['attributes']> = {
  MTG: { rarity:'RARE',type:'CREATURE',color:'BLUE',mana_value:2 },
  POKEMON: { rarity:'RARE',type:'POKEMON',element:'WATER',stage:'BASIC' },
  RIFTBOUND: { rarity:'RARE',type:'UNIT',domain:'MIND',energy:2 },
  LORCANA: { rarity:'RARE',type:'CHARACTER',ink:'SAPPHIRE',inkable:true },
};

function fourGamePage(game: DemoGame): FixturePage {
  const name = `SYNTHETIC ${game} demo card — not provider data`;
  return {
    synthetic:true, source:'SYNTHETIC:v1', game,
    cursor:`poc-four-demo-${game}-v1`,
    previous_cursor:game==='MTG' ? demoPage.cursor : null,
    observed_at:'2026-01-01T00:00:00Z',snapshot_version:'poc-authored-four-v1',
    mapping_version:'synthetic-v1',code_version:'B7-v1',
    // The same opaque source IDs and set code are deliberate across games.
    // Game + source + ID is the identity; game isolation is not a naming trick.
    // NORMAL and FOIL are the only admitted authored fixture finishes today.
    rows:['NORMAL','FOIL'].map(finish => ({
      source_id:`poc-four-demo-variant-${finish}`,
      source_card_id:'poc-four-demo-card',source_printing_id:'poc-four-demo-printing',
      name,set_code:'POC-FOUR-DEMO',collector_number:'001',language:'en',finish,
      is_promo:false,release_date:null,attributes:attributes[game],faces:[{
        name,text:'Authored synthetic fixture; not a real card or game rules text.',
      }],rights:'AUTHORED_FIXTURE',price_cents:null,
    })),
  };
}

export type DemoPartition = Readonly<{ partition: string; pages: readonly FixturePage[] }>;
const singleMtg: DemoPartition = { partition:'SYNTHETIC:v1:MTG', pages:[demoPage] };
const fourGamePlans: readonly DemoPartition[] = (['MTG','POKEMON','RIFTBOUND','LORCANA'] as const).map(game => ({
  partition:`SYNTHETIC:v1:${game}`,
  pages:game==='MTG' ? [demoPage,fourGamePage(game)] : [fourGamePage(game)],
}));

export function demoPartitions(mode: string | undefined): readonly DemoPartition[] {
  switch(mode) {
    case undefined:
    case 'false':
      return [];
    case 'true':
      return [singleMtg];
    case 'four-games':
      return fourGamePlans;
    default:
      throw new Error('INVALID_POC_DEMO_CATALOGUE');
  }
}

// Catalogue reads can also be explicitly opted into the fixture-only mode by
// isolated DB/browser test runners. Neither flag enables actual providers.
export function fixtureCatalogueEnabled(env: Readonly<Record<string,string|undefined>>) {
  return env.CATALOGUE_MODE==='fixture' || env.POC_DEMO_CATALOGUE==='true' || env.POC_DEMO_CATALOGUE==='four-games';
}
