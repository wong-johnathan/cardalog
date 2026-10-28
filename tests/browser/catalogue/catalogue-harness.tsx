import { createRoot } from "react-dom/client";
import { CatalogueBrowser } from "../../../src/components/catalogue/CatalogueBrowser";
import { allPublicCards, FIXTURE_NOTICE } from "./fixtures";

function Harness() {
  return (
    <main id="main">
      <h1>Catalogue fixture</h1>
      <CatalogueBrowser
        initialQuery={{ game: "ALL", q: "", sort: "name", page: 1, page_size: 24, facets: {} }}
        initialRows={allPublicCards}
        initialTotal={allPublicCards.length}
        initialMode="fixture"
        initialNotice={FIXTURE_NOTICE}
      />
    </main>
  );
}

declare global {
  interface Window {
    unmountCatalogue: () => void;
  }
}

const root = createRoot(document.getElementById("fixture")!);
window.unmountCatalogue = () => root.unmount();
root.render(<Harness />);
