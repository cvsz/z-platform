import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateRequiredJobs, evaluateTrustedWorkflowChecks, getAllPages,
  REQUIRED_CHECKS, selectLatestWorkflowRun, TRUSTED_WORKFLOWS,
  validateAdmissionContext,
} from "../verify-container-image-admission.mjs";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const REPO = "cvsz/z-platform";
const REPO_ID = 1298719029;
const repo = { id: REPO_ID, full_name: REPO };
const ci = TRUSTED_WORKFLOWS[0];

function successfulRun(workflow, id = 100) {
  return {
    id, run_number: id, run_attempt: 1, workflow_id: workflow.id, path: workflow.path,
    event: "push", head_branch: "main", head_sha: SHA,
    repository: repo, head_repository: repo, status: "completed", conclusion: "success",
    started_at: "2026-11-07T00:00:00Z",
  };
}

function successfulJobs(workflow, run) {
  return workflow.checks.map((name, index) => {
    const id = run.id * 100 + index + 1;
    return {
      id, name, run_id: run.id, run_attempt: run.run_attempt,
      head_sha: SHA, head_branch: "main", status: "completed", conclusion: "success",
      check_run_url: `https://api.github.com/repos/${REPO}/check-runs/${id}`,
    };
  });
}

test("newer queued workflow ID supersedes old successful run even without timestamps", () => {
  const old = successfulRun(ci, 100);
  const queued = { ...successfulRun(ci, 101), status: "queued", conclusion: null, started_at: null };
  const selected = selectLatestWorkflowRun([old, queued], ci, SHA);
  assert.equal(selected.state, "pending");
  assert.equal(selected.run.id, 101);
});

test("an old run being retried also prevents admission during any concurrent exact-SHA run", () => {
  const olderRetry = { ...successfulRun(ci, 100), status: "in_progress", run_attempt: 2, conclusion: null };
  assert.equal(selectLatestWorkflowRun([olderRetry, successfulRun(ci, 101)], ci, SHA).state, "pending");
});

test("malformed, duplicate, third-party, stale-SHA, wrong-path or wrong-event runs fail closed", () => {
  const run = successfulRun(ci);
  assert.throws(() => selectLatestWorkflowRun([run, run], ci, SHA), /duplicate/);
  for (const changed of [
    { id: "101" }, { workflow_id: 1000 }, { path: ".github/workflows/untrusted.yml" },
    { event: "pull_request" }, { event: "schedule" }, { head_branch: "feature" },
    { head_sha: OTHER_SHA }, { repository: { ...repo, id: 1 } },
    { head_repository: { ...repo, full_name: "ZeaZDev/z-platform" } },
    { run_attempt: 0 }, { status: "unknown" },
  ]) {
    assert.throws(() => selectLatestWorkflowRun([{ ...run, ...changed }], ci, SHA));
  }
  assert.equal(selectLatestWorkflowRun([{ ...run, path: ci.path + "@main" }], ci, SHA).state, "success");
});

test("workflow chronology is defined by its run_number rather than opaque global IDs", () => {
  const before = { ...successfulRun(ci, 200), run_number: 10 };
  const after = { ...successfulRun(ci, 100), run_number: 11, conclusion: "failure" };
  assert.equal(selectLatestWorkflowRun([before, after], ci, SHA).state, "failed");
  assert.throws(() => selectLatestWorkflowRun([{ ...before, run_number: null }], ci, SHA));
  assert.throws(() => selectLatestWorkflowRun([before, { ...after, run_number: 10 }], ci, SHA));
});

test("newest failed trusted workflow run blocks earlier successful run", () => {
  const failed = { ...successfulRun(ci, 101), conclusion: "failure" };
  assert.equal(selectLatestWorkflowRun([failed, successfulRun(ci, 100)], ci, SHA).state, "failed");
  assert.equal(selectLatestWorkflowRun([], ci, SHA).state, "missing");
});

test("all individual required jobs on the exact latest workflow attempt pass", () => {
  for (const workflow of TRUSTED_WORKFLOWS) {
    const run = successfulRun(workflow);
    const evaluation = evaluateRequiredJobs(successfulJobs(workflow, run), run, workflow, SHA);
    assert.equal(evaluation.state, "success");
    assert.equal(evaluation.results.length, workflow.checks.length);
  }
  assert.equal(REQUIRED_CHECKS.length, 12);
});

test("a newer queued check-run cannot use an older successful job with the same required name", () => {
  const run = successfulRun(ci);
  const older = successfulJobs(ci, run)[0];
  const queued = {
    ...older, id: older.id + 1, status: "queued", conclusion: null, started_at: null,
    check_run_url: `https://api.github.com/repos/${REPO}/check-runs/${older.id + 1}`,
  };
  assert.throws(() => evaluateRequiredJobs([older, queued], run, ci, SHA), /ambiguous/);
  assert.equal(evaluateRequiredJobs([queued], run, ci, SHA).state, "pending");
});

test("missing, failed, skipped and stale-attempt jobs cannot substitute for required checks", () => {
  const run = successfulRun(ci);
  const job = successfulJobs(ci, run)[0];
  assert.equal(evaluateRequiredJobs([], run, ci, SHA).state, "pending");
  for (const conclusion of ["failure", "skipped", "cancelled", "neutral"]) {
    assert.equal(evaluateRequiredJobs([{ ...job, conclusion }], run, ci, SHA).state, "failed");
  }
  for (const changes of [
    { head_sha: OTHER_SHA }, { head_branch: "feature" }, { run_id: run.id + 1 },
    { run_attempt: run.run_attempt + 1 }, { id: null },
    { check_run_url: "https://api.github.com/repos/ZeaZDev/z-platform/check-runs/" + job.id },
  ]) {
    assert.throws(() => evaluateRequiredJobs([{ ...job, ...changes }], run, ci, SHA));
  }
  assert.throws(() => evaluateRequiredJobs([job, job], run, ci, SHA), /duplicate/);
});

test("pagination reads every page, rejects duplicate/incomplete/capped/unstable evidence", async () => {
  let calls = 0;
  const full = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
  const ok = await getAllPages(async (url) => {
    calls++;
    assert.match(url, /per_page=100&page=/);
    return { total_count: 101, jobs: calls === 1 ? full : [{ id: 101 }] };
  }, "/jobs", "jobs");
  assert.equal(calls, 2);
  assert.equal(ok.length, 101);
  await assert.rejects(getAllPages(async () => ({ total_count: 2, jobs: [{ id: 1 }] }), "/jobs", "jobs"), /incomplete/);
  await assert.rejects(getAllPages(async () => ({ total_count: 2, jobs: [{ id: 1 }, { id: 1 }] }), "/jobs", "jobs"), /duplicate/);
  await assert.rejects(getAllPages(async () => ({ total_count: 1000, jobs: full }), "/jobs", "jobs"), /capped/);
  calls = 0;
  await assert.rejects(getAllPages(async () => {
    calls++;
    return { total_count: calls === 1 ? 101 : 102, jobs: calls === 1 ? full : [{ id: 101 }, { id: 102 }] };
  }, "/jobs", "jobs"), /changed/);
});

function mockGet({ changeOnRead = false, changeOnFinalRead = false } = {}) {
  const runs = new Map(TRUSTED_WORKFLOWS.map((workflow, index) =>
    [workflow.id, { workflow, run: successfulRun(workflow, 100 + index), calls: 0 }]));
  return async (path) => {
    const url = new URL(path, "https://api.github.com");
    assert.match(url.pathname, /^\/repos\/cvsz\/z-platform\/actions\//);
    assert.equal(url.searchParams.get("per_page"), "100");
    assert.equal(url.searchParams.get("page"), "1");
    const match = url.pathname.match(/workflows\/(\d+)\/runs$/);
    if (match) {
      const entry = runs.get(Number(match[1]));
      assert.ok(entry);
      assert.equal(url.searchParams.get("event"), "push");
      assert.equal(url.searchParams.get("branch"), "main");
      assert.equal(url.searchParams.get("head_sha"), SHA);
      entry.calls++;
      if ((changeOnRead && entry.calls > 1 || changeOnFinalRead && entry.calls > 2) && entry.workflow.id === ci.id) {
        return { total_count: 2, workflow_runs: [
          entry.run, { ...entry.run, id: 1000, run_number: 1000, status: "queued", conclusion: null, started_at: null },
        ] };
      }
      return { total_count: 1, workflow_runs: [entry.run] };
    }
    const attempt = url.pathname.match(/runs\/(\d+)\/attempts\/(\d+)\/jobs$/);
    assert.ok(attempt, path);
    const entry = [...runs.values()].find((value) => value.run.id === Number(attempt[1]));
    assert.ok(entry);
    assert.equal(Number(attempt[2]), entry.run.run_attempt);
    const jobs = successfulJobs(entry.workflow, entry.run);
    return { total_count: jobs.length, jobs };
  };
}

test("end-to-end policy reads only trusted push workflow paths/IDs and exact attempt job APIs", async () => {
  const result = await evaluateTrustedWorkflowChecks(mockGet(), REPO, SHA);
  assert.equal(result.state, "success");
  assert.equal(result.results.length, 12);
  await assert.rejects(evaluateTrustedWorkflowChecks(mockGet(), "ZeaZDev/z-platform", SHA), /untrusted repository/);
});

test("a queued trusted workflow appearing during job read blocks admission", async () => {
  const result = await evaluateTrustedWorkflowChecks(mockGet({ changeOnRead: true }), REPO, SHA);
  assert.equal(result.state, "pending");
  assert.equal(result.results.find((item) => item.name === "Node workspace").state, "pending");
});

test("a queued trusted workflow appearing during final cross-workflow recheck blocks admission", async () => {
  const result = await evaluateTrustedWorkflowChecks(mockGet({ changeOnFinalRead: true }), REPO, SHA);
  assert.equal(result.state, "pending");
  assert.equal(result.results.find((item) => item.name === "Node workspace").state, "pending");
});

test("a failed workflow is not misrepresented as evaluated individual jobs", () => {
  const run = { ...successfulRun(ci), conclusion: "failure" };
  const evaluation = evaluateRequiredJobs(successfulJobs(ci, run), run, ci, SHA);
  assert.equal(evaluation.state, "failed");
  assert.equal(evaluation.results[0].conclusion, null);
  assert.match(evaluation.results[0].reason, /job not evaluated/);
});

test("push cannot admit production even when the current signed Main is green", () => {
  const result = validateAdmissionContext({
    eventName: "push",
    repository: "cvsz/z-platform",
    ref: "refs/heads/main",
    sha: SHA,
    approvedSha: SHA,
    mainSha: SHA,
    mainProtected: true,
    commitVerified: true,
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /manual dispatch/);
});

test("manual dispatch requires an explicit approval of the exact SHA", () => {
  const accepted = validateAdmissionContext({
    eventName: "workflow_dispatch",
    repository: "cvsz/z-platform",
    ref: "refs/heads/main",
    sha: SHA,
    approvedSha: SHA,
    mainSha: SHA,
    mainProtected: true,
    commitVerified: true,
  });
  const rejected = validateAdmissionContext({
    eventName: "workflow_dispatch",
    repository: "cvsz/z-platform",
    ref: "refs/heads/main",
    sha: SHA,
    approvedSha: OTHER_SHA,
    mainSha: SHA,
    mainProtected: true,
    commitVerified: true,
  });
  assert.equal(accepted.ok, true);
  assert.equal(rejected.ok, false);
  assert.match(rejected.errors.join(" "), /exact event SHA/);
});

test("stale Main, non-main refs, and unverified signatures fail closed", () => {
  for (const overrides of [
    { mainSha: OTHER_SHA },
    { ref: "refs/heads/feature" },
    { commitVerified: false },
    { repository: "ZeaZDev/z-platform" },
    { mainProtected: false },
    { approvedSha: "" },
    { eventName: "pull_request" },
  ]) {
    const result = validateAdmissionContext({
      eventName: "workflow_dispatch",
      repository: "cvsz/z-platform",
      ref: "refs/heads/main",
      sha: SHA,
      approvedSha: SHA,
      mainSha: SHA,
      mainProtected: true,
      commitVerified: true,
      ...overrides,
    });
    assert.equal(result.ok, false);
  }
});
