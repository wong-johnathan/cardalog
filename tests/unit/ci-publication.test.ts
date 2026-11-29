import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const workflow = () => parse(readFileSync(".github/workflows/verify.yml", "utf8"));
const required = ["quality", "unit", "postgres", "browser", "build", "image", "compose", "load"];
const sha = "a".repeat(40);
const policy = new URL("../../scripts/ci/publication.mjs", import.meta.url).pathname;
const good = { EVENT_NAME: "push", SOURCE_REF: "refs/heads/main", SOURCE_REPOSITORY: "wong-johnathan/cardalog", SOURCE_SHA: sha, CHECKOUT_SHA: sha, REQUIRED_RESULTS: JSON.stringify(Object.fromEntries(required.map(k => [k, { result: "success" }]))) };
const guard = (env: Record<string, string>) => spawnSync(process.execPath, [policy, "guard"], { env: { ...process.env, ...env }, encoding: "utf8" });

describe("real publisher refuses untrusted or incomplete same-workflow verification", () => {
  it("accepts only trusted main push with all eight gates and exact checkout", () => {
    expect(guard(good).status).toBe(0);
    for (const patch of [{ EVENT_NAME: "pull_request" }, { EVENT_NAME: "workflow_dispatch" }, { SOURCE_REF: "refs/heads/cardalog/poc-compose-password" }, { SOURCE_REPOSITORY: "fork/cardalog" }, { SOURCE_SHA: "abc" }, { CHECKOUT_SHA: "b".repeat(40) }, { REQUIRED_RESULTS: "{}" }, { REQUIRED_RESULTS: "bad-json" }]) {
      expect(guard({ ...good, ...patch }).status, JSON.stringify(patch)).not.toBe(0);
    }
    for (const gate of required) {
      for (const result of ["failure", "cancelled", "skipped", "pending", ""]) {
        const results = JSON.parse(good.REQUIRED_RESULTS); results[gate].result = result;
        expect(guard({ ...good, REQUIRED_RESULTS: JSON.stringify(results) }).status, `${gate}:${result}`).not.toBe(0);
      }
      const results = JSON.parse(good.REQUIRED_RESULTS); delete results[gate];
      expect(guard({ ...good, REQUIRED_RESULTS: JSON.stringify(results) }).status).not.toBe(0);
    }
  });

  it("binds the actual guarded job, checkout, image tags and only secret consumers", () => {
    const w = workflow();
    expect(w.on.push.branches).toEqual(["main", "cardalog/poc-compose-password"]);
    expect(w.on).toHaveProperty("pull_request");
    expect(w.on).not.toHaveProperty("pull_request_target");
    expect(w.permissions).toEqual({ contents: "read" });
    const publisher = w.jobs.publish;
    expect(publisher.needs).toEqual(required);
    expect(publisher.if).toBe("${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'wong-johnathan/cardalog' }}");
    const steps = publisher.steps;
    const guardIndex = steps.findIndex((s: {run?: string}) => s.run?.includes("publication.mjs guard"));
    const loginIndex = steps.findIndex((s: {uses?: string}) => s.uses?.startsWith("docker/login-action@"));
    expect(guardIndex).toBeGreaterThan(0); expect(loginIndex).toBeGreaterThan(guardIndex);
    expect(steps[0].with).toMatchObject({ ref: "${{ github.sha }}", "persist-credentials": false });
    const push = steps.find((s: {uses?: string}) => s.uses?.startsWith("docker/build-push-action@"));
    expect(push.with.push).toBe(true);
    expect(push.with.context).toBe(".");
    expect(push.with.tags.trim().split("\n")).toEqual(["docker.io/wongjohnathanwh741/cardalog:${{ github.sha }}", "docker.io/wongjohnathanwh741/cardalog:latest"]);
    for (const [name, job] of Object.entries(w.jobs) as [string, { steps?: { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> }[] }][]) {
      if (name !== "publish") expect(JSON.stringify(job)).not.toMatch(/secrets\.|docker\/login-action|push:\s*true/);
      for (const step of job.steps ?? []) {
        if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
        if (name !== "publish") expect(step.with?.push).not.toBe(true);
        if (name !== "publish" && step.uses?.startsWith("docker/build-push-action@")) expect(step.with?.push).toBe(false);
        expect(step).not.toHaveProperty("continue-on-error");
      }
    }
    expect(w.jobs.compose.uses).toBe("./.github/workflows/poc-compose.yml");
    expect(w.jobs.load.steps.some((s: {run?: string}) => s.run?.endsWith("pnpm test:load"))).toBe(true);
    expect(w.jobs.postgres.steps.some((s: {run?: string}) => s.run?.endsWith("pnpm test:db"))).toBe(true);
    expect(w.jobs.browser.steps.some((s: {run?: string}) => s.run?.endsWith("pnpm test:browser"))).toBe(true);
  });

  it("records only validated immutable image/digest metadata, never raw build output", () => {
    const result = spawnSync(process.execPath, [policy, "record"], { env: { ...process.env, ...good, PUBLISHED_DIGEST: "untrusted/raw/token" }, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("untrusted/raw/token");
  });

  it("fails missing secret names safely and records only synthetic validated metadata", async () => {
    for (const missing of ["DOCKERHUB_USERNAME", "DOCKERHUB_TOKEN"]) {
      const result = spawnSync(process.execPath, [policy, "secrets"], { env: { ...process.env, ...good, DOCKERHUB_USERNAME: "synthetic-user", DOCKERHUB_TOKEN: "synthetic-secret-not-real", [missing]: "" }, encoding: "utf8" });
      expect(result.status).not.toBe(0);
      expect(result.stderr.trim()).toBe(`MISSING_${missing}`);
      expect(result.stderr).not.toContain("synthetic-secret-not-real");
    }
    const directory = await mkdtemp(join(tmpdir(), "publication-metadata-"));
    try {
      const digest = `sha256:${"b".repeat(64)}`; // format fixture, not a registry result
      const result = spawnSync(process.execPath, [policy, "record"], { cwd: directory, env: { ...process.env, ...good, PUBLISHED_DIGEST: digest }, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(await readFile(join(directory, ".verification/publication/digest.json"), "utf8"))).toEqual({ sha, image: "docker.io/wongjohnathanwh741/cardalog", tags: [sha, "latest"], digest });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
