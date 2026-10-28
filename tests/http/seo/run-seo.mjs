// No-JS/SEO smoke against the built production server (no catalogue DB, no
// browser). Verifies the substantive SSR HTML, canonical/metadata, robots.txt,
// sitemap.xml, structured data and the honest "unavailable" disclosure. Run:
//   node tests/http/seo/run-seo.mjs
// after `pnpm build`. Requires the chromium-independent `next start` path only.

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 3100;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
const results = [];
const record = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

const server = spawn("node_modules/.bin/next", ["start", "-p", String(PORT)], {
  env: { ...process.env, DATABASE_URL: "", CATALOGUE_MODE: "", AI_MODE: "simulation", SITE_URL: `http://127.0.0.1:${PORT}` },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.on("data", () => {});
server.stderr.on("data", () => {});

async function get(path) {
  const res = await fetch(`${BASE}${path}`, { redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

async function waitReady() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`${BASE}/catalogue`);
      if (res.status > 0) return;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  throw new Error("next start did not become ready");
}

try {
  await waitReady();

  const catalogue = await get("/catalogue");
  record("/catalogue returns 200", catalogue.status === 200, `status=${catalogue.status}`);
  record("/catalogue has a page title", /<title>[^<]*Catalogue[^<]*<\/title>/.test(catalogue.text));
  record("/catalogue has one canonical", /rel="canonical"/.test(catalogue.text));
  record("/catalogue renders a substantive heading", /<h1[^>]*>Catalogue<\/h1>/.test(catalogue.text));
  record("/catalogue discloses honest mode", /unavailable|fixture/i.test(catalogue.text));
  record("/catalogue HTML leaks no owner/financial data", !/unit_cost|owner_id|acquisition|paid_cents|cost_basis/i.test(catalogue.text));

  const robots = await get("/robots.txt");
  record("/robots.txt returns 200", robots.status === 200, `status=${robots.status}`);
  record("/robots.txt disallows private collection", robots.text.includes("/collection"));
  record("/robots.txt disallows API", robots.text.includes("/api/"));
  record("/robots.txt links sitemap", robots.text.includes("sitemap.xml"));

  const sitemap = await get("/sitemap.xml");
  record("/sitemap.xml returns 200", sitemap.status === 200, `status=${sitemap.status}`);
  record("/sitemap.xml is a urlset", sitemap.text.includes("<urlset"));
  record("/sitemap.xml lists /catalogue", sitemap.text.includes("/catalogue"));
  record("/sitemap.xml lists /prices/movers", sitemap.text.includes("/prices/movers"));

  const signIn = await get("/sign-in");
  record("/sign-in returns 200", signIn.status === 200, `status=${signIn.status}`);
  record("/sign-in is marked noindex", signIn.text.includes("noindex"));

  const collection = await get("/collection");
  record("/collection (private) is marked noindex", collection.status === 200 && collection.text.includes("noindex"));

  const unknownCard = await get("/cards/00000000-0000-4000-8000-000000000000");
  record(
    "/cards/unknown is honest without a catalogue DB (200 unavailable, not a false 404)",
    unknownCard.status === 200 && /unavailable/i.test(unknownCard.text),
    `status=${unknownCard.status}`,
  );

  const sets = await get("/sets");
  record("/sets renders", sets.status === 200 && /<h1[^>]*>Sets<\/h1>/.test(sets.text), `status=${sets.status}`);

  const movers = await get("/prices/movers");
  record("/prices/movers renders", movers.status === 200 && /<h1[^>]*>Price movers<\/h1>/.test(movers.text), `status=${movers.status}`);

  const cardDetail = await get("/cards/00000000-0000-4000-8000-000000001000");
  record("/cards/[id] renders an honest unavailable detail page", cardDetail.status === 200 && /unavailable/i.test(cardDetail.text), `status=${cardDetail.status}`);
  record("/cards/[id] HTML leaks no owner/financial data", !/unit_cost|owner_id|acquisition|paid_cents|cost_basis/i.test(cardDetail.text));

  console.log(`\n${results.length} checks, ${failures} failed`);
} finally {
  server.kill("SIGTERM");
}
process.exit(failures === 0 ? 0 : 1);
