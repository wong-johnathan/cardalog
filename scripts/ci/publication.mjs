import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const requiredGates = ["quality", "unit", "postgres", "browser", "build", "image", "compose", "load"];
export function publicationContext(env) {
  if (env.EVENT_NAME !== "push" || env.SOURCE_REF !== "refs/heads/main" || env.SOURCE_REPOSITORY !== "wong-johnathan/cardalog") throw new Error("PUBLICATION_TRUST_DENIED");
  if (!/^[a-f0-9]{40}$/.test(env.SOURCE_SHA ?? "") || env.CHECKOUT_SHA !== env.SOURCE_SHA) throw new Error("PUBLICATION_REVISION_DENIED");
  let results;
  try { results = JSON.parse(env.REQUIRED_RESULTS); } catch { throw new Error("PUBLICATION_GATES_DENIED"); }
  if (!results || Object.keys(results).sort().join() !== [...requiredGates].sort().join() || requiredGates.some(key => results[key]?.result !== "success")) throw new Error("PUBLICATION_GATES_DENIED");
  return { sha: env.SOURCE_SHA, image: "docker.io/wongjohnathanwh741/cardalog" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const context = publicationContext(process.env);
    if (process.argv[2] === "guard") console.log("Trusted main revision and all required same-workflow gates verified");
    else if (process.argv[2] === "secrets") {
      for (const name of ["DOCKERHUB_USERNAME", "DOCKERHUB_TOKEN"]) if (!process.env[name]) throw new Error(`MISSING_${name}`);
      console.log("Required registry secret names are populated (values withheld)");
    } else if (process.argv[2] === "record") {
      const digest = process.env.PUBLISHED_DIGEST;
      if (!/^sha256:[a-f0-9]{64}$/.test(digest ?? "")) throw new Error("PUBLICATION_DIGEST_DENIED");
      await mkdir(".verification/publication", { recursive: true });
      await writeFile(".verification/publication/digest.json", JSON.stringify({ ...context, tags: [context.sha, "latest"], digest }, null, 2) + "\n");
      console.log("Validated publication digest recorded; registry read-back remains required");
    } else throw new Error("PUBLICATION_MODE_DENIED");
  } catch (error) {
    // Only internally authored codes, never env values, action output or tokens.
    console.error(error instanceof Error && /^(?:PUBLICATION_[A-Z_]+|MISSING_DOCKERHUB_(?:USERNAME|TOKEN))$/.test(error.message) ? error.message : "PUBLICATION_FAILED");
    process.exitCode = 1;
  }
}
