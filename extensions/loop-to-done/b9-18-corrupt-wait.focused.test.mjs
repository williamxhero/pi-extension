// B9-18 corrupt persisted WAIT — standalone focused harness.
//
// Six cases, exactly as allowlisted in the TEMP preflight receipt:
//   F1 missing cited row at the initial armed timer
//   F2 wrong-role cited row at the initial armed timer
//   F3 missing cited row at retry after a legitimate transient failure
//   F4 wrong-role cited row at retry after a legitimate transient failure
//   F5 intact valid WAIT stays quiet
//   R1 no persisted WAIT still continues normally through real Pi RPC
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
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const SID = "b9180000-0000-4000-8000-000000000001";
const CYCLE = "b918cycle0001";
const GOAL = "在当前项目内交付并验证导出功能。";
const ASSISTANT = "已检查导出代码与验证步骤。";
const CORRUPT_TEXT = "等待记录损坏，已暂停";
const CORRUPT_LABEL = `● 自动续跑：${CORRUPT_TEXT}`;
const WAITING_LABEL = "● 自动续跑：等待用户决定";

const SAFE_AGENT_DIR = await mkdtemp(join(tmpdir(), "b918-agent-"));
const SAFE_CWD = await mkdtemp(join(tmpdir(), "b918-cwd-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = SAFE_AGENT_DIR;
after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(SAFE_AGENT_DIR, { recursive: true, force: true, maxRetries: 5 });
  await rm(SAFE_CWD, { recursive: true, force: true, maxRetries: 5 });
});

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

function stateRow() {
  return { type: "custom", customType: "loop-to-done.state", id: CYCLE, parentId: null, timestamp: "2026-11-28T00:00:00.000Z",
    data: { sessionId: SID, status: "on", enabled: true } };
}
function baseBranch() {
  return [
    stateRow(),
    { type: "message", id: "u1", parentId: CYCLE, timestamp: "2026-11-28T00:00:01.000Z",
      message: { role: "user", content: GOAL, timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-28T00:00:02.000Z",
      message: { role: "assistant", content: ASSISTANT, stopReason: "stop", timestamp: 2 } },
  ];
}
function pushWait(branch, need) {
  const row = { type: "custom", customType: "loop-to-done.wait", id: "w1", parentId: branch.at(-1).id,
    timestamp: "2026-11-28T00:00:03.000Z",
    data: { sessionId: SID, cycle: CYCLE, waiting: { goal: "u1", need, through: "u1" } } };
  branch.push(row);
  return row;
}

function makeHarness(branch, options = {}) {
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
      getSessionId: () => SID,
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
  return { content: [{ type: "text", text: JSON.stringify({ action: "continue", goal: "u1" }) }], stopReason: "stop" };
}

function assertNoGenericWaiting(harness) {
  assert.ok(!(harness.statuses.get("loop-to-done.result") ?? []).includes(WAITING_LABEL),
    "corrupt is not displayed as the ordinary waiting-user hold");
  assert.ok(!harness.notices.some((n) => n.message.includes("等待用户决定")),
    "corrupt is not announced as the ordinary waiting-user hold");
}

function assertCorruptHold(t, harness, { expectedCalls, waitBefore }) {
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

async function assertEntryAndCommandHold(t, harness) {
  const timersBeforeEntry = pendingTimers(harness.timers).length;
  await settledEntry(harness);
  assert.equal(pendingTimers(harness.timers).length, timersBeforeEntry,
    "the settled entry does not arm a new timer while the wait is corrupt");
  await runCommand(harness);
  assert.equal(pendingTimers(harness.timers).length, timersBeforeEntry,
    "the public command does not arm a new timer while the wait is corrupt");
  assertCorruptHold(t, harness, { expectedCalls: harness.calls.length, waitBefore: harness.waitBefore });
}

async function runInitialTimerCase(t, need, label) {
  const branch = baseBranch();
  const harness = makeHarness(branch, { judge: continueResult });
  await armAtSessionStart(harness);
  assert.equal(pendingTimers(harness.timers).length, 1, "the initial timer is armed");
  assert.equal(harness.lastStatus("loop-to-done.phase"), "judging");
  if (need === "deadbeef") assert.ok(!branch.some((e) => e.id === need), "the cited need id exists nowhere");
  const wait = pushWait(branch, need);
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
  await assertEntryAndCommandHold(t, harness);
}

async function runRetryCase(t, need, label) {
  const branch = baseBranch();
  const harness = makeHarness(branch, {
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
  const wait = pushWait(branch, need);
  if (need === "u1") {
    const cited = branch.find((e) => e.id === need);
    assert.equal(cited?.type, "message");
    assert.equal(cited.message.role, "user", "the cited id survives with the wrong role");
  }
  harness.waitBefore = JSON.stringify(wait);
  await fireTimer(harness.timers, retry);
  assertCorruptHold(t, harness, { expectedCalls: 1, waitBefore: harness.waitBefore });
  assert.match(label, /retry/);
  await assertEntryAndCommandHold(t, harness);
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
  const branch = baseBranch();
  const harness = makeHarness(branch, { judge: () => { throw new Error("a valid wait must not be judged"); } });
  const wait = pushWait(branch, "a1");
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
const [command, ...launcherArgs] = launcher();

function childEnv(extra) {
  const allow = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "APPDATA",
    "LOCALAPPDATA", "ComSpec", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"];
  const env = {};
  for (const key of allow) if (process.env[key] !== undefined) env[key] = process.env[key];
  return Object.assign(env, extra);
}

async function fixture(t, answer, judge) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-b918-"));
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
  const env = childEnv({
    PI_CODING_AGENT_DIR: cwd, PI_CODING_AGENT_SESSION_DIR: join(cwd, "sessions"),
    PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", CI: "1",
  });
  const child = spawn(command, [...launcherArgs, ...args], { cwd, env, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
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
    if (windows && running()) await delay(1_000);
  }
  t.after(async () => {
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
  });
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

const judgeCount = (pi) => pi.seen.filter((request) => request.model === "gpt-6.2-sol").length;

test("B9-18 corrupt WAIT: no persisted wait still continues normally", async (t) => {
  let continued = false;
  const pi = await fixture(t, () => "已记录。", (view) => {
    const row = view.rows.filter((entry) => entry.role === "user").at(-1);
    if (!continued && row && !Object.hasOwn(view, "waiting")) {
      continued = true;
      return JSON.stringify({ action: "continue", goal: row.id });
    }
    return "pause";
  });
  await pi.prompt("/loop-to-done");
  await pi.prompt(GOAL);
  await pi.settled(1);
  await pi.waitFor(() => pi.requests.length >= 2, "the ordinary continuation");
  assert.deepEqual(pi.requests, [GOAL, "请继续推进。"], "true absence still continues once");
  assert.equal(judgeCount(pi), 1, "true absence reaches exactly one ordinary judgement");
  pi.expectLoopStatus(undefined, "loop-to-done.result");
});
