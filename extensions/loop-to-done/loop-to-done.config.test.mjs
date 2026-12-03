import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The extension is a single runtime-dependency-free file, so the settings reader
// can be imported directly. Run with `node --experimental-strip-types --test`.
const { DEFAULTS, loadConfig, policy, hasDirectPermissionCitation } = await import("./loop-to-done.ts");

const sentence = "样张原文不变。";
const namedSentence = 'Sample "A" remains unchanged.';
for (const [name, source, quote = sentence] of [
  ["plain prose", sentence],
  ["separate paragraph with CRLF", `Other context.\r\n\r\n  ${sentence}\r\n`],
  ["two sentences on one line", `Other context. ${sentence}`],
  ["prose after a closed code block", `~~~text\nSample document\n~~~\n\n${sentence}`],
  ["prose after a closed tilde block with a literal delimiter in its info string and body", `~~~text "\nSample document ‘\n~~~\n\n${sentence}`],
  ["prose after a longer backtick closer", '```text\r\nSample document "\r\n````\r\n\r\n' + sentence],
  ["prose after a closed block quote", `> Sample document.\n\n${sentence}`],
  ["prose after indented code with a literal delimiter", `    Sample 🐾 "\r\n    File contents\r\n\r\n  ${sentence}`],
  ["prose after tab-indented code with a literal delimiter", `\tSample <!--\n\n${sentence}`],
  ["prose after a block quote with a literal delimiter", `> Sample 「\n\n${sentence}`],
  ["prose after a lazy quote continuation with a literal delimiter", `> Sample 🐾\r\nContinued “\r\n\r\n  ${sentence}`],
  ["a literal name in direct prose", namedSentence, namedSentence],
  ["direct wording also shown in a separate code block", '```text\n' + sentence + '\n```\n\n' + sentence],
]) test(`permission evidence recognizes direct prose: ${name}`, () => {
  assert.equal(hasDirectPermissionCitation(source, quote), true);
});

for (const [name, source] of [
  ["a backtick fence", '```text\n' + sentence + '\n```'],
  ["a tilde fence", `~~~~text\r\n${sentence}\r\n~~~~`],
  ["a shorter fence marker does not close a tilde fence", `~~~~text\nSample document "\n~~~\n\n${sentence}`],
  ["an indented code block", `    ${sentence}`],
  ["a block quote", `> Other context. ${sentence}`],
  ["a lazy quote continuation", `> Other context.\n${sentence}`],
  ["an actual unclosed quotation across indented code", `Notes: “Other context.\n\n    Sample document\n\n${sentence}`],
  ["an actual unclosed quotation across a block quote", `Notes: "Other context.\n\n> Sample document.\n\n${sentence}`],
  ["an HTML quote", `<blockquote>\n${sentence}\n</blockquote>`],
  ["an HTML comment", `<!--\n${sentence}\n-->`],
  ["quoted prose over several lines", `Notes: “Other context.\n${sentence}\n”`],
  ["an unclosed quotation", `Notes: "Other context.\n${sentence}`],
  ["an actual unclosed quotation is not closed by code", `Notes: "Other context.\n\n~~~text\n"\n~~~\n\n${sentence}`],
  ["an inline quotation", `Notes: "Other context. ${sentence}"`],
  ["an inline code span", 'Notes: `Other context. ' + sentence + '`'],
  ["an example section", `### Example\n\n${sentence}`],
  ["an example label", `示例：\n${sentence}`],
  ["an example introduced in prose", `For example, consider this wording.\n${sentence}`],
  ["an example introduced mid-line", `Context. For example, consider this wording. ${sentence}`],
  ["a pasted excerpt", `Pasted excerpt:\n${sentence}`],
  ["a semicolon does not end demonstration framing", `下面是一段演示稿；${sentence}`],
  ["an ASCII semicolon does not end paste framing", `Here is some pasted text; ${sentence}`],
  ["hypothetical phrasing", `假设用户这样写。${sentence}`],
]) test(`permission evidence excludes non-operative text: ${name}`, () => {
  assert.equal(hasDirectPermissionCitation(source, sentence), false);
});

test("permission evidence requires an exact source clause", () => {
  assert.equal(hasDirectPermissionCitation(namedSentence, 'sample "A" remains unchanged.'), false);
  assert.equal(hasDirectPermissionCitation(sentence, "原文不变。"), false);
});

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-loop-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { agentDir, cwd };
}

test("without a file every value is the built-in default", async (t) => {
  const { agentDir, cwd } = await sandbox(t);
  assert.deepEqual(loadConfig({ agentDir, cwd, trusted: true }), DEFAULTS);
});

test("the agent-dir file sets values, and a broken value keeps only its own default", async (t) => {
  const { agentDir, cwd } = await sandbox(t);
  await writeFile(join(agentDir, "loop-to-done.json"), JSON.stringify({
    model: "gpt-6.2-sol-mini",
    reasoning: "high",
    maxTokens: 1200,
    autoStart: true,
    // The rest are wrong on purpose: each falls back on its own.
    requestTimeoutMs: 1,
    initialRetryMs: "30000",
    snapshotBudgetChars: 999999,
    policyAppend: 42,
  }));

  const config = loadConfig({ agentDir, cwd });
  assert.equal(config.model, "gpt-6.2-sol-mini");
  assert.equal(config.reasoning, "high");
  assert.equal(config.maxTokens, 1200);
  assert.equal(config.autoStart, true);
  assert.equal(config.requestTimeoutMs, DEFAULTS.requestTimeoutMs);
  assert.equal(config.initialRetryMs, DEFAULTS.initialRetryMs);
  assert.equal(config.snapshotBudgetChars, DEFAULTS.snapshotBudgetChars);
  assert.equal(config.policyAppend, DEFAULTS.policyAppend);
});

test("a project file refines the agent-dir one, but only for a trusted folder", async (t) => {
  const { agentDir, cwd } = await sandbox(t);
  await writeFile(join(agentDir, "loop-to-done.json"), JSON.stringify({ maxTokens: 2000, reasoning: "low" }));
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi", "loop-to-done.json"), JSON.stringify({ maxTokens: 4000 }));

  const trusted = loadConfig({ agentDir, cwd, trusted: true });
  assert.equal(trusted.maxTokens, 4000, "the project file wins");
  assert.equal(trusted.reasoning, "low", "keys the project leaves alone come from the agent dir");

  const untrusted = loadConfig({ agentDir, cwd, trusted: false });
  assert.equal(untrusted.maxTokens, 2000, "an untrusted folder's file is ignored");
});

test("a file that does not parse reads as no file at all", async (t) => {
  const { agentDir, cwd } = await sandbox(t);
  await writeFile(join(agentDir, "loop-to-done.json"), "{ not json");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(join(cwd, ".pi", "loop-to-done.json"), "[1, 2]");
  assert.deepEqual(loadConfig({ agentDir, cwd, trusted: true }), DEFAULTS);
});

test("a retry cap below the first wait is raised to it, so the backoff never shrinks", async (t) => {
  const { agentDir, cwd } = await sandbox(t);
  await writeFile(join(agentDir, "loop-to-done.json"), JSON.stringify({ initialRetryMs: 120000, maxRetryMs: 60000 }));
  const config = loadConfig({ agentDir, cwd });
  assert.equal(config.initialRetryMs, 120000);
  assert.equal(config.maxRetryMs, 120000);
});

test("the built-in policy distinguishes complete human-only evidence from a verification gap", () => {
  const text = policy(DEFAULTS);
  assert.match(text, /四项证据齐全且能引用[^。]*只差用户本人[^。]*选 wait-human[^。]*不选 verify/);
  assert.match(text, /证据缺失、冲突或解除者不明时核实，不询问用户、不报终态/);
});

test("policyAppend is appended to the built-in policy and never replaces it", async (t) => {
  const { agentDir, cwd } = await sandbox(t);
  const base = policy(loadConfig({ agentDir, cwd }));
  await writeFile(join(agentDir, "loop-to-done.json"), JSON.stringify({ policyAppend: "本仓库只允许改动 src/。" }));
  const appended = policy(loadConfig({ agentDir, cwd }));
  assert.ok(appended.startsWith(base), "the built-in policy is still there");
  assert.match(appended, /本仓库只允许改动 src\/。/);
  assert.ok(appended.length > base.length);
});
