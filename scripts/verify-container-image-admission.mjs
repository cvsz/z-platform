import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Canonical workflow IDs and paths, read back from the source repository.
// Re-created/moved workflows require a new reviewed admission policy.
const CANONICAL_REPOSITORY = "cvsz/z-platform";
const CANONICAL_REPOSITORY_ID = 1298719029;

export const TRUSTED_WORKFLOWS = Object.freeze([
  { id: 312422426, path: ".github/workflows/ci.yml", checks: ["Node workspace"] },
  { id: 312448272, path: ".github/workflows/operations.yml", checks: ["dependency-and-provenance"] },
  { id: 313791350, path: ".github/workflows/codeql.yml", checks: [
    "Analyze (javascript-typescript)", "Analyze (python)", "Analyze (go)", "Analyze (actions)",
  ] },
  { id: 311961110, path: ".github/workflows/validate.yml", checks: [
    "secret-patterns", "node", "python", "compose", "deployed-smoke", "sbom",
  ] },
]);

export const REQUIRED_CHECKS = Object.freeze(TRUSTED_WORKFLOWS.flatMap((workflow) => workflow.checks));

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const GITHUB_API = "https://api.github.com";

export function validateAdmissionContext({
  eventName,
  repository,
  ref,
  sha,
  approvedSha,
  mainSha,
  mainProtected,
  commitVerified,
}) {
  const errors = [];

  if (!SHA_PATTERN.test(sha ?? "")) {
    errors.push("event SHA must be a full lowercase 40-character commit SHA");
  }
  if (repository !== CANONICAL_REPOSITORY) {
    errors.push("production promotion requires the current canonical cvsz/z-platform repository");
  }
  if (ref !== "refs/heads/main") {
    errors.push("production promotion is allowed only from refs/heads/main");
  }
  if (mainSha !== sha) {
    errors.push("event SHA is not the current main branch HEAD");
  }
  if (mainProtected !== true) {
    errors.push("main is not reported as protected");
  }
  if (commitVerified !== true) {
    errors.push("source commit does not have GitHub-verified signature provenance");
  }
  if (eventName !== "workflow_dispatch") {
    errors.push("production promotion requires explicit manual dispatch");
  }
  if (approvedSha !== sha) {
    errors.push("manual dispatch must explicitly approve the exact event SHA");
  }

  return { ok: errors.length === 0, errors };
}

const validId = (id) => Number.isSafeInteger(id) && id > 0;
const pendingStatuses = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);

function assertUniqueIds(records, label) {
  if (!Array.isArray(records)) throw new Error(`${label} payload is invalid`);
  const ids = new Set();
  for (const item of records) {
    if (!validId(item?.id) || ids.has(item.id)) {
      throw new Error(`${label} contains malformed or duplicate numeric IDs`);
    }
    ids.add(item.id);
  }
}

function assertWorkflowRun(run, workflow, expectedSha) {
  const validPaths = [workflow.path, `${workflow.path}@main`, `${workflow.path}@refs/heads/main`];
  if (
    !validId(run?.id) ||
    !validId(run?.run_attempt) ||
    !validId(run?.run_number) ||
    run.workflow_id !== workflow.id ||
    !validPaths.includes(run.path) ||
    run.event !== "push" ||
    run.head_branch !== "main" ||
    run.head_sha !== expectedSha ||
    run.repository?.id !== CANONICAL_REPOSITORY_ID ||
    run.repository?.full_name !== CANONICAL_REPOSITORY ||
    run.head_repository?.id !== CANONICAL_REPOSITORY_ID ||
    run.head_repository?.full_name !== CANONICAL_REPOSITORY ||
    (run.status !== "completed" && !pendingStatuses.has(run.status))
  ) {
    throw new Error(`untrusted or malformed workflow run for ${workflow.path}`);
  }
}

export function selectLatestWorkflowRun(runs, workflow, expectedSha) {
  assertUniqueIds(runs, "workflow runs");
  if (runs.length === 0) return { state: "missing", run: null };
  const runNumbers = new Set();
  for (const run of runs) {
    assertWorkflowRun(run, workflow, expectedSha);
    if (runNumbers.has(run.run_number)) throw new Error("ambiguous workflow run number");
    runNumbers.add(run.run_number);
  }
  // run_number is the per-workflow monotonic sequence. A run's opaque
  // global numeric ID is not a documented ordering contract; retries keep
  // the run_number and increment run_attempt. Queued runs can lack timestamps.
  const latest = [...runs].sort((a, b) => b.run_number - a.run_number)[0];
  if (latest.status !== "completed" || runs.some((run) => run.status !== "completed")) {
    return { state: "pending", run: latest };
  }
  return {
    state: latest.conclusion === "success" ? "success" : "failed",
    run: latest,
  };
}

function summarize(results) {
  if (results.some((item) => item.state === "failed")) return { state: "failed", results };
  if (results.some((item) => item.state !== "success")) return { state: "pending", results };
  return { state: "success", results };
}

function workflowResults(workflow, selection) {
  return workflow.checks.map((name) => ({
    name,
    state: selection.state,
    conclusion: null,
    reason: selection.state === "failed"
      ? `workflow conclusion ${selection.run?.conclusion ?? "unknown"}; job not evaluated`
      : "workflow or exact attempt has not completed successfully; job not evaluated",
    workflowId: workflow.id,
    runId: selection.run?.id ?? null,
    runNumber: selection.run?.run_number ?? null,
    attempt: selection.run?.run_attempt ?? null,
  }));
}

export function evaluateRequiredJobs(jobs, run, workflow, expectedSha) {
  assertWorkflowRun(run, workflow, expectedSha);
  if (run.status !== "completed" || run.conclusion !== "success") {
    return summarize(workflowResults(workflow, { state: run.status === "completed" ? "failed" : "pending", run }));
  }
  assertUniqueIds(jobs, "workflow attempt jobs");
  for (const job of jobs) {
    if (
      job.run_id !== run.id ||
      job.run_attempt !== run.run_attempt ||
      job.head_sha !== expectedSha ||
      job.head_branch !== "main" ||
      job.check_run_url !== `${GITHUB_API}/repos/${CANONICAL_REPOSITORY}/check-runs/${job.id}` ||
      (job.status !== "completed" && !pendingStatuses.has(job.status)) ||
      typeof job.name !== "string"
    ) {
      throw new Error(`untrusted or malformed job in ${workflow.path}`);
    }
  }

  const results = workflow.checks.map((name) => {
    const base = {
      name,
      workflowId: workflow.id,
      runId: run.id,
      runNumber: run.run_number,
      attempt: run.run_attempt,
    };
    const matches = jobs.filter((job) => job.name === name);
    // A repeated required name is not a valid proof, even if one copy succeeded.
    if (matches.length > 1) throw new Error(`ambiguous required job ${name} in ${workflow.path}`);
    if (matches.length === 0) return { ...base, state: "missing", conclusion: null };
    const job = matches[0];
    if (job.status !== "completed") return { ...base, state: "pending", conclusion: null, jobId: job.id };
    if (job.conclusion !== "success") return { ...base, state: "failed", conclusion: job.conclusion ?? null, jobId: job.id };
    return { ...base, state: "success", conclusion: "success", jobId: job.id };
  });

  // A completed attempt with missing checks did not run the full required set.
  // A partial retry therefore requires a full rerun before promotion.
  return summarize(results);
}

export async function getAllPages(get, path, collection) {
  const output = [];
  let expectedTotal;
  // GitHub filters can cap searches at 1000 results; don't trust a capped result.
  for (let page = 1; page <= 10; page++) {
    const payload = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const records = payload?.[collection];
    if (!Number.isSafeInteger(payload?.total_count) || payload.total_count < 0 ||
        payload.total_count >= 1000 || !Array.isArray(records) || records.length > 100) {
      throw new Error(`invalid or capped ${collection} pagination; refusing production promotion`);
    }
    if (expectedTotal === undefined) expectedTotal = payload.total_count;
    if (expectedTotal !== payload.total_count) throw new Error(`${collection} changed during pagination`);
    output.push(...records);
    if (output.length > expectedTotal) throw new Error(`${collection} pagination over-count`);
    if (output.length === expectedTotal) {
      assertUniqueIds(output, collection);
      return output;
    }
    if (records.length !== 100) throw new Error(`incomplete ${collection} pagination`);
  }
  throw new Error(`incomplete ${collection} pagination`);
}

function listWorkflowRuns(get, repository, workflow, sha) {
  // Query the known workflow ID for exact push/main/SHA instead of accepting
  // arbitrary check names from other Actions workflows or event types.
  return getAllPages(get,
    `/repos/${repository}/actions/workflows/${workflow.id}/runs?event=push&branch=main&head_sha=${sha}`,
    "workflow_runs");
}

export async function evaluateTrustedWorkflowChecks(get, repository, sha) {
  if (repository !== CANONICAL_REPOSITORY || !SHA_PATTERN.test(sha ?? "")) {
    throw new Error("untrusted repository or invalid SHA for workflow evidence");
  }

  const results = await Promise.all(TRUSTED_WORKFLOWS.map(async (workflow) => {
    const selected = selectLatestWorkflowRun(
      await listWorkflowRuns(get, repository, workflow, sha), workflow, sha);
    if (selected.state !== "success") return workflowResults(workflow, selected);

    const run = selected.run;
    const jobs = await getAllPages(get,
      `/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs");
    const evaluation = evaluateRequiredJobs(jobs, run, workflow, sha);

    // The workflow may have been re-run or replaced by a newer queued run
    // while the jobs were read. Re-list exact candidates and require same attempt.
    const latest = selectLatestWorkflowRun(
      await listWorkflowRuns(get, repository, workflow, sha), workflow, sha);
    if (latest.state !== "success") return workflowResults(workflow, latest);
    if (latest.run.id !== run.id || latest.run.run_number !== run.run_number || latest.run.run_attempt !== run.run_attempt) {
      return workflowResults(workflow, { state: "pending", run: latest.run });
    }
    return evaluation.results;
  }));
  const evaluation = summarize(results.flat());
  if (evaluation.state !== "success") return evaluation;
  // Check all four once more after every workflow's jobs have been read.
  // This narrows the window for a newer queued run appearing while another
  // workflow was being evaluated.
  const finalResults = await Promise.all(TRUSTED_WORKFLOWS.map(async (workflow) => {
    const original = results.find((group) => group[0].workflowId === workflow.id);
    const latest = selectLatestWorkflowRun(
      await listWorkflowRuns(get, repository, workflow, sha), workflow, sha);
    if (latest.state !== "success") return workflowResults(workflow, latest);
    if (latest.run.id !== original[0].runId || latest.run.run_number !== original[0].runNumber || latest.run.run_attempt !== original[0].attempt) {
      return workflowResults(workflow, { state: "pending", run: latest.run });
    }
    return original;
  }));
  return summarize(finalResults.flat());
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function appendSummary(markdown) {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) appendFileSync(path, markdown);
}

async function githubGet(path, token) {
  const response = await fetch(`${GITHUB_API}${path}`, {
    signal: AbortSignal.timeout(15000),
    redirect: "error",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API request failed with HTTP ${response.status}: ${path}`);
  }
  return response.json();
}

async function verifyCurrentMain({ repository, sha, eventName, ref, approvedSha, token }) {
  const [branch, commit] = await Promise.all([
    githubGet(`/repos/${repository}/branches/main`, token),
    githubGet(`/repos/${repository}/commits/${sha}`, token),
  ]);
  const result = validateAdmissionContext({
    eventName,
    repository,
    ref,
    sha,
    approvedSha,
    mainSha: branch?.commit?.sha,
    mainProtected: branch?.protected === true,
    commitVerified: commit?.sha === sha && commit?.commit?.verification?.verified === true,
  });
  if (!result.ok) {
    throw new Error(result.errors.join("; "));
  }
}

function summaryFor(sha, evaluation, result) {
  const lines = [
    "## Production exact-SHA admission",
    "",
    `- Commit: \`${sha}\``,
    `- Decision: **${result}**`,
    "",
    "| Required check | Workflow run / attempt | Result |",
    "|---|---|---|",
    ...evaluation.results.map((item) =>
      `| ${item.name} | ${item.runId ?? "-"} / ${item.attempt ?? "-"} | ${item.state}${item.conclusion ? ` (${item.conclusion})` : ""}${item.reason ? ` (${item.reason})` : ""} |`
    ),
    "",
  ];
  return lines.join("\n");
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  const sha = process.env.GITHUB_SHA ?? "";
  const ref = process.env.GITHUB_REF ?? "";
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const approvedSha = process.env.APPROVED_SHA ?? "";
  const token = process.env.GITHUB_TOKEN ?? "";
  const maxWaitSeconds = Number(process.env.ADMISSION_MAX_WAIT_SECONDS ?? "1200");
  const pollIntervalSeconds = Number(process.env.ADMISSION_POLL_INTERVAL_SECONDS ?? "20");

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("GITHUB_REPOSITORY is invalid");
  }
  if (!token) throw new Error("GITHUB_TOKEN is required for read-only admission checks");
  if (!Number.isSafeInteger(maxWaitSeconds) || maxWaitSeconds < 0) {
    throw new Error("ADMISSION_MAX_WAIT_SECONDS must be a non-negative integer");
  }
  if (!Number.isSafeInteger(pollIntervalSeconds) || pollIntervalSeconds < 1) {
    throw new Error("ADMISSION_POLL_INTERVAL_SECONDS must be a positive integer");
  }

  await verifyCurrentMain({ repository, sha, eventName, ref, approvedSha, token });

  const startedAt = Date.now();
  let evaluation;
  while (true) {
    evaluation = await evaluateTrustedWorkflowChecks((path) => githubGet(path, token), repository, sha);
    if (evaluation.state === "success") break;
    if (evaluation.state === "failed") {
      appendSummary(summaryFor(sha, evaluation, "BLOCKED"));
      throw new Error(
        `required exact-SHA checks failed: ${evaluation.results
          .filter((item) => item.state === "failed")
          .map((item) => `${item.name}=${item.reason ?? item.conclusion ?? "unknown"}`)
          .join(", ")}`,
      );
    }

    if (maxWaitSeconds === 0 || Date.now() - startedAt >= maxWaitSeconds * 1000) {
      appendSummary(summaryFor(sha, evaluation, "BLOCKED"));
      throw new Error(
        `required exact-SHA checks are missing or pending: ${evaluation.results
          .filter((item) => item.state !== "success")
          .map((item) => item.name)
          .join(", ")}`,
      );
    }
    await delay(pollIntervalSeconds * 1000);
  }

  // Re-check branch identity and signature immediately before admission succeeds.
  await verifyCurrentMain({ repository, sha, eventName, ref, approvedSha, token });
  appendSummary(summaryFor(sha, evaluation, "ADMITTED FOR MANUAL PROMOTION"));
  console.log(`Production admission passed for exact Main SHA ${sha}`);
}

const isDirectExecution =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "admission failed";
    console.error(`Production admission blocked: ${message}`);
    appendSummary(`## Production exact-SHA admission\n\n- Decision: **BLOCKED**\n- Reason: ${message}\n`);
    process.exitCode = 1;
  });
}
