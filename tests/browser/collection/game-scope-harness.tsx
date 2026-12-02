import { createRoot } from "react-dom/client";
import { CollectionView } from "../../../src/components/collection/CollectionView";

createRoot(document.getElementById("fixture")!).render(
  <main id="main">
    <CollectionView game="LORCANA" variantId="20000000-0000-4000-8000-000000000001" />
  </main>,
);
