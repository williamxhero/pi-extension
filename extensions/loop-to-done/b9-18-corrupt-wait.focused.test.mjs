// B9-18 corrupt persisted WAIT — standalone focused harness.
//
// Focused timer cases and two real Pi RPC controls:
//   F1 missing cited row at the initial armed timer
//   F2 wrong-role cited row at the initial armed timer
//   F3 missing cited row at retry after a legitimate transient failure
//   F4 wrong-role cited row at retry after a legitimate transient failure
//   F5 intact valid WAIT stays quiet
//   F6 a repaired WAIT resets corrupt-warning deduplication
//   R1 no persisted WAIT still continues normally through real Pi RPC
//   R2 corrupt load warns once across reload; a separate process reads the repaired copy
//
// F1-F5 load the exact runtime selected by PI_TEST_EXTENSION and use a
// deterministic captured-timeout seam with a fake ctx. This is not a real
// interleaving: the branch is changed between arming and firing the captured
// callback, and the real schedule() callback is then entered. No product test
// hook exists. R1 starts one real Pi child with two loopback-only mock clients
// and the actual --offline CLI flag.
//
// No consent, approval, canned outcome, or send after a WAIT is produced or
// asserted. No legacy suite is imported.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const extension = process.env.PI_TEST_EXTENSION
  ? resolve(process.env.PI_TEST_EXTENSION)
  : fileURLToPath(new URL("./loop-to-done.ts", import.meta.url));
const windows = process.platform === "win32";
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const expectedRuntimeSha = process.env.B918_EXPECTED_SHA?.trim().toLowerCase();
if (expectedRuntimeSha) assert.equal(sha256(extension), expectedRuntimeSha, "the selected runtime matches the pinned preflight runtime");

let caseNo = 0;
function caseIds() {
  const n = ++caseNo;
  return { sid: `b9180000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    cycle: `b918cycle${String(n).padStart(4, "0")}` };
}
const GOAL = "在当前项目内交付并验证导出功能。";
const ASSISTANT = "已检查导出代码与验证步骤。";
const CORRUPT_TEXT = "等待记录损坏，已暂停";
const CORRUPT_LABEL = `● 自动续跑：${CORRUPT_TEXT}`;
const WAITING_LABEL = "● 自动续跑：等待用户决定";

const SAFE_ROOT = await mkdtemp(join(tmpdir(), "b918-synthetic-"));
const SAFE_AGENT_DIR = join(SAFE_ROOT, "agent");
const SAFE_CWD = join(SAFE_ROOT, "cwd");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(SAFE_ROOT, { recursive: true, force: true, maxRetries: 5 });
});
await mkdir(SAFE_AGENT_DIR);
await mkdir(SAFE_CWD);
process.env.PI_CODING_AGENT_DIR = SAFE_AGENT_DIR;

let factoryCache;
function loadFactory() {
  factoryCache ??= import(pathToFileURL(extension).href).then((module) => {
    assert.equal(typeof module.default, "function", "the selected runtime exports a default extension factory");
    return module.default;
  });
  return factoryCache;
}

// ---------------------------------------------------------------------------
// Deterministic captured-timeout seam + fake extension context.
// ---------------------------------------------------------------------------
const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;

function makeTimers() { return { list: [] }; }
function installTimers(t) {
  globalThis.setTimeout = (fn, ms, ...args) => {
    const timer = { __fake: true, fn: () => fn(...args), ms, cleared: false };
    t.list.push(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    if (timer?.__fake) timer.cleared = true;
    else REAL_CLEAR_TIMEOUT(timer);
  };
}
function restoreTimers() {
  globalThis.setTimeout = REAL_SET_TIMEOUT;
  globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
}
const pendingTimers = (t) => t.list.filter((timer) => !timer.cleared && !timer.fired);
async function fireTimer(t, timer) {
  assert.ok(timer?.__fake, "a captured timeout exists");
  assert.equal(timer.cleared, false, "the captured timeout was not cancelled beforehand");
  timer.fired = true;
  installTimers(t);
  try { await timer.fn(); } finally { restoreTimers(); }
}

function stateRow(sid, cycle) {
  return { type: "custom", customType: "loop-to-done.state", id: cycle, parentId: null, timestamp: "2026-11-28T00:00:00.000Z",
    data: { sessionId: sid, status: "on", enabled: true } };
}
function baseBranch(sid, cycle) {
  return [
    stateRow(sid, cycle),
    { type: "message", id: "u1", parentId: cycle, timestamp: "2026-11-28T00:00:01.000Z",
      message: { role: "user", content: GOAL, timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-28T00:00:02.000Z",
      message: { role: "assistant", content: ASSISTANT, stopReason: "stop", timestamp: 2 } },
  ];
}
function pushWait(branch, need, sid, cycle) {
  const row = { type: "custom", customType: "loop-to-done.wait", id: "w1", parentId: branch.at(-1).id,
    timestamp: "2026-11-28T00:00:03.000Z",
    data: { sessionId: sid, cycle, waiting: { goal: "u1", need, through: "u1" } } };
  branch.push(row);
  return row;
}

function makeHarness(branch, options = {}) {
  const sid = options.sid;
  const statuses = new Map();
  const notices = [];
  const appended = [];
  const sends = [];
  const calls = [];
  const handlers = new Map();
  const commands = new Map();
  let seq = 0;
  const pi = {
    on: (event, handler) => { const list = handlers.get(event) ?? []; list.push(handler); handlers.set(event, list); },
    registerCommand: (name, definition) => commands.set(name, definition),
    registerTool: () => {},
    appendEntry: (customType, data) => {
      const entry = { type: "custom", customType, id: `x${++seq}`, parentId: branch.at(-1)?.id,
        timestamp: new Date().toISOString(), data };
      branch.push(entry);
      appended.push(entry);
      return entry;
    },
    sendMessage: (message, sendOptions) => sends.push({ message, options: sendOptions }),
  };
  const ctx = {
    mode: "rpc",
    cwd: SAFE_CWD,
    isProjectTrusted: () => false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => sid,
      getEntries: () => branch,
      getBranch: () => branch,
      getLeafId: () => branch.at(-1)?.id ?? null,
    },
    modelRegistry: {
      find: () => ({ provider: "cpa", id: "gpt-6.2-sol" }),
      streamSimple: (model, request, streamOptions) => ({
        result: async () => {
          calls.push({ model, request, streamOptions });
          if (!options.judge) throw new Error("unexpected supervisor call");
          return options.judge(calls.length, request);
        },
      }),
    },
    ui: {
      setStatus: (key, value) => { const list = statuses.get(key) ?? []; list.push(value); statuses.set(key, list); },
      notify: (message, level) => notices.push({ message, level }),
    },
  };
  const lastStatus = (key) => statuses.get(key)?.at(-1);
  return { pi, ctx, branch, statuses, notices, appended, sends, calls, handlers, commands, lastStatus };
}

function continueResult() {
  return { content: [{ type: "text", text: JSON.stringify({ action: "continue", goal: "u1", evidence: "a1", humanPremise: "progress", cover: ["u1", "a1"] }) }], stopReason: "stop" };
}

function assertNoGenericWaiting(harness) {
  assert.ok(!(harness.statuses.get("loop-to-done.result") ?? []).includes(WAITING_LABEL),
    "corrupt is not displayed as the ordinary waiting-user hold");
  assert.ok(!harness.notices.some((n) => n.message.includes("等待用户决定")),
    "corrupt is not announced as the ordinary waiting-user hold");
}

function assertCorruptHold(t, harness, { expectedCalls, waitBefore, expectedNotices = 1 }) {
  t.diagnostic(`timers=${JSON.stringify(harness.timers?.list?.map((x) => ({ ms: x.ms, cleared: x.cleared })) ?? [])} ` +
    `calls=${harness.calls.length} sends=${harness.sends.length} ` +
    `result=${JSON.stringify(harness.lastStatus("loop-to-done.result"))} notices=${JSON.stringify(harness.notices)}`);
  assert.equal(harness.calls.length, expectedCalls, "the corrupt state is not sent to the supervisor again");
  assert.equal(harness.sends.length, 0, "no continuation note or new request is sent");
  assert.equal(harness.lastStatus("loop-to-done.result"), CORRUPT_LABEL,
    `the distinct notification ${CORRUPT_TEXT} is shown by the timer/entry path`);
  assert.equal(harness.lastStatus("loop-to-done.phase"), undefined, "the judging/retry phase is cleared");
  assert.ok(harness.notices.some((n) => n.message.includes(CORRUPT_TEXT)),
    `the distinct text ${CORRUPT_TEXT} is notified`);
  assertNoGenericWaiting(harness);
  const waits = harness.branch.filter((e) => e.customType === "loop-to-done.wait");
  assert.equal(waits.length, 1, "the original WAIT row is neither re-asked nor cleared");
  assert.equal(JSON.stringify(waits[0]), waitBefore, "the original WAIT row is byte-for-byte unchanged");
  assert.ok(!("humanReply" in (waits[0].data ?? {})), "no human reply is recorded");
  assert.equal(harness.branch.filter((e) => e.customType === "loop-to-done.state").length, 1,
    "the durable supervision state is unchanged");
  assert.equal(harness.appended.filter((e) => e.customType === "loop-to-done.wait").length, 0,
    "no wait row is appended");
  const noticed = harness.notices.filter((n) => n.message.includes(CORRUPT_TEXT)).length;
  assert.equal(noticed, expectedNotices, `exactly ${expectedNotices} corrupt notice(s) are emitted for this episode`);
}

async function armAtSessionStart(harness) {
  const factory = await loadFactory();
  harness.timers = makeTimers();
  installTimers(harness.timers);
  try {
    factory(harness.pi);
    harness.handlers.get("session_start")[0]({}, harness.ctx);
  } finally { restoreTimers(); }
}
async function settledEntry(harness) {
  harness.timers = harness.timers ?? makeTimers();
  installTimers(harness.timers);
  try { harness.handlers.get("agent_settled")[0]({ aborted: false }, harness.ctx); } finally { restoreTimers(); }
}
async function runCommand(harness) {
  harness.timers = harness.timers ?? makeTimers();
  installTimers(harness.timers);
  try { await harness.commands.get("loop-to-done").handler("", harness.ctx); } finally { restoreTimers(); }
}

async function assertEntryAndCommandHold(t, harness, expectedCalls) {
  const timersBeforeEntry = pendingTimers(harness.timers).length;
  await settledEntry(harness);
  assert.equal(pendingTimers(harness.timers).length, timersBeforeEntry,
    "the settled entry does not arm a new timer while the wait is corrupt");
  await runCommand(harness);
  assert.equal(pendingTimers(harness.timers).length, timersBeforeEntry,
    "the public command does not arm a new timer while the wait is corrupt");
  assertCorruptHold(t, harness, { expectedCalls, waitBefore: harness.waitBefore });
}

async function runInitialTimerCase(t, need, label) {
  const { sid, cycle } = caseIds();
  const branch = baseBranch(sid, cycle);
  const harness = makeHarness(branch, { sid, judge: continueResult });
  await armAtSessionStart(harness);
  assert.equal(pendingTimers(harness.timers).length, 1, "the initial timer is armed");
  assert.equal(harness.lastStatus("loop-to-done.phase"), "judging");
  if (need === "deadbeef") assert.ok(!branch.some((e) => e.id === need), "the cited need id exists nowhere");
  const wait = pushWait(branch, need, sid, cycle);
  if (need === "u1") {
    const cited = branch.find((e) => e.id === need);
    assert.equal(cited?.type, "message");
    assert.equal(cited.message.role, "user", "the cited id survives with the wrong role");
  }
  harness.waitBefore = JSON.stringify(wait);
  const timer = pendingTimers(harness.timers)[0];
  await fireTimer(harness.timers, timer);
  assertCorruptHold(t, harness, { expectedCalls: 0, waitBefore: harness.waitBefore });
  assert.match(label, /initial/);
  await assertEntryAndCommandHold(t, harness, 0);
}

async function runRetryCase(t, need, label) {
  const { sid, cycle } = caseIds();
  const branch = baseBranch(sid, cycle);
  const harness = makeHarness(branch, {
    sid,
    judge: (call) => {
      if (call === 1) throw new Error("mock supervisor transient failure");
      return continueResult();
    },
  });
  await armAtSessionStart(harness);
  assert.equal(pendingTimers(harness.timers).length, 1, "the initial timer is armed");
  const initial = pendingTimers(harness.timers)[0];
  await fireTimer(harness.timers, initial);
  assert.equal(harness.calls.length, 1, "the first legitimate attempt reached the supervisor and failed");
  assert.equal(harness.sends.length, 0, "the transient failure sent no continuation");
  assert.equal(pendingTimers(harness.timers).length, 1, "the real retry timer was armed after the transient failure");
  const retry = pendingTimers(harness.timers)[0];
  assert.equal(retry.ms, 30_000, "the retry timer uses the default initial retry interval");
  assert.equal(harness.lastStatus("loop-to-done.phase"), "retry:30", "the retry phase was actually set");
  if (need === "deadbeef") assert.ok(!branch.some((e) => e.id === need), "the cited need id exists nowhere");
  const wait = pushWait(branch, need, sid, cycle);
  if (need === "u1") {
    const cited = branch.find((e) => e.id === need);
    assert.equal(cited?.type, "message");
    assert.equal(cited.message.role, "user", "the cited id survives with the wrong role");
  }
  harness.waitBefore = JSON.stringify(wait);
  await fireTimer(harness.timers, retry);
  assertCorruptHold(t, harness, { expectedCalls: 1, waitBefore: harness.waitBefore });
  assert.match(label, /retry/);
  await assertEntryAndCommandHold(t, harness, 1);
}

test("B9-18 corrupt WAIT: a missing cited row at the initial armed timer is held", async (t) => {
  await runInitialTimerCase(t, "deadbeef", "missing row at the initial timer");
});

test("B9-18 corrupt WAIT: a wrong-role cited row at the initial armed timer is held", async (t) => {
  await runInitialTimerCase(t, "u1", "wrong role at the initial timer");
});

test("B9-18 corrupt WAIT: a missing cited row at retry after a transient failure is held", async (t) => {
  await runRetryCase(t, "deadbeef", "missing row at retry");
});

test("B9-18 corrupt WAIT: a wrong-role cited row at retry after a transient failure is held", async (t) => {
  await runRetryCase(t, "u1", "wrong role at retry");
});

test("B9-18 corrupt WAIT: an intact valid wait stays quiet", async (t) => {
  const { sid, cycle } = caseIds();
  const branch = baseBranch(sid, cycle);
  const harness = makeHarness(branch, { sid, judge: () => { throw new Error("a valid wait must not be judged"); } });
  const wait = pushWait(branch, "a1", sid, cycle);
  assert.equal(branch.find((e) => e.id === wait.data.waiting.need)?.message.role, "assistant",
    "the valid wait cites an assistant need row");
  await armAtSessionStart(harness);
  assert.equal(pendingTimers(harness.timers).length, 0, "a valid wait arms no timer");
  assert.equal(harness.calls.length, 0, "a valid wait is not sent to the supervisor");
  assert.equal(harness.sends.length, 0, "a valid wait sends no continuation");
  assert.equal(harness.lastStatus("loop-to-done.result"), WAITING_LABEL,
    "the intact wait keeps its existing quiet hold label");
  assert.ok(!harness.notices.some((n) => n.message.includes(CORRUPT_TEXT)),
    "an intact wait is not reported as corrupt");
  assert.equal(JSON.stringify(harness.branch.filter((e) => e.customType === "loop-to-done.wait")),
    JSON.stringify([wait]), "the intact wait is unchanged");
});

test("B9-18 corrupt WAIT: a repaired wait clears dedup and a later corruption warns once", async (t) => {
  const { sid, cycle } = caseIds();
  const branch = baseBranch(sid, cycle);
  const harness = makeHarness(branch, { sid, judge: continueResult });
  await armAtSessionStart(harness);
  const timer = pendingTimers(harness.timers)[0];
  const wait = pushWait(branch, "deadbeef", sid, cycle);
  harness.waitBefore = JSON.stringify(wait);
  await fireTimer(harness.timers, timer);
  assert.equal(timer.fired, true, "the initial timer callback actually fired");
  assertCorruptHold(t, harness, { expectedCalls: 0, waitBefore: harness.waitBefore });
  await assertEntryAndCommandHold(t, harness, 0);
  // Restore a binding reference on the same persisted row: the episode ends.
  wait.data.waiting.need = "a1";
  assert.equal(branch.find((e) => e.id === "a1")?.message.role, "assistant");
  await settledEntry(harness);
  assert.equal(harness.lastStatus("loop-to-done.result"), WAITING_LABEL,
    "the repaired wait returns to the ordinary quiet hold");
  assert.equal(harness.notices.filter((n) => n.message.includes(CORRUPT_TEXT)).length, 1,
    "repair does not re-send the corrupt notice");
  assert.equal(harness.calls.length, 0, "repair is not sent to the supervisor");
  assert.equal(harness.sends.length, 0, "repair sends no continuation");
  // Corruption after a valid read is a new episode: exactly one fresh warning.
  wait.data.waiting.need = "deadbeef";
  await settledEntry(harness);
  assert.equal(harness.lastStatus("loop-to-done.result"), CORRUPT_LABEL,
    "the later corruption shows the distinct label again");
  assert.equal(harness.notices.filter((n) => n.message.includes(CORRUPT_TEXT)).length, 2,
    "the later episode warns exactly once anew");
  assert.equal(harness.calls.length, 0, "the later corruption is not judged");
  assert.equal(harness.sends.length, 0, "the later corruption sends no continuation");
  assert.equal(harness.branch.filter((e) => e.customType === "loop-to-done.wait").length, 1,
    "the single original WAIT row is neither duplicated nor cleared");
});

// ---------------------------------------------------------------------------
// R1: one real Pi RPC control with two loopback-only mock clients.
// ---------------------------------------------------------------------------
function launcher() {
  if (process.env.PI_TEST_CLI) return [process.execPath, resolve(process.env.PI_TEST_CLI)];
  const command = process.env.PI_TEST_COMMAND || (windows
    ? execFileSync("where.exe", ["pi.cmd"], { cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim().split(/\r?\n/)[0]
    : "pi");
  if (!windows || !/\.(?:cmd|bat)$/i.test(command)) return [command];
  const dir = dirname(resolve(command));
  const install = join(dir, "..", "install");
  const managed = existsSync(join(dir, "pi-launcher.js"));
  const base = managed ? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim()) : dir;
  const pkg = join(base, "node_modules", "@earendil-works", "pi-coding-agent");
  const { bin } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  return [process.execPath, join(pkg, typeof bin === "string" ? bin : bin.pi)];
}
function childEnv(root) {
  const allow = new Set(["PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allow.has(key.toUpperCase())));
  return { ...env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TMP: root, TEMP: root, TMPDIR: root, PI_CODING_AGENT_DIR: root, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", NO_PROXY: "127.0.0.1,localhost", CI: "1" };
}

async function fixture(t, answer, judge) {
  const [command, ...launcherArgs] = launcher();
  const cwd = await mkdtemp(join(tmpdir(), "pi-b918-"));
  let cleanup;
  t.after(async () => {
    if (cleanup) return cleanup();
    try { if (server?.listening) await drainMock(); }
    finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const requests = [];
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages, model, reasoning_effort } = JSON.parse(Buffer.concat(chunks));
    seen.push({ model, reasoning_effort, messages });
    const prompt = messages.findLast((message) => message.role === "user").content;
    const text = typeof prompt === "string" ? prompt : prompt.map((part) => part.text).join("");
    if (model !== "gpt-6.2-sol") requests.push(text);
    const reply = model === "gpt-6.2-sol" ? await judge(JSON.parse(text)) : await answer(text, requests.length);
    if (res.destroyed) return;
    const chunk = { id: "mock", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await writeFile(join(cwd, "models.json"), JSON.stringify({ providers: {
    loopmock: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "mock" }] },
    cpa: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "gpt-6.2-sol", reasoning: true }] },
  } }));
  await writeFile(join(cwd, "settings.json"), JSON.stringify({ retry: { maxRetries: 1, baseDelayMs: 10 }, telemetry: false }));
  const args = ["--mode", "rpc", "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "--no-context-files", "--no-mcp", "--no-tools", "--provider", "loopmock", "--model", "mock", "--extension", extension];
  const child = spawn(command, [...launcherArgs, ...args], { cwd, env: childEnv(cwd), windowsHide: true, shell: false,
    stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise((resolveClosed) => child.once("close", (code, signal) => resolveClosed({ code, signal })));
  const running = () => child.pid && child.exitCode === null && child.signalCode === null;
  const events = [];
  const stdoutTail = [];
  let stderr = "";
  let childError;
  let stdinError;
  let rpcReady = false;
  child.on("error", (error) => { childError = error; });
  child.stdin.on("error", (error) => { stdinError = error; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    stdoutTail.push(line);
    if (stdoutTail.length > 8) stdoutTail.shift();
    if (line.startsWith("{")) events.push(JSON.parse(line));
  });
  function diagnostics({ code = child.exitCode, signal = child.signalCode } = {}) {
    return `Pi PID=${child.pid} exit=${code}, signal=${signal}\n${childError ?? stdinError ?? ""}\n${stderr}\n${stdoutTail.join("\n")}`;
  }
  let cleanupConfirmed = false;
  async function closePi() {
    child.stdin.end();
    const timeout = () => delay(3_000, null, { ref: false });
    let exit = await Promise.race([closed, timeout()]);
    if (exit === null) {
      let killError;
      try {
        if (running()) {
          if (windows) execFileSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
            cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 3_000, encoding: "utf8",
          });
          else if (!child.kill()) throw Error("Pi kill returned false");
        }
      } catch (error) { killError = error; }
      exit = await Promise.race([closed, timeout()]);
      cleanupConfirmed = exit !== null && !killError;
      throw new Error(`Pi missed its orderly shutdown deadline\n${diagnostics(exit ?? undefined)}`, { cause: killError });
    }
    cleanupConfirmed = true;
    assert.deepEqual(exit, { code: 0, signal: null }, diagnostics(exit));
    assert.ifError(childError);
    assert.ifError(stdinError);
  }
  async function drainMock() {
    const serverClosed = once(server, "close");
    server.close();
    if (!await Promise.race([serverClosed.then(() => true), delay(3_000, false, { ref: false })])) {
      server.closeAllConnections();
      await serverClosed;
      assert.fail(`Mock connections did not drain\n${diagnostics()}`);
    }
    if (windows) await delay(1_000);
  }
  cleanup = async () => {
    const failures = [];
    const attempt = async (step) => { try { await step(); } catch (error) { failures.push(error); } };
    await attempt(async () => {
      if (!rpcReady || !running()) return;
      const status = events.findLast((event) => event.method === "setStatus" && event.statusKey === "loop-to-done");
      if (status?.statusText === "● 自动续跑：已开启") await prompt("/stop-loop-to-done", "followUp");
      await rpc("abort");
    });
    await attempt(drainMock);
    await attempt(closePi);
    if (cleanupConfirmed) await attempt(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
    else failures.push(new Error(`Pi cleanup unconfirmed; retained ${cwd}`));
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, failures.map((error) => error.message).join("\n"), { cause: failures[0] });
  };
  async function waitFor(predicate, label) {
    for (let end = Date.now() + 8_000; Date.now() < end; await delay(10)) {
      const result = predicate();
      if (result) return result;
      if (!running() || childError || stdinError) break;
    }
    assert.fail(`No ${label}\n${diagnostics()}`);
  }
  let nextId = 0;
  async function rpc(type, rpcArgs = {}) {
    const id = String(++nextId);
    child.stdin.write(`${JSON.stringify({ id, type, ...rpcArgs })}\n`);
    const result = await waitFor(() => events.find((event) => event.type === "response" && event.id === id), `${type} response`);
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data;
  }
  const prompt = (message, streamingBehavior) => rpc("prompt", { message, streamingBehavior });
  const settled = (count) => waitFor(() => events.filter((event) => event.type === "agent_settled").length >= count, `${count} settled runs`);
  const expectLoopStatus = (statusText, key = /^[✓■]/.test(statusText) ? "loop-to-done.result" : "loop-to-done") => {
    const status = events.findLast((event) => event.type === "extension_ui_request"
      && event.method === "setStatus" && event.statusKey === key);
    assert.equal(status?.statusText, statusText);
  };
  const commands = (await rpc("get_commands")).commands.map((entry) => entry.name);
  assert.ok(commands.includes("loop-to-done") && commands.includes("stop-loop-to-done"));
  rpcReady = true;
  return { requests, seen, rpc, prompt, settled, expectLoopStatus, waitFor };
}

// ---------------------------------------------------------------------------
// R2: real Pi RPC over a synthetic persisted session (no historical journal).
// A deliberately missing optional question id keeps the same WAIT row but makes
// it corrupt. One same-process ctx.reload() must not warn twice. Restoring the
// original bytes and reading them in a separate process must restore the one
// bound WAIT without a model or main turn.
// ---------------------------------------------------------------------------
const PERSISTED_ID = "b9180000-0000-4000-8000-000000000100";
const PERSISTED_CYCLE = "91800001";
const PERSISTED_WAIT = "91800004";
const PERSISTED_NEED = "91800003";
const PERSISTED_THROUGH = "91800002";
function syntheticPersistedWait(cwd) {
  const timestamp = "2026-11-28T00:00:00.000Z";
  const question = "你同意周六维护窗口吗？";
  const entries = [
    { type: "session", version: 3, id: PERSISTED_ID, timestamp, cwd },
    // Include recorded thinking metadata so Pi does not migrate the test input at startup.
    { type: "thinking_level_change", id: "91800000", parentId: null, timestamp, thinkingLevel: "off" },
    { ...stateRow(PERSISTED_ID, PERSISTED_CYCLE), parentId: "91800000" },
    { type: "message", id: PERSISTED_THROUGH, parentId: PERSISTED_CYCLE, timestamp,
      message: { role: "user", content: [{ type: "text", text: "协调维护窗口。" }], timestamp: 1 } },
    { type: "message", id: PERSISTED_NEED, parentId: PERSISTED_THROUGH, timestamp,
      message: { role: "assistant", api: "openai-completions", provider: "loopmock", model: "mock", stopReason: "stop", timestamp: 2,
        content: [{ type: "text", text: `仍需用户批准周六维护窗口。\n${question}` }] } },
    { type: "custom", id: PERSISTED_WAIT, parentId: PERSISTED_NEED, timestamp, customType: "loop-to-done.wait",
      data: { sessionId: PERSISTED_ID, cycle: PERSISTED_CYCLE, waiting: { goal: PERSISTED_THROUGH, need: PERSISTED_NEED,
        through: PERSISTED_THROUGH, question: { id: PERSISTED_NEED, quote: question } } } },
  ];
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}
const CONTROLS_SOURCE = `export default pi => {
  pi.registerCommand('test-reload', { handler: async (_args, ctx) => { await ctx.reload(); } });
};
`;
const CONTROLS_SHA = "3f4a63ea5c5ca5e48d4c67b490b2a7da4c96dd00295bc08c3fa94ff2a9e7de95";

function corruptPersistedQuestion(text) {
  const lines = text.split("\n");
  const index = lines.findLastIndex((line) => line.includes('"loop-to-done.wait"'));
  assert.ok(index >= 0, "the saved journal has a WAIT row");
  const entry = JSON.parse(lines[index]);
  assert.equal(entry.id, PERSISTED_WAIT);
  assert.equal(entry.data?.sessionId, PERSISTED_ID);
  assert.equal(entry.data?.cycle, PERSISTED_CYCLE);
  assert.equal(entry.data?.waiting?.need, PERSISTED_NEED, "the need reference still binds");
  assert.equal(entry.data?.waiting?.question?.id, PERSISTED_NEED);
  assert.equal(entry.data?.waiting?.through, PERSISTED_THROUGH);
  const question = { ...entry.data.waiting.question };
  entry.data.waiting.question = { ...question, id: "deadbeef" };
  lines[index] = JSON.stringify(entry);
  return { text: lines.join("\n"), question };
}

function readPersistedWait(path) {
  const entries = readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
  const header = entries.find((entry) => entry.type === "session");
  const waits = entries.filter((entry) => entry.type === "custom" && entry.customType === "loop-to-done.wait");
  const last = waits.at(-1);
  const waiting = last?.data?.waiting;
  return { rows: entries.length, sessionId: header?.id ?? null, waits: waits.length,
    wait: waiting ? { entryId: last.id, goal: waiting.goal, need: waiting.need,
      question: waiting.question ? { id: waiting.question.id, quote: waiting.question.quote } : null,
      through: waiting.through, humanReply: last.data?.humanReply ?? null } : null };
}

async function startPersistedMock() {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks)); } catch { body = {}; }
    seen.push({ model: body.model ?? null, messages: body.messages?.length ?? 0 });
    const reply = body.model === "gpt-6.2-sol" ? JSON.stringify({ action: "pause" }) : "已记录。";
    if (res.destroyed) return;
    const chunk = { id: "mock", object: "chat.completion.chunk", created: 1, model: "mock" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: server.address().port, seen };
}

async function writeSessionAgent(root, port) {
  await mkdir(join(root, "sessions"), { recursive: true });
  await writeFile(join(root, "models.json"), JSON.stringify({ providers: {
    loopmock: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "mock" }] },
    cpa: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "gpt-6.2-sol", reasoning: true }] },
  } }));
  await writeFile(join(root, "settings.json"), JSON.stringify({ retry: { maxRetries: 1, baseDelayMs: 10 }, telemetry: false }));
}

function spawnPersistedPi(root, sessionPath, controlsPath) {
  const [command, ...launcherArgs] = launcher();
  const args = ["--mode", "rpc", "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "--no-context-files", "--no-mcp", "--no-tools", "--provider", "loopmock", "--model", "mock",
    "--extension", extension, "--extension", controlsPath, "--session", sessionPath];
  const child = spawn(command, [...launcherArgs, ...args], { cwd: root, env: childEnv(root), windowsHide: true,
    shell: false, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise((resolveClosed) => child.once("close", (code, signal) => resolveClosed({ code, signal })));
  const running = () => child.pid && child.exitCode === null && child.signalCode === null;
  const events = [];
  const stdoutTail = [];
  let stderr = "";
  let childError;
  let stdinError;
  child.on("error", (error) => { childError = error; });
  child.stdin.on("error", (error) => { stdinError = error; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", (line) => {
    stdoutTail.push(line);
    if (stdoutTail.length > 8) stdoutTail.shift();
    if (line.startsWith("{")) { try { events.push(JSON.parse(line)); } catch { } }
  });
  function diagnostics({ code = child.exitCode, signal = child.signalCode } = {}) {
    return `Pi PID=${child.pid} exit=${code}, signal=${signal}\n${childError ?? stdinError ?? ""}\n${stderr}\n${stdoutTail.join("\n")}`;
  }
  async function waitFor(predicate, label) {
    for (let end = Date.now() + 10_000; Date.now() < end; await delay(10)) {
      const result = predicate();
      if (result) return result;
      if (!running() || childError || stdinError) break;
    }
    assert.fail(`No ${label}\n${diagnostics()}`);
  }
  let nextId = 0;
  async function rpc(type, rpcArgs = {}) {
    const id = String(++nextId);
    child.stdin.write(`${JSON.stringify({ id, type, ...rpcArgs })}\n`);
    const result = await waitFor(() => events.find((event) => event.type === "response" && event.id === id), `${type} response`);
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data;
  }
  async function ready() {
    const names = (await rpc("get_commands")).commands.map((entry) => entry.name);
    assert.ok(names.includes("loop-to-done") && names.includes("test-reload"),
      "the product and control commands are registered");
  }
  let cleanupConfirmed = false;
  let closing;
  async function closePi() {
    child.stdin.end();
    const timeout = () => delay(3_000, null, { ref: false });
    let exit = await Promise.race([closed, timeout()]);
    if (exit === null) {
      let killError;
      try {
        if (running()) {
          if (windows) execFileSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
            cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 3_000, encoding: "utf8",
          });
          else if (!child.kill()) throw Error("Pi kill returned false");
        }
      } catch (error) { killError = error; }
      exit = await Promise.race([closed, timeout()]);
      if (exit === null || killError) {
        throw new Error(`Pi missed its orderly shutdown deadline\n${diagnostics(exit ?? undefined)}`, { cause: killError });
      }
    }
    cleanupConfirmed = true;
    assert.deepEqual(exit, { code: 0, signal: null }, diagnostics(exit));
    assert.ifError(childError);
    assert.ifError(stdinError);
  }
  return { child, events, rpc, waitFor, ready, close: () => closing ??= closePi(),
    get cleanupConfirmed() { return cleanupConfirmed; } };
}

const corruptNoticeCount = (pi) => pi.events.filter((event) => event.type === "extension_ui_request"
  && event.method === "notify" && typeof event.message === "string" && event.message.includes(CORRUPT_TEXT)).length;
const lastResultStatus = (pi) => pi.events.findLast((event) => event.type === "extension_ui_request"
  && event.method === "setStatus" && event.statusKey === "loop-to-done.result")?.statusText;

const judgeCount = (pi) => pi.seen.filter((request) => request.model === "gpt-6.2-sol").length;

test("B9-18 corrupt WAIT: no persisted wait still continues normally", async (t) => {
  let continued = false;
  const pi = await fixture(t, () => "已记录。", (view) => {
    const row = view.rows.filter((entry) => entry.role === "user").at(-1);
    if (!continued && row && !Object.hasOwn(view, "waiting")) {
      continued = true;
      const cover = view.rows.filter(r => r.role === "user" || r.role === "assistant").map(r => r.id);
      return JSON.stringify({ action: "continue", goal: row.id, evidence: cover.at(-1), humanPremise: "progress", cover });
    }
    return "pause";
  });
  await pi.prompt("/loop-to-done");
  await pi.prompt(GOAL);
  await pi.settled(1);
  await pi.waitFor(() => pi.requests.length >= 2, "the ordinary continuation");
  assert.deepEqual(pi.requests, [GOAL, "请继续推进。"], "true absence still continues once");
  assert.ok(judgeCount(pi) >= 1, "true absence reaches an ordinary judgement");
  pi.expectLoopStatus(undefined, "loop-to-done.result");
});

test("B9-18 corrupt WAIT: a persisted question corruption warns once across reload and repairs from disk", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "b918-persisted-"));
  let mock, active;
  t.after(async () => {
    const failures = [];
    if (active) {
      try { await active.close(); } catch (error) {
        failures.push(error);
        // Keep teardown evidence even if the runner reports the startup failure first.
        t.diagnostic(`${error.message}${error.cause ? `\n${error.cause}` : ""}`);
      }
    }
    if (mock?.server.listening) try {
      const serverClosed = once(mock.server, "close");
      mock.server.close();
      if (!await Promise.race([serverClosed.then(() => true), delay(3_000, false, { ref: false })])) {
        mock.server.closeAllConnections();
        await serverClosed;
      }
    } catch (error) { failures.push(error); }
    if (!active || active.cleanupConfirmed) {
      try { await rm(root, { recursive: true, force: true, maxRetries: 5 }); } catch (error) { failures.push(error); }
    } else {
      const error = new Error(`Pi PID=${active.child.pid} cleanup unconfirmed; retained ${root}`);
      t.diagnostic(error.message);
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "persisted-session cleanup failed", { cause: failures[0] });
  });
  const original = syntheticPersistedWait(root);
  const originalSha = createHash("sha256").update(original).digest("hex");
  const originalRows = original.trimEnd().split("\n").length;
  const { text: corruptText, question } = corruptPersistedQuestion(original);
  const sessionPath = join(root, "opening-trace.jsonl");
  const controlsPath = join(root, "test-session-controls.ts");
  mock = await startPersistedMock();
  await writeFile(controlsPath, CONTROLS_SOURCE);
  assert.equal(sha256(controlsPath), CONTROLS_SHA, "the control extension is the sealed template");
  await writeFile(sessionPath, corruptText);
  const corruptSha = sha256(sessionPath);
  await writeSessionAgent(root, mock.port);

  // Own the child before any startup RPC/assertion can reject.
  active = spawnPersistedPi(root, sessionPath, controlsPath);
  await active.ready();
  await active.waitFor(() => corruptNoticeCount(active) >= 1, "the corrupt-load notice");
  assert.equal(lastResultStatus(active), CORRUPT_LABEL, "the corrupt load shows the distinct label");
  assert.equal(corruptNoticeCount(active), 1, "the corrupt episode warns once on load");
  assert.equal(sha256(sessionPath), corruptSha, "loading the corrupt copy appends nothing");
  const marker = active.events.length;
  await active.rpc("prompt", { message: "/test-reload" });
  await active.waitFor(() => active.events.slice(marker).some((event) => event.type === "extension_ui_request"
    && event.method === "setStatus" && event.statusKey === "loop-to-done.result" && event.statusText === CORRUPT_LABEL),
    "the post-reload corrupt label");
  await delay(100);
  assert.equal(corruptNoticeCount(active), 1,
    "the same persisted corrupt episode does not warn again after same-process ctx.reload()");
  assert.equal(sha256(sessionPath), corruptSha, "the same-process reload appends nothing");
  const corruptView = readPersistedWait(sessionPath);
  assert.equal(corruptView.rows, originalRows);
  assert.equal(corruptView.sessionId, PERSISTED_ID, "the copied session lineage is preserved");
  assert.equal(corruptView.waits, 1, "the original WAIT row is still the only one");
  assert.equal(corruptView.wait.question.id, "deadbeef", "the optional question reference is the corrupt span");
  assert.equal(corruptView.wait.need, PERSISTED_NEED, "the need reference still binds");
  assert.equal(corruptView.wait.through, PERSISTED_THROUGH, "the through row is unchanged");
  assert.equal(corruptView.wait.humanReply, null, "no human reply was recorded");
  assert.equal(mock.seen.length, 0, "the corrupt reload made no model request");
  await active.close();
  active = undefined;

  // Repair only the isolated copy: restore the original bytes and re-read them
  // from disk in a separate process. This is not claimed as a same-process reload.
  await writeFile(sessionPath, original);
  assert.equal(sha256(sessionPath), originalSha, "the repaired copy is byte-for-byte the synthetic original");
  active = spawnPersistedPi(root, sessionPath, controlsPath);
  await active.ready();
  await active.waitFor(() => lastResultStatus(active) === WAITING_LABEL, "the repaired quiet wait");
  await delay(100);
  assert.equal(corruptNoticeCount(active), 0, "a valid bound wait is not reported as corrupt");
  assert.equal(sha256(sessionPath), originalSha, "the separate-process readback adds no row");
  const validView = readPersistedWait(sessionPath);
  assert.equal(validView.rows, originalRows);
  assert.equal(validView.sessionId, PERSISTED_ID, "the repaired readback keeps the lineage");
  assert.equal(validView.waits, 1, "the repaired readback keeps exactly one WAIT");
  assert.equal(validView.wait.entryId, PERSISTED_WAIT);
  assert.equal(validView.wait.goal, PERSISTED_THROUGH);
  assert.equal(validView.wait.need, PERSISTED_NEED);
  assert.equal(validView.wait.question.id, PERSISTED_NEED);
  assert.equal(validView.wait.question.quote, question.quote, "the original question quote is restored");
  assert.equal(validView.wait.through, PERSISTED_THROUGH);
  assert.equal(validView.wait.humanReply, null, "no end-user approval was sent or recorded");
  assert.equal(mock.seen.length, 0, "the repaired readback made no model request");
  await active.close();
  active = undefined;
});
