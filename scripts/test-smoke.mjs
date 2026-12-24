// Smoke test without a game (F-051): checks that the built or packed server starts, answers MCP and exits.
//
//   npm run build
//   npm run test:smoke                                   # dist/main.js of this checkout
//   npm run test:smoke -- <dir>/node_modules/<package>/dist/main.js   # an installed package or an unpacked .mcpb
//   node scripts/test-smoke.mjs --pack-report <file with the output of npm pack --json>
//   node scripts/test-smoke.mjs --compare-lock <install dir> [lockfile]
//
// The server under test only ever sees 127.0.0.1 and a port this script has just closed, so no game server answers.
// Every child gets only the SDK's default environment, so an OPENROUTER_API_KEY set for the developer or in CI is not
// passed on. One PASS or FAIL line per check; after any FAIL, the last 40 stderr lines of each child and exit code 1.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const STDERR_TAIL = 40;
const CLIENT_INFO = { name: 'minecraft-smoke-test', version: '1.0.0' };
const CONNECT_ERROR_PREFIX = 'Cannot connect to Minecraft server at 127.0.0.1:';
// The packages whose versions the code depends on (E-025): bot._client packets, pathfinder internals, fixed data tables.
const PROTOCOL_STACK = /^(mineflayer|mineflayer-pathfinder|minecraft-data|minecraft-protocol|prismarine-.+)$/;

let failed = false;
const outputs = [];

function report(ok, name, detail) {
  if (ok) {
    console.log(`PASS ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    failed = true;
    console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
  }
  return ok;
}

function onLines(stream, onLine) {
  let partial = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    const parts = (partial + chunk).split(/\r?\n/);
    partial = parts.pop();
    for (const line of parts) onLine(line);
  });
  return () => partial;
}

// Keeps the last lines a child wrote to stderr, to show why a check failed.
function captureStderr(label, stream) {
  const capture = { label, lines: [], partial: () => '' };
  outputs.push(capture);
  capture.partial = onLines(stream, line => {
    capture.lines.push(line);
    if (capture.lines.length > STDERR_TAIL) capture.lines.shift();
  });
}

function printStderrTails() {
  for (const { label, lines, partial } of outputs) {
    const tail = (partial() ? [...lines, partial()] : lines).slice(-STDERR_TAIL);
    console.error(`--- last ${STDERR_TAIL} stderr lines of ${label} ---`);
    console.error(tail.length > 0 ? tail.join('\n') : '(nothing)');
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function responseText(result) {
  return (result.content ?? [])
    .filter(item => item.type === 'text')
    .map(item => item.text)
    .join('\n');
}

function firstLine(text) {
  return text.split('\n')[0];
}

// A port nothing listens on: the bot's connection is refused at once instead of waiting for a timeout.
async function closedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// Runs the entry once with node:child_process and only the SDK's default environment; resolves when it exits, or with
// timedOut after `ms` (the child is then killed). stdin stays an open pipe, as an MCP client leaves it, so a server that
// waits on stdin instead of exiting runs into the deadline.
function runCli(entry, args, label, ms) {
  const child = spawn(process.execPath, [entry, ...args], {
    env: getDefaultEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdin.on('error', () => {});
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  captureStderr(label, child.stderr);
  child.stderr.on('data', chunk => { stderr += chunk; });
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ timedOut: true, code: null, stdout, stderr });
    }, ms);
    // 'close' rather than 'exit': by then stdout and stderr have been read to the end.
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ timedOut: false, code, stdout, stderr });
    });
  });
}

function exitDetail(run) {
  return run.timedOut ? 'still running at the deadline' : `exit code ${run.code}`;
}

// The command line (E-023): --help and --version print and exit with 0; a wrong argument stops the server with one
// stderr line and exit code 1 before it connects anywhere.
async function checkCommandLine(entry, pkg) {
  const command = pkg.name.replace(/^@[^/]+\//, '');

  const help = await runCli(entry, ['--help'], 'the --help run', 15000);
  const helpMissing = ['--port', 'OPENROUTER_API_KEY'].filter(text => !help.stdout.includes(text));
  report(
    help.code === 0 && helpMissing.length === 0,
    '--help exits with 0 and lists --port and OPENROUTER_API_KEY',
    help.code === 0 ? (helpMissing.length > 0 ? `stdout lacks ${helpMissing.join(' and ')}` : undefined) : exitDetail(help)
  );

  const version = await runCli(entry, ['--version'], 'the --version run', 15000);
  report(
    version.code === 0 && version.stdout.trim() === pkg.version,
    '--version prints the version of package.json',
    `${exitDetail(version)}, printed ${JSON.stringify(version.stdout.trim())}, package.json has ${pkg.version}`
  );

  const badPort = await runCli(entry, ['--port', '0'], 'the --port 0 run', 15000);
  const badPortLines = badPort.stderr.split(/\r?\n/).filter(line => line !== '');
  report(
    badPort.code === 1 && badPort.stderr.includes('Invalid --port') &&
      badPortLines.length === 1 && badPortLines[0].startsWith(`${command}: `),
    `--port 0 exits with 1 and one stderr line "${command}: Invalid --port ..."`,
    `${exitDetail(badPort)}, ${badPortLines.length} stderr line(s): ${badPortLines.slice(0, 2).join(' | ')}`
  );

  // A listening port shows that an unknown argument stops the server before the bot connects.
  let connections = 0;
  const listener = createServer(socket => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = listener.address();
    const unknown = await runCli(entry, ['--host', '127.0.0.1', '--port', String(port), '--hots', 'x'], 'the --hots x run', 2000);
    report(
      unknown.code === 1 && unknown.stderr.includes('Unknown argument') && connections === 0,
      '--hots x exits with 1 within 2 s, says "Unknown argument" and never connects',
      `${exitDetail(unknown)}, ${connections} connection(s), stderr: ${unknown.stderr.trim().split(/\r?\n/)[0] ?? ''}`
    );
  } finally {
    await new Promise(resolve => listener.close(resolve));
  }
}

async function checkMcp(entry, args, pkg) {
  const client = new Client(CLIENT_INFO);
  // No env: the transport then passes only getDefaultEnvironment(), without OPENROUTER_API_KEY.
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, ...args], stderr: 'pipe' });
  captureStderr('the MCP session', transport.stderr);
  // A stdout line that is not JSON-RPC reaches onerror: JSON.parse or the message schema throws on it.
  const transportErrors = [];
  client.onerror = error => transportErrors.push(error);

  try {
    try {
      await client.connect(transport, { timeout: 15000 });
      report(true, 'initialize within 15 s');
    } catch (error) {
      report(false, 'initialize within 15 s', error.message);
      return;
    }

    // F-051 compares serverInfo with the package.json beside the entry. main.ts takes both from package-info.js (F-049,
    // E-024), so a packaging error that loses package.json or ships a different one fails here.
    const serverInfo = client.getServerVersion();
    const expectedName = pkg.name.replace(/^@[^/]+\//, '');
    report(
      serverInfo?.name === expectedName && serverInfo?.version === pkg.version,
      'serverInfo matches package.json',
      `got ${serverInfo?.name} ${serverInfo?.version}, package.json has ${expectedName} ${pkg.version}`
    );
    await checkInstructions(entry, client);

    try {
      const { tools } = await client.listTools(undefined, { timeout: 10000 });
      report(tools.length > 0, 'tools/list is not empty', `${tools.length} tools`);
      const names = tools.map(tool => tool.name);
      const duplicates = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
      report(duplicates.length === 0, 'tool names are unique', duplicates.length > 0 ? duplicates.join(', ') : undefined);
      const incomplete = tools
        .filter(tool => !(typeof tool.description === 'string' && tool.description.trim()) || tool.inputSchema?.type !== 'object')
        .map(tool => tool.name);
      report(
        incomplete.length === 0,
        'every tool has a description and an input schema',
        incomplete.length > 0 ? incomplete.join(', ') : undefined
      );
      await checkToolList(entry, tools);
    } catch (error) {
      report(false, 'tools/list', error.message);
    }

    await checkConnectionError(client);
  } finally {
    // Only the lines that failed to parse, taken before close: pipe errors from a dying child say nothing about what
    // was on stdout.
    const errors = transportErrors.filter(error => error instanceof SyntaxError || error?.name === 'ZodError');
    report(
      errors.length === 0,
      'stdout carries only JSON-RPC',
      errors.length > 0
        ? errors.slice(0, 3).map(error => (error.name === 'ZodError' ? 'a JSON line that is not JSON-RPC' : error.message)).join(' | ')
        : undefined
    );
    await client.close();
  }
}

// F-056 (E-045): the instructions in the initialize result must be the SERVER_INSTRUCTIONS of server-instructions.js
// beside the entry, which main.ts passes to McpServer; this covers that wiring, which the unit tests only read.
async function checkInstructions(entry, client) {
  const file = path.join(path.dirname(entry), 'server-instructions.js');
  let expected;
  try {
    // A file URL: import() takes no bare absolute path on Windows.
    ({ SERVER_INSTRUCTIONS: expected } = await import(pathToFileURL(file).href));
    if (typeof expected !== 'string' || expected === '') throw new Error('SERVER_INSTRUCTIONS is not a text');
  } catch (error) {
    report(false, 'server-instructions.js beside the entry', `${file}: ${error.message}`);
    return;
  }
  const got = client.getInstructions();
  report(
    got === expected,
    'initialize gives the SERVER_INSTRUCTIONS of server-instructions.js',
    got === expected ? `${expected.length} characters` : got === undefined ? 'the server gave no instructions' : `got ${got.length} characters that differ`
  );
}

// F-055 (E-044): tool-annotations.js beside the entry is the source of the tool list, so a packed or installed server
// is held to its own. The listed names must be exactly its TOOL_NAMES, and every tool must have a title and
// annotations. The number of tools stays unwritten here.
async function checkToolList(entry, tools) {
  // First, as it needs no TOOL_NAMES: a package without tool-annotations.js still says which tools lack them.
  const bare = tools
    .filter(tool => !(typeof tool.title === 'string' && tool.title.trim()) || typeof tool.annotations !== 'object' || tool.annotations === null)
    .map(tool => tool.name);
  report(bare.length === 0, 'every tool has a title and annotations', bare.length > 0 ? listSome(bare) : undefined);

  const file = path.join(path.dirname(entry), 'tool-annotations.js');
  let expected;
  try {
    // A file URL: import() takes no bare absolute path on Windows.
    ({ TOOL_NAMES: expected } = await import(pathToFileURL(file).href));
    if (!Array.isArray(expected) || expected.length === 0) throw new Error('TOOL_NAMES is not a list of names');
  } catch (error) {
    report(false, 'tool-annotations.js beside the entry', `${file}: ${error.message}`);
    return;
  }
  const listed = new Set(tools.map(tool => tool.name));
  const wanted = new Set(expected);
  const missing = expected.filter(name => !listed.has(name));
  const extra = [...listed].filter(name => !wanted.has(name));
  const problems = [
    missing.length > 0 ? `missing: ${listSome(missing)}` : '',
    extra.length > 0 ? `not in TOOL_NAMES: ${listSome(extra)}` : '',
    wanted.size !== expected.length ? 'TOOL_NAMES has duplicates' : ''
  ].filter(Boolean);
  report(
    problems.length === 0,
    'tools/list names exactly the TOOL_NAMES of tool-annotations.js',
    problems.length > 0 ? problems.join('; ') : `${expected.length} tools`
  );
}

// With nothing listening, a tool call must come back as the fixed connection error that E-028 and users rely on.
async function checkConnectionError(client) {
  const name = 'get-position reports the connection error within 20 s';
  const deadline = Date.now() + 20000;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      report(false, name, 'only "Bot is connecting" until the deadline');
      return;
    }
    let result;
    try {
      // A call made while the bot is disconnected waits for one reconnect attempt (about 7 s) before it answers.
      result = await client.callTool({ name: 'get-position', arguments: {} }, undefined, { timeout: remaining });
    } catch (error) {
      report(false, name, error.message);
      return;
    }
    const text = responseText(result);
    if (result.isError && text.startsWith(CONNECT_ERROR_PREFIX)) {
      report(true, name, firstLine(text));
      return;
    }
    // An attempt may still be under way; the contract counts this answer as normal.
    if (result.isError && text.startsWith('Bot is connecting')) {
      await sleep(500);
      continue;
    }
    report(false, name, `${result.isError ? 'error' : 'success'}: ${firstLine(text)}`);
    return;
  }
}

// E-058: the bot joins at the first tool call. A client that only starts the server and lists the tools, as the spare copy
// that Claude Desktop starts does, never reaches the game. The port listens, so every attempt to join is counted.
async function checkJoinsOnFirstCall(entry) {
  const name = 'the server connects to the game at the first tool call, not before';
  let connections = 0;
  const listener = createServer(socket => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const client = new Client(CLIENT_INFO);
  const args = ['--host', '127.0.0.1', '--port', String(listener.address().port), '--username', 'SmokeTest'];
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, ...args], stderr: 'pipe' });
  captureStderr('the first-call run', transport.stderr);
  try {
    await client.connect(transport, { timeout: 15000 });
    await client.listTools(undefined, { timeout: 10000 });
    await sleep(1500);
    const before = connections;
    await client.callTool({ name: 'get-position', arguments: {} }, undefined, { timeout: 20000 });
    report(before === 0 && connections > 0, name, `${before} connection(s) before the call, ${connections} after`);
  } catch (error) {
    report(false, name, error.message);
  } finally {
    await client.close();
    await new Promise(resolve => listener.close(resolve));
  }
}

// The self-check (E-042): on a port nothing listens on, --check joins nowhere. It exits with 1 within 10 s, and stdout
// holds only its report: lines that start with OK, WARN or FAIL, then Ready or Not ready, never JSON-RPC. The FAIL line
// carries the E-028 explanation.
async function checkSelfCheck(entry, args, port) {
  const run = await runCli(entry, ['--check', ...args], 'the --check run', 10000);
  const lines = run.stdout.split(/\r?\n/).filter(line => line !== '');
  const strays = lines.filter(line => !/^(OK |WARN |FAIL |Ready: |Not ready: )/.test(line));
  const explained = lines.some(line => line.startsWith('FAIL ') && line.includes(`Nothing is listening on 127.0.0.1:${port}`));
  const problems = [
    lines.length === 0 ? 'nothing on stdout' : '',
    strays.length > 0 ? `not a report line: ${strays.slice(0, 2).join(' | ')}` : '',
    lines.length > 0 && !explained ? 'no FAIL line saying "Nothing is listening on 127.0.0.1:<port>"' : ''
  ].filter(Boolean);
  report(
    run.code === 1 && problems.length === 0,
    '--check on a closed port exits with 1 within 10 s, and stdout is only the report, with the FAIL of E-028',
    [exitDetail(run), `${lines.length} stdout line(s)`, ...problems].join(', ')
  );
}

// node:child_process rather than the SDK: Client.close() gives no exit code and sends SIGTERM after 2 s.
async function checkShutdown(entry, args) {
  const name = 'exits with 0 within 5 s after stdin closes';
  const child = spawn(process.execPath, [entry, ...args], {
    env: getDefaultEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe']
  });
  captureStderr('the shutdown run', child.stderr);
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  // The startup line "<command> v<version>, tested with Minecraft ..." (E-024) comes once stdio is being served.
  const started = new Promise(resolve => {
    onLines(child.stderr, line => {
      if (/ v\d+\.\d+\.\d+\S*, tested with Minecraft /.test(line)) resolve();
    });
  });
  child.stdin.on('error', () => {});

  try {
    const first = await withTimeout(Promise.race([started.then(() => null), exited]), 15000, 'the startup line on stderr');
    if (first) {
      report(false, name, `exited before the startup line (code ${first.code}, signal ${first.signal})`);
      return;
    }
    child.stdin.end();
    const { code, signal } = await withTimeout(exited, 5000, 'exit');
    report(code === 0, name, code === 0 ? undefined : `code ${code}, signal ${signal}`);
  } catch (error) {
    report(false, name, error.message);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

async function smoke(entryArg) {
  const entry = entryArg ? path.resolve(entryArg) : path.join(REPO, 'dist', 'main.js');
  if (!report(existsSync(entry), 'entry exists', entry)) return;
  // The expected name and version come from the package the entry belongs to, never from this script.
  const pkgFile = path.resolve(entry, '..', '..', 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  } catch (error) {
    report(false, 'package.json beside the entry', `${pkgFile}: ${error.message}`);
    return;
  }

  await checkCommandLine(entry, pkg);
  const port = await closedPort();
  const args = ['--host', '127.0.0.1', '--port', String(port), '--username', 'SmokeTest'];
  await checkSelfCheck(entry, args, port);
  await checkMcp(entry, args, pkg);
  await checkJoinsOnFirstCall(entry);
  await checkShutdown(entry, args);
}

// Rules of F-051: what may and must be in the npm package (the files list comes from E-024, the shrinkwrap from E-025).
const PACK_TOP_LEVEL = new Set(['package.json', 'README.md', 'README.zh-CN.md', 'LICENSE', 'CHANGELOG.md', 'npm-shrinkwrap.json']);
const PACK_REQUIRED = ['dist/main.js', 'package.json', 'CHANGELOG.md', 'npm-shrinkwrap.json'];
const PACK_FORBIDDEN = [
  ['src/', file => file.startsWith('src/')],
  ['tests/', file => file.startsWith('tests/')],
  ['scripts/', file => file.startsWith('scripts/')],
  ['docs/', file => file.startsWith('docs/')],
  ['.github/', file => file.startsWith('.github/')],
  ['*.d.ts', file => file.endsWith('.d.ts')],
  ['dist/autopilot/reflex*.js', file => /^dist\/autopilot\/reflex[^/]*\.js$/.test(file)]
];

function listSome(files) {
  return files.length > 5 ? `${files.slice(0, 5).join(', ')} and ${files.length - 5} more` : files.join(', ');
}

function checkPackReport(reportFile) {
  let files;
  try {
    const parsed = JSON.parse(readFileSync(reportFile, 'utf8'));
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    if (entries.length !== 1 || !Array.isArray(entries[0]?.files)) throw new Error('expected the report of one package');
    files = entries[0].files.map(file => file.path.replace(/\\/g, '/'));
  } catch (error) {
    report(false, 'pack report', `${reportFile}: ${error.message}`);
    return;
  }

  const unexpected = files.filter(file => !(file.startsWith('dist/') && file.endsWith('.js')) && !PACK_TOP_LEVEL.has(file));
  report(
    unexpected.length === 0,
    'pack has only dist/**/*.js, package.json, the READMEs, LICENSE, CHANGELOG.md and npm-shrinkwrap.json',
    unexpected.length > 0 ? listSome(unexpected) : `${files.length} files`
  );
  for (const required of PACK_REQUIRED) {
    report(files.includes(required), `pack contains ${required}`);
  }
  for (const [label, matches] of PACK_FORBIDDEN) {
    const found = files.filter(matches);
    report(found.length === 0, `pack has no ${label}`, found.length > 0 ? listSome(found) : undefined);
  }
}

function checkLock(installArg, lockArg) {
  if (!installArg) {
    report(false, 'compare-lock', 'pass the directory the package was installed in');
    return;
  }
  const installDir = path.resolve(installArg);
  const lockFile = lockArg
    ? path.resolve(lockArg)
    : ['npm-shrinkwrap.json', 'package-lock.json'].map(name => path.join(REPO, name)).find(file => existsSync(file));
  if (!lockFile) {
    report(false, 'compare-lock', `no npm-shrinkwrap.json or package-lock.json in ${REPO}`);
    return;
  }

  // Every version the lockfile has for a name, at any depth: names appear once today, but may appear more than once.
  const locked = new Map();
  try {
    const { packages } = JSON.parse(readFileSync(lockFile, 'utf8'));
    for (const [key, entry] of Object.entries(packages ?? {})) {
      const name = key.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/)?.[1];
      if (!name || !entry.version) continue;
      if (!locked.has(name)) locked.set(name, new Set());
      locked.get(name).add(entry.version);
    }
  } catch (error) {
    report(false, 'compare-lock', `${lockFile}: ${error.message}`);
    return;
  }

  // npm ls exits with 1 when the tree has problems but still prints the tree; npm is npm.cmd on Windows.
  const ls = spawnSync('npm', ['ls', '--all', '--json'], {
    cwd: installDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32'
  });
  outputs.push({ label: 'npm ls', lines: (ls.stderr ?? '').split(/\r?\n/).slice(-STDERR_TAIL), partial: () => '' });
  let tree;
  try {
    tree = JSON.parse(ls.stdout);
  } catch (error) {
    report(false, 'npm ls --all --json', ls.error?.message ?? error.message);
    return;
  }

  const installed = new Map();
  const missing = new Set();
  (function walk(node) {
    for (const [name, child] of Object.entries(node.dependencies ?? {})) {
      if (PROTOCOL_STACK.test(name)) {
        if (child.missing || !child.version) missing.add(name);
        else {
          if (!installed.has(name)) installed.set(name, new Set());
          installed.get(name).add(child.version);
        }
      }
      walk(child);
    }
  })(tree);

  for (const name of ['mineflayer', 'mineflayer-pathfinder', 'minecraft-data', 'minecraft-protocol']) {
    if (!installed.has(name)) missing.add(name);
  }
  for (const name of missing) report(false, `${name} is installed`, installDir);

  const lockLabel = path.basename(lockFile);
  for (const [name, versions] of [...installed].sort(([a], [b]) => a.localeCompare(b))) {
    const lockedVersions = locked.get(name) ?? new Set();
    const strays = [...versions].filter(version => !lockedVersions.has(version));
    report(
      strays.length === 0,
      `${name} ${[...versions].join(', ')} is in ${lockLabel}`,
      strays.length > 0 ? `${lockLabel} has ${[...lockedVersions].join(', ') || 'no entry'}` : undefined
    );
  }
}

// A hung child or pipe must not stall CI; unref so it never keeps a finished run alive.
setTimeout(() => {
  report(false, 'smoke test finished within 120 s');
  printStderrTails();
  process.exit(1);
}, 120000).unref();

const argv = process.argv.slice(2);
if (argv[0] === '--pack-report') {
  if (argv[1]) checkPackReport(argv[1]);
  else report(false, 'pack-report', 'pass the file with the output of npm pack --json');
} else if (argv[0] === '--compare-lock') {
  checkLock(argv[1], argv[2]);
} else if (argv[0]?.startsWith('--')) {
  report(false, 'arguments', `unknown option ${argv[0]}; use [entry], --pack-report <file> or --compare-lock <dir> [lockfile]`);
} else {
  await smoke(argv[0]);
}

if (failed) printStderrTails();
// exitCode rather than exit(): on macOS stdout to a pipe is asynchronous, and exit() could cut the report short.
process.exitCode = failed ? 1 : 0;
