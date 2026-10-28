import { createRoot } from "react-dom/client";
import { MoversTable } from "../../../src/components/insights/MoversTable";
import { SetCompletion } from "../../../src/components/insights/SetCompletion";
import { PriceHistory } from "../../../src/components/insights/PriceHistory";
import { AnalysisPanel } from "../../../src/components/insights/AnalysisPanel";
import { OwnerSetCompletion } from "../../../src/components/insights/OwnerSetCompletion";
import { historyResponse, moversResponse, setResponse, allPublicCards } from "./fixtures";

function Harness() {
  const movers = moversResponse();
  const set = setResponse();
  const history = historyResponse();
  const byId = Object.fromEntries(allPublicCards.map((card) => [card.id, { name: card.name, game: card.game }]));
  return (
    <main id="main">
      <h1>Insights fixture</h1>
      <section aria-label="Movers">
        <h2>Movers</h2>
        <MoversTable rows={movers.rows} excluded={movers.excluded} byId={byId} from={movers.from} to={movers.to} rounding={movers.rounding} />
      </section>
      <section aria-label="Set completion">
        <h2>Set completion</h2>
        <SetCompletion completion={set.completion} targets={set.targets} />
        <OwnerSetCompletion identity={set.identity} mode="PRINTINGS" includePromos={false} />
      </section>
      <section aria-label="Price history">
        <h2>Price history</h2>
        <PriceHistory variantId={history.variant_id} days={history.days} />
      </section>
      <section aria-label="Analysis">
        <h2>Analysis</h2>
        <AnalysisPanel game="MTG" name="Demo MTG Scholar" />
      </section>
    </main>
  );
}

declare global {
  interface Window {
    unmountInsights: () => void;
  }
}

const root = createRoot(document.getElementById("fixture")!);
window.unmountInsights = () => root.unmount();
root.render(<Harness />);
