import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOwnerCheck } from '../../plugins/dsh-memory-panel/lib/_shared/http-transport.js';
import { createReverseRpc } from '../../plugins/dsh-memory-panel/lib/reverse-rpc.js';
import { createActiveTool } from '../../plugins/dsh-auto-recall/lib/active-tool.js';
import { createAdoption } from '../../plugins/dsh-auto-recall/lib/adoption.js';
import { registerAssistantReplies } from '../../plugins/dsh-auto-recall/lib/assistant-replies.js';
import { RECALL_CONTEXT_SOURCES } from '../../plugins/dsh-auto-recall/lib/conversation-rules.js';
import { findLatestUserTurn, fingerprint } from '../../plugins/dsh-auto-recall/lib/message.js';
import { createTrace } from '../../plugins/dsh-auto-recall/lib/trace.js';
import { commitPostAuthAdoption } from '../../plugins/dsh-auto-recall/lib/recall-commit.js';
import { estimateTokens, MAX_BPE_INPUT_UNITS } from '../../plugins/dsh-auto-recall/lib/qwen-tokens.js';
import { apply as applyAutoRecall } from '../../plugins/dsh-auto-recall/index.js';

test('owner admission supports either authentication key and only releases the current binding', () => {
  const keys = ['connection:authentication', 'connection.authentication'];
  const scope = kind => ({ connection: { admit: () => ({ peer: { principal: { kind } } }) } });
  for (const supported of keys) {
    const check = createOwnerCheck({ inject([, key], bind) {
      if (key !== supported) throw new Error('unknown service');
      bind(scope('owner'));
    } });
    assert.equal(check(), null);
    assert.equal(check(null, null, { principal: { kind: 'guest' } }), 403);
  }
  const bindings = new Map();
  const check = createOwnerCheck({ inject(deps, bind) { bindings.set(deps.join('/'), bind); } });
  const [old, current] = keys.map(key => bindings.get('connection/' + key));
  const releaseOld = old(scope('guest'));
  const releaseCurrent = current(scope('owner'));
  releaseOld();
  assert.equal(check(), null);
  releaseCurrent();
  assert.equal(check(), 503);

  // LIFO release order (0.4.0-alpha.1): releasing the newer binding must keep the older live binding active.
  const lifoBindings = new Map();
  const lifoCheck = createOwnerCheck({ inject(deps, bind) { lifoBindings.set(deps.join('/'), bind); } });
  const [lifoOld, lifoCurrent] = keys.map(key => lifoBindings.get('connection/' + key));
  const releaseLifoOld = lifoOld(scope('owner'));
  const releaseLifoCurrent = lifoCurrent(scope('guest'));
  assert.equal(lifoCheck(), 403);
  releaseLifoCurrent();
  assert.equal(lifoCheck(), null);
  releaseLifoOld();
  assert.equal(lifoCheck(), 503);
});

test('tool-only streams confirm adoption only for successful calls and finish reasons', async () => {
  const hooks = new Map(), confirmations = [];
  const adoption = createAdoption({
    ctx: { on: (name, fn) => hooks.set(name, fn) }, runtimeConfig: { enabled: true }, counters: {},
    resolveMoodExposure: () => ({}), matchesPrivateKeyword: () => false, createUserMessage: m => ({ ...m, role: 'user' }),
  });
  const turn = { role: 'user', source: { kind: 'user' }, content: 'Find the notes' };
  const delta = { type: 'tool-call-delta' }, end = { type: 'block-end', block: { type: 'tool-call' } };
  for (const [part, kind, valid] of [
    [delta, 'tool-calls', true], [end, 'tool-calls', true], [end, 'tool_calls', true],
    [{ ...delta, ok: false }, 'tool-calls', false], [{ ...end, isError: true }, 'stop', false],
    [{ ...end, success: false }, 'stop', false], [delta, 'aborted', false],
    [{ ...end, block: { type: 'reasoning' } }, 'stop', false],
  ]) {
    adoption.stage({ sessionId: 's', fp: fingerprint(turn), exposure: {}, ids: [4], text: 'notes',
      result: { binding: {}, confirmation_id: 'c' }, worker: { call: (_, params) => confirmations.push(params) } });
    const before = confirmations.length;
    const stream = hooks.get('llm/stream')({ sessionId: 's', messages: [turn] }, async function* () {
      yield { chunk: part };
      yield { type: 'finish', reason: { kind } };
    });
    for await (const chunk of stream) void chunk;
    assert.equal(confirmations.length - before, Number(valid));
    if (valid) assert.equal(confirmations.at(-1).delivery_outcome, kind);
  }
});

test('assistant reply event time takes precedence with legacy timestamp fallback', () => {
  const session = { id: 's' }, request = { sessionId: 's', recordable: true };
  const hooks = new Map();
  registerAssistantReplies({ ctx: { on: (name, fn) => hooks.set(name, fn) }, counters: {},
    turnRequests: new Map([[session, request]]), matchesPrivateKeyword: () => false });
  for (const time of [1700000001000, undefined]) {
    hooks.get('session/event')(session, { type: 'assistant/message', time, timestamp: 1700000000000,
      data: { message: { role: 'assistant', content: 'The notes are ready.' } } });
    assert.equal(request.pendingReply.said_at, time ? 1700000001 : 1700000000);
  }
});

test('noTrace keeps only structural values and never queues a disk write', async t => {
  const traceRing = [], runtimeConfig = {};
  const dir = await mkdtemp(join(tmpdir(), 'dsh-private-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const push = createTrace({ traceRing, counters: { traceSeq: 0 }, runtimeConfig, logPath: join(dir, 'trace') });
  const safe = { requestId: 'r', turnId: 't', gate: 'private_keyword', channel: 'web', level: 'L2',
    elapsedMs: 9, fallback: false, fallbackReason: null, embedFallback: 'timeout', rerankFallback: null,
    injected: 0, injectedCount: 0, workerRequestId: 'w', active: true };
  const entry = { ...safe, query: 'leak', items: ['leak'], body: 'leak', metadata: { nested: 'leak' },
    rejectedReasons: { weak: 1, 'password=leak': 2, extra: { body: 'leak' } } };
  await push(entry, { noTrace: true });
  const { id, ts, ...record } = traceRing[0];
  assert.ok(id && ts);
  assert.deepEqual(record, { ...safe, query: '[REDACTED]', items: [], rejectedReasons: { weak: 1, '[REDACTED]': 2 } });
  runtimeConfig.noTraceMode = true;
  await push({ ...entry, channel: { body: 'leak' }, requestId: 'password=leak', rejectedReasons: ['arr'] });
  assert.equal(traceRing[0].query, '[REDACTED_NO_TRACE]');
  assert.equal('rejectedReasons' in traceRing[0], false);
  await push({ ...entry, rejectedReasons: [1, 2] });
  assert.equal('rejectedReasons' in traceRing[0], false);
  assert.doesNotMatch(JSON.stringify(traceRing), /leak/);
  assert.deepEqual(await readdir(dir), []);
});

test('concurrent traces rotate in order, bound backups and scrub nested credentials before writing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rotation-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const logPath = join(dir, 'trace');
  const traceRing = [];
  const push = createTrace({ logPath, counters: { traceSeq: 0 }, traceRing, runtimeConfig: {}, maxBytes: 1 });
  const secret = 'Bearer abcdef123456';
  const splitPayload = {
    password: 'my-real-password-xyz',
    api_key: 'my-raw-key-xyz',
    secret: 123456,
    nestedCreds: { api_key: ['raw'], secret: { inner: 'raw-nested' }, password: 654321 },
    tokens: 120,
  };
  await Promise.all(Array.from({ length: 8 }, (_, i) => push({
    turnId: String(i),
    gate: 'recalled',
    level: 'L2',
    elapsedMs: 9,
    injectedCount: 1,
    items: [{ nested: [secret, 'public'], ...splitPayload }],
    rejectedReasons: { [secret]: 1, 'password=hidden': 3, weak: 2 },
  })));
  splitPayload.password = 'mutated-after-push';
  assert.ok(!JSON.stringify(traceRing).includes(secret));
  assert.ok(!JSON.stringify(traceRing).includes('my-real-password-xyz'));
  assert.ok(!JSON.stringify(traceRing).includes('my-raw-key-xyz'));
  assert.ok(!JSON.stringify(traceRing).includes('123456'));
  assert.ok(!JSON.stringify(traceRing).includes('654321'));
  assert.ok(!JSON.stringify(traceRing).includes('"raw"'));
  assert.ok(!JSON.stringify(traceRing).includes('raw-nested'));
  assert.deepEqual(traceRing[0].items, [{
    nested: ['[REDACTED]', 'public'],
    '[REDACTED]': '[REDACTED]',
    api_key: '[REDACTED]',
    secret: '[REDACTED]',
    nestedCreds: { api_key: '[REDACTED]', secret: '[REDACTED]', '[REDACTED]': '[REDACTED]' },
    tokens: 120,
  }]);
  assert.equal(traceRing[0].level, 'L2');
  assert.equal(traceRing[0].elapsedMs, 9);
  assert.equal(traceRing[0].injectedCount, 1);
  assert.deepEqual(traceRing[0].rejectedReasons, { '[REDACTED]': 4, weak: 2 });
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ['trace', 'trace.1', 'trace.2', 'trace.3']);
  for (const [i, name] of files.entries()) {
    const file = join(dir, name);
    const line = await readFile(file, 'utf8');
    assert.ok(!line.includes(secret));
    assert.ok(!line.includes('my-real-password-xyz'));
    assert.ok(!line.includes('my-raw-key-xyz'));
    assert.ok(!line.includes('123456'));
    assert.ok(!line.includes('654321'));
    assert.ok(!line.includes('raw-nested'));
    const record = JSON.parse(line);
    assert.equal(record.turnId, String(7 - i));
    assert.equal(record.gate, 'recalled');
    assert.equal(record.level, 'L2');
    assert.equal(record.elapsedMs, 9);
    assert.equal(record.injectedCount, 1);
    assert.deepEqual(record.items, [{
      nested: ['[REDACTED]', 'public'],
      '[REDACTED]': '[REDACTED]',
      api_key: '[REDACTED]',
      secret: '[REDACTED]',
      nestedCreds: { api_key: '[REDACTED]', secret: '[REDACTED]', '[REDACTED]': '[REDACTED]' },
      tokens: 120,
    }]);
    assert.deepEqual(record.rejectedReasons, { '[REDACTED]': 4, weak: 2 });
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
});

test('trace scrub redacts sensitive field variants while preserving safe numeric and structural keys', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-scrub-fields-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const logPath = join(dir, 'trace.jsonl');
  const traceRing = [];
  const push = createTrace({ logPath, counters: { traceSeq: 0 }, traceRing, runtimeConfig: {} });
  const entry = {
    gate: 'recalled',
    level: 'L2',
    elapsedMs: 14,
    injectedCount: 3,
    tokens: 120,
    maxTokens: 2048,
    prompt_tokens: 512,
    target_key: 'memory.slot.1',
    key: 'normal-id',
    auth: 'owner',
    items: [
      { api_key: '12345' },
      { api_key: 12345 },
      { api_key: '""raw-secret' },
      { secret: '\n\nraw-secret' },
      { cookie: '\n\nraw-sid' },
      { bearer: 'abc123456' },
      { bearer: ['raw'] },
      { basic: 'dXNlcjpwYXNz' },
    ],
  };
  await push(entry);
  const record = traceRing[0];
  assert.equal(record.gate, 'recalled');
  assert.equal(record.level, 'L2');
  assert.equal(record.elapsedMs, 14);
  assert.equal(record.injectedCount, 3);
  assert.equal(record.tokens, 120);
  assert.equal(record.maxTokens, 2048);
  assert.equal(record.prompt_tokens, 512);
  assert.equal(record.target_key, 'memory.slot.1');
  assert.equal(record.key, 'normal-id');
  assert.equal(record.auth, 'owner');
  assert.deepEqual(record.items, [
    { api_key: '[REDACTED]' },
    { api_key: '[REDACTED]' },
    { api_key: '[REDACTED]' },
    { secret: '[REDACTED]' },
    { cookie: '[REDACTED]' },
    { bearer: '[REDACTED]' },
    { bearer: '[REDACTED]' },
    { basic: '[REDACTED]' },
  ]);
  const disk = await readFile(logPath, 'utf8');
  for (const leaked of ['12345', 'raw-secret', 'raw-sid', 'abc123456', '"raw"', 'dXNlcjpwYXNz']) {
    assert.ok(!JSON.stringify(record).includes(leaked), `traceRing leaked ${leaked}`);
    assert.ok(!disk.includes(leaked), `disk trace leaked ${leaked}`);
  }
});

test('pre-step private_keyword skip does not attach turnId even when original text was observable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-prestep-private-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const hooks = new Map();
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    dshQqBridge: {
      getTurnProjection: () => ({ directHumanText: '我的密码是 secret123', isolated: false }),
    },
  };
  const api = applyAutoRecall(ctx, { enabled: true, activeRecallEnabled: false, hotDir: dir, logPath: join(dir, 'trace.jsonl') });
  const messages = [{ role: 'user', source: { kind: 'user', rpcId: 'qq:1' }, id: 'private-turn-id', content: 'hello' }];
  const session = { id: 'qq-sess', deriveMessages: () => messages };
  await hooks.get('agent/pre-step')({ messages, session, decision: { messages }, channel: 'qq', rpcId: 'qq:1' });
  await new Promise(setImmediate);
  const latest = api.getRecentTraces()[0];
  assert.equal(latest.gate, 'private_keyword');
  assert.equal(latest.query, '[REDACTED]');
  assert.equal(latest.injected, 0);
  assert.equal(latest.turnId, undefined);
  assert.deepEqual(await readdir(dir), []);
});

test('private_keyword, privateMode and privateQuery enforce zero disk writes and omit private IDs/intent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-private-nodisk-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const logPath = join(dir, 'trace.jsonl');
  const traceRing = [];
  const runtimeConfig = { privateMode: false, noTraceMode: false };
  const push = createTrace({ logPath, counters: { traceSeq: 0 }, traceRing, runtimeConfig });

  // 1. gate: private_keyword suppresses disk writes even without explicit { noTrace: true } and keeps injected.
  await push({ gate: 'private_keyword', query: 'secret-text', injected: 0, items: ['secret-item'] });
  assert.equal(traceRing[0].gate, 'private_keyword');
  assert.equal(traceRing[0].query, '[REDACTED]');
  assert.equal(traceRing[0].injected, 0);
  assert.deepEqual(traceRing[0].items, []);

  // 2. runtimeConfig.privateMode suppresses disk writes for any trace entry.
  runtimeConfig.privateMode = true;
  await push({ gate: 'recalled', query: 'secret-text', injected: 2, items: ['secret-item'] });
  assert.equal(traceRing[0].injected, 2);
  assert.deepEqual(traceRing[0].items, []);
  runtimeConfig.privateMode = false;

  // 3. recall-commit privateQuery branch omits requestId/turnId/intent and writes zero bytes to disk.
  const decision = { messages: [] };
  const plan = {
    sessionId: 's-priv', decision, turn: null, turnRequest: {}, worker: null, fp: 'fp', anonymous: false,
    exposure: { shielded: false, privateMode: false, noTrace: false },
    params: { requestId: 'priv-req-1', turnId: 'priv-turn-1' },
    queryPlan: { query: 'secret-query', mode: 'single', intentScore: 4, intentSignals: ['explicit'] },
    cleanedQuery: 'secret-query', privateQuery: true, correcting: false, allowPrivate: false,
    isShadow: false, compact: false, compressed: false, canAssociate: false, sharingOnly: false, maxTokens: 500,
  };
  commitPostAuthAdoption(
    plan,
    { res: { request_id: 'worker-priv-req' } },
    { t0: performance.now(), end: performance.now() + 1000, pushTrace: push, channel: 'web', sendTurn: null },
    {
      runtimeConfig,
      authorized: () => true,
      resolveMoodExposure: () => ({ shielded: false, privateMode: false, noTrace: false }),
      v2DetectedWorkers: new Set(),
      matchesPrivateKeyword: () => true,
      traceQueryValue: () => '[REDACTED]',
      adoption: null,
      recallByTurn: new WeakMap(),
    },
  );
  await new Promise(setImmediate);
  const committed = traceRing[0];
  assert.equal(committed.gate, 'private_keyword');
  assert.equal(committed.query, '[REDACTED]');
  assert.equal(committed.injected, 0);
  assert.equal(committed.requestId, undefined);
  assert.equal(committed.turnId, undefined);
  assert.equal(committed.intentScore, undefined);
  assert.equal(committed.intentSignals, undefined);
  assert.doesNotMatch(JSON.stringify(traceRing), /secret-text|secret-item|secret-query|priv-req-1|priv-turn-1/);
  assert.deepEqual(await readdir(dir), []);
});

test('RECALL_CONTEXT_SOURCES skips 0.4.0+ trailing non-dialogue user contexts without hiding active triggers', () => {
  const skippedKinds = [
    'latest-reminder', 'session-reference', 'plugin-reference', 'action-cards', 'todo-reminder',
    'tool-goal', 'tool-jobs', 'cua-held-inputs', 'cua-inputs-released', 'cua-activity',
    'hooks-claude-code', 'hooks-codex', 'timeline-priority', 'dsh-session-title-llm',
  ];
  for (const kind of skippedKinds) {
    assert.equal(RECALL_CONTEXT_SOURCES.has(kind), true, `expected ${kind} in RECALL_CONTEXT_SOURCES`);
  }

  const humanTurn = { id: 'u-1', role: 'user', source: { kind: 'user' }, content: '还记得上次说的配色吗？' };
  const messages = [
    humanTurn,
    { role: 'user', source: { kind: 'latest-reminder' }, content: '[reminder]' },
    { role: 'user', source: { kind: 'session-reference' }, content: '[session-ref]' },
    { role: 'user', source: { kind: 'plugin-reference' }, content: '[plugin-ref]' },
    { role: 'user', source: { kind: 'action-cards' }, content: '[cards]' },
    { role: 'user', source: { kind: 'todo-reminder' }, content: '[todo]' },
  ];
  const found = findLatestUserTurn(messages);
  assert.equal(found.index, 0);
  assert.equal(found.message, humanTurn);
  assert.equal(found.blockedKind, null);

  for (const activeKind of [
    'goal', 'schedule', 'webhook', 'im', 'agent-message',
    'subagent-settled', 'team-message', 'retry', 'session-auto-resume',
  ]) {
    assert.equal(RECALL_CONTEXT_SOURCES.has(activeKind), false, `${activeKind} must not be treated as passive context`);
  }

  for (const triggerKind of ['schedule', 'agent-message']) {
    const triggerMsg = { id: `trig-${triggerKind}`, role: 'user', source: { kind: triggerKind }, content: 'triggered' };
    const lookup = findLatestUserTurn([humanTurn, triggerMsg]);
    assert.equal(lookup.index, 1);
    assert.equal(lookup.message, triggerMsg);
  }
});

test('reverse-rpc respects protected turns and distinguishes busy tool-jobs from idle wakeups', () => {
  const hooks = new Map(), state = {};
  createReverseRpc({ ctx: { on: (name, fn) => hooks.set(name, fn) }, state, sandbox: true });
  const human = { role: 'user', source: { kind: 'user' }, content: 'Hello' };
  const assistant = { role: 'assistant', content: 'Done' };
  const reminder = { role: 'user', source: { kind: 'latest-reminder' } };
  const jobs = { role: 'user', source: { kind: 'tool-jobs' } };
  const route = { provider: 'openai', model: 'deepseek-flash' };
  function capture(messages) {
    state.lastLlmRoute = null;
    hooks.get('llm/stream')({ sessionId: 's', ...route, messages }, () => null);
    return state.lastLlmRoute;
  }
  assert.equal(capture([{ ...human, protected: true }, reminder]), null);
  assert.equal(capture([human, assistant, jobs]), null);
  assert.equal(capture([human, assistant, reminder, jobs, reminder]), null);
  assert.deepEqual(capture([human, jobs, reminder]), route);
  assert.deepEqual(capture([human, assistant, human, jobs]), route);
  assert.deepEqual(capture([human, assistant, reminder]), route);
});

test('reverse-rpc skips 0.4.0+ trailing contexts, maps 0.4.x failures, and prefers llm.listProviders()', async () => {
  const hooks = new Map();
  let streamImpl = async function* () {
    yield { type: 'text-delta', text: '{"ok":true}' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  let adaptersTouched = false;
  const llm = {
    listProviders: () => [{ id: 'anthropic' }, 'openai'],
    get adapters() {
      adaptersTouched = true;
      return new Map([['deepseek-official', {}]]);
    },
    stream: (opts) => streamImpl(opts),
  };
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    get: (name) => (name === 'llm' ? llm : undefined),
  };
  const state = { forgetEpoch: 1 };
  const rpc = createReverseRpc({
    ctx,
    config: { distillModel: 'deepseek-chat' },
    sandbox: true,
    state,
    authorize: () => true,
  });

  // routeStatus prefers public listProviders() over private adapters Map.
  const initialStatus = rpc.routeStatus();
  assert.equal(initialStatus.provider, 'openai');
  assert.equal(initialStatus.model, 'deepseek-chat');
  assert.equal(initialStatus.ready, true);
  assert.equal(initialStatus.status, 'ready');
  assert.equal(adaptersTouched, false);

  // ordinaryChat captures route when human turn is followed by 0.4.0+ trailing non-dialogue user contexts.
  const humanMsg = { role: 'user', source: { kind: 'user' }, content: 'Hello there' };
  hooks.get('llm/stream')({
    sessionId: 's-rpc',
    provider: 'anthropic',
    model: 'deepseek-pro',
    messages: [
      humanMsg,
      { role: 'user', source: { kind: 'latest-reminder' }, content: 'reminder' },
      { role: 'user', source: { kind: 'session-reference' }, content: 'ref' },
    ],
  }, () => null);
  assert.deepEqual(state.lastLlmRoute, { provider: 'anthropic', model: 'deepseek-pro' });

  // Active trigger source (schedule) must not be skipped to capture route.
  hooks.get('llm/stream')({
    sessionId: 's-rpc',
    provider: 'openai',
    model: 'deepseek-flash',
    messages: [
      humanMsg,
      { role: 'user', source: { kind: 'schedule' }, content: 'scheduled task' },
    ],
  }, () => null);
  assert.deepEqual(state.lastLlmRoute, { provider: 'anthropic', model: 'deepseek-pro' });

  // Unlisted provider reports route_not_ready via listProviders().
  const missingProviderRpc = createReverseRpc({
    ctx: { on: () => {}, get: (name) => (name === 'llm' ? llm : undefined) },
    config: { distillProvider: 'deepseek-official', distillModel: 'deepseek-chat' },
    sandbox: true,
    state: {},
  });
  assert.equal(missingProviderRpc.routeStatus().ready, false);
  assert.equal(missingProviderRpc.routeStatus().status, 'route_not_ready');
  assert.equal(adaptersTouched, false);

  // 0.3.x fallback still works via llm.adapters when listProviders() is absent.
  const legacyRpc = createReverseRpc({
    ctx: {
      on: () => {},
      get: (name) => (name === 'llm' ? { adapters: new Map([['deepseek-account', {}]]), stream: () => {} } : undefined),
    },
    config: { distillModel: 'deepseek-chat' },
    sandbox: true,
    state: {},
  });
  assert.equal(legacyRpc.routeStatus().provider, 'deepseek-account');
  assert.equal(legacyRpc.routeStatus().ready, true);

  // failure() maps 0.4.x finish reason.failure and uppercase LlmError codes.
  const reqMsg = {
    method: 'host.llm_complete',
    params: { sessionId: 's-rpc', taskId: 't-1', forgetEpoch: 1, user: 'distill this' },
  };
  for (const [code, expected] of [
    ['CONTENT_REFUSED', 'refused'],
    ['RATE_LIMIT', 'rate_limit'],
    ['HTTP_429', 'rate_limit'],
    ['HTTP_404', 'route_not_ready'],
    ['MODEL_UNSUPPORTED', 'route_not_ready'],
    ['INVALID_CREDENTIAL', 'route_not_ready'],
    ['ACCOUNT_TOKEN_INVALID', 'route_not_ready'],
    ['NO_CREDENTIAL_STORE', 'route_not_ready'],
    ['AUTH', 'route_not_ready'],
    ['NO_ADAPTER', 'route_not_ready'],
    ['ACCOUNT_SIGN_IN_REQUIRED', 'route_not_ready'],
    ['ABORTED', 'aborted'],
  ]) {
    streamImpl = async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code } } };
    };
    assert.deepEqual(await rpc(reqMsg), { ok: false, error: expected });

    streamImpl = () => {
      const err = new Error(code);
      err.code = code;
      throw err;
    };
    assert.deepEqual(await rpc(reqMsg), { ok: false, error: expected });
  }
});

const ptcTurn = { id: 'u1', role: 'user', source: { kind: 'user' }, content: 'Read and calculate' };
const ptcOutput = 'file contents and calculation: 42';
const ptcExpired = '[memory result expired]';
const ptcDispatch = data => ({
  type: 'tool/ptc-dispatch', data: { name: 'dsh_memory_search', rootCallId: 'root', ...data },
});

function ptcHarness(sessions) {
  const hooks = new Map();
  const adoption = createAdoption({
    ctx: { on: (name, fn) => hooks.set(name, fn), get: name => name === 'sessions' ? sessions : undefined },
    runtimeConfig: { enabled: true }, counters: {},
    resolveMoodExposure: () => ({}), matchesPrivateKeyword: () => false,
  });
  function output(session, nextTurn = false, toolCallId = 'root') {
    const messages = [
      ptcTurn,
      { role: 'assistant', content: [{ type: 'tool-call', name: 'run_code', id: toolCallId }] },
      { role: 'tool', toolCallId, content: [{ type: 'text', text: ptcOutput }] },
    ];
    if (nextTurn) messages.push({ ...ptcTurn, id: 'u2', content: 'Continue' });
    const opts = { sessionId: session.id, messages };
    hooks.get('llm/stream')(opts, () => null);
    return opts.messages[2].content[0].text;
  }
  return { hooks, adoption, output };
}

test('PTC live and snapshot dispatches preserve only known empty or failed searches', () => {
  const cases = [
    ...['disabled', 'no_match', 'blocked', 'invalid_query', 'already_loaded', 'timeout', 'unavailable', 'limit_reached']
      .map(status => [{ content: JSON.stringify({ status, evidence: [], coldMatches: [] }) }, ptcOutput]),
    [{ content: [{ type: 'text', text: '{"status":' }, { type: 'text', text: '"blocked"}' }] }, ptcOutput],
    [{ isError: true, content: 'tool failed' }, ptcOutput],
    [{ content: '{"status":"found"}' }, ptcExpired],
    [{ content: '{"status":"no_match","evidence":[{"text":"note"}]}' }, ptcExpired],
    [{ content: '{"status":"blocked","coldMatches":[{"text":"note"}]}' }, ptcExpired],
    [{ content: '{"status":"no_match"...[truncated]' }, ptcExpired],
    [{ content: [{ type: 'image' }] }, ptcExpired],
    [{}, ptcExpired],
  ];
  for (const [data, expected] of cases) {
    for (const live of [true, false]) {
      const event = ptcDispatch(data);
      const session = { id: 's', snapshotEvents: () => live ? [] : [event] };
      const { hooks, output } = ptcHarness(new Map([[session.id, session]]));
      if (live) hooks.get('session/event')(session, event);
      for (const nextTurn of [false, true]) {
        assert.equal(output(session, nextTurn), expected, JSON.stringify({ data, live, nextTurn }));
      }
    }
  }
});

test('PTC confirms only retained JSON text in native and wrapped tool content arrays', async () => {
  const text = 'Read "notes" from C:\\work\nsecond line';
  const content = [{ type: 'text', text: JSON.stringify({ evidence: [{ text }] }) }];
  for (const result of [
    { role: 'tool', toolCallId: 'root', content },
    { role: 'tool', type: 'tool-result', toolName: 'run_code', toolCallId: 'root', content },
  ]) {
    const session = { id: 's', snapshotEvents: () => [] };
    const { hooks, adoption, output } = ptcHarness(new Map([[session.id, session]]));
    const confirmations = [];
    adoption.stage({
      active: true, sessionId: session.id, fp: fingerprint(ptcTurn), exposure: {},
      rootCallId: 'root', toolCallId: 'root:ptc:1', params: { turnId: ptcTurn.id },
      ids: [1, 2], archiveIds: [3],
      bodies: [{ id: 1, text }, { id: 2, text: 'omitted' }, { archiveId: 3, text: 'omitted archive' }],
      result: { binding: {}, confirmation_id: 'confirm' },
      worker: { call: (_, params) => confirmations.push(params) },
    });
    const opts = { sessionId: session.id, messages: [ptcTurn,
      { role: 'assistant', content: [{ type: 'tool-call', name: 'run_code', id: 'root' }] }, result] };
    const stream = hooks.get('llm/stream')(opts, async function* () {
      yield { type: 'text-delta', text: 'Done' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    for await (const ev of stream) void ev;
    assert.equal(opts.messages[2], result);
    assert.equal(confirmations.length, 1);
    assert.deepEqual(confirmations[0].mem_ids, [1]);
    assert.deepEqual(confirmations[0].archive_ids, []);
    assert.equal(output(session, true), ptcExpired);
    hooks.get('session/disposed')(session);
    assert.equal(output(session, true), ptcOutput);
  }
});

test('PTC live roots survive fallback eviction and the evicted session can rescan history', () => {
  let events = [];
  const session = { id: 'long', snapshotEvents: () => events };
  const { hooks, output } = ptcHarness(new Map([[session.id, session]]));
  hooks.get('session/event')(session, ptcDispatch());
  assert.equal(output(session, true), ptcExpired);
  for (let i = 0; i < 130; i++) hooks.get('session/event')({ id: 'other-' + i }, ptcDispatch());
  events = [ptcDispatch({ rootCallId: 'historical' })];
  assert.equal(output(session, true), ptcExpired);
  assert.equal(output(session, true, 'historical'), ptcExpired);
});

test('PTC retains 2048 roots per session and an empty sibling search cannot clear a hit', () => {
  const session = { id: 's' };
  const { hooks, output } = ptcHarness(new Map([[session.id, session]]));
  const dispatch = hooks.get('session/event');
  dispatch(session, ptcDispatch({ content: '{"status":"found"}' }));
  dispatch(session, ptcDispatch({ content: '{"status":"no_match"}' }));
  for (let i = 1; i < 2048; i++) dispatch(session, ptcDispatch({ rootCallId: 'root-' + i }));
  assert.equal(output(session, true), ptcExpired);
  dispatch(session, ptcDispatch({ rootCallId: 'root-2048' }));
  assert.equal(output(session, true), ptcOutput);
  assert.equal(output(session, true, 'root-1'), ptcExpired);
  assert.equal(output(session, true, 'root-2048'), ptcExpired);
});

test('PTC snapshot scan retries after a transient failure and caches success', () => {
  let attempts = 0;
  const session = { id: 's', snapshotEvents() {
    if (++attempts === 1) throw new Error('temporarily unavailable');
    return [ptcDispatch()];
  } };
  const { output } = ptcHarness(new Map([[session.id, session]]));
  output(session);
  assert.equal(output(session, true), ptcExpired);
  assert.equal(output(session, true), ptcExpired);
  assert.equal(attempts, 2);
});

test('PTC fallback refreshes session order on both reads and writes', () => {
  const { hooks, output } = ptcHarness();
  const dispatch = hooks.get('session/event');
  const read = { id: 'read' }, written = { id: 'written' };
  dispatch(read, ptcDispatch());
  dispatch(written, ptcDispatch());
  for (let i = 0; i < 126; i++) dispatch({ id: 'other-' + i }, ptcDispatch());
  assert.equal(output(read, true), ptcExpired);
  dispatch(written, ptcDispatch({ rootCallId: 'another' }));
  dispatch({ id: 'extra-1' }, ptcDispatch());
  dispatch({ id: 'extra-2' }, ptcDispatch());
  assert.equal(output(read, true), ptcExpired);
  assert.equal(output(written, true), ptcExpired);
  assert.equal(output({ id: 'other-0' }, true), ptcOutput);
});

test('PTC run_code active recall lifecycle: adopt, confirm, expire on turn/forget/cold-restart, preserve unrelated run_code', async () => {
  const hooks = new Map();
  const confirmations = [];
  let forgetEpoch = 1;
  const worker = {
    getForgetEpoch: () => forgetEpoch,
    isForgetFrozen: () => false,
    call: (method, params) => {
      if (method === 'recall.confirm') confirmations.push(params);
      return Promise.resolve({ confirmed: true });
    },
  };
  const sessions = new Map();
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    get: (name) => (name === 'sessions' ? sessions : undefined),
  };
  const counters = { privacyRevision: 0 };
  const adoption = createAdoption({
    ctx,
    runtimeConfig: { enabled: true },
    counters,
    resolveMoodExposure: () => ({ recallCacheKey: 'k1', authVersion: 1 }),
    createUserMessage: (m) => ({ ...m, role: 'user' }),
    matchesPrivateKeyword: () => false,
    getWorker: () => worker,
  });

  const turn1 = { id: 'turn-1', role: 'user', source: { kind: 'user' }, content: '查一下两条旧笔记' };
  const fp1 = fingerprint(turn1);
  const commonStage = {
    active: true,
    sessionId: 's-ptc',
    fp: fp1,
    worker,
    exposure: { recallCacheKey: 'k1', authVersion: 1 },
    rootCallId: 'rc_1',
    turnKind: 'user',
  };
  adoption.stage({
    ...commonStage,
    toolCallId: 'rc_1:ptc:1',
    params: { requestId: 'req-ptc-1', turnId: 'turn-1' },
    rendered: 'Alpha memory text',
    bodies: [{ id: 101, chunk: 'c-101', text: 'Alpha memory text' }],
    ids: [101],
    archiveIds: [],
    result: { forgetEpoch: 1, binding: { session_id: 's-ptc' }, confirmation_id: 'conf-ptc-1' },
  });
  adoption.stage({
    ...commonStage,
    toolCallId: 'rc_1:ptc:2',
    params: { requestId: 'req-ptc-2', turnId: 'turn-1' },
    rendered: 'Beta memory text',
    bodies: [{ id: 202, chunk: 'c-202', text: 'Beta memory text' }],
    ids: [202],
    archiveIds: [],
    result: { forgetEpoch: 1, binding: { session_id: 's-ptc' }, confirmation_id: 'conf-ptc-2' },
  });

  const makePtcMessages = (extraTurns = []) => [
    turn1,
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'rc_1', name: 'run_code', arguments: '{}' },
        { type: 'tool-call', id: 'rc_other', name: 'run_code', arguments: '{}' },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'rc_1',
          toolName: 'run_code',
          output: { type: 'text', value: 'stdout:\nAlpha memory text\nBeta memory text' },
        },
        {
          type: 'tool-result',
          toolCallId: 'rc_other',
          toolName: 'run_code',
          output: { type: 'text', value: 'plain arithmetic: 42' },
        },
      ],
    },
    ...extraTurns,
  ];

  // 1. Current turn: both PTC searches adopt & confirm; rc_1 and rc_other remain intact.
  const currentOpts = { sessionId: 's-ptc', messages: makePtcMessages() };
  const stream1 = hooks.get('llm/stream')(currentOpts, async function* () {
    yield { type: 'text-delta', text: '找到了两条记录' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  for await (const ev of stream1) void ev;
  assert.equal(currentOpts.messages[2].content[0].output.value, 'stdout:\nAlpha memory text\nBeta memory text');
  assert.equal(currentOpts.messages[2].content[1].output.value, 'plain arithmetic: 42');
  assert.equal(confirmations.length, 2);
  assert.deepEqual(confirmations.map(c => c.confirmation_id), ['conf-ptc-1', 'conf-ptc-2']);
  assert.deepEqual(confirmations.map(c => c.mem_ids), [[101], [202]]);

  // 2. Same turn after forgetEpoch bump: rc_1 result is expired, rc_other stays intact.
  forgetEpoch = 2;
  const forgetOpts = { sessionId: 's-ptc', messages: makePtcMessages() };
  hooks.get('llm/stream')(forgetOpts, () => null);
  assert.equal(forgetOpts.messages[2].content[0].output.value, '[memory result expired]');
  assert.equal(forgetOpts.messages[2].content[1].output.value, 'plain arithmetic: 42');

  // 3. Next turn: rc_1 historical result is expired, rc_other stays intact.
  forgetEpoch = 1;
  const turn2 = { id: 'turn-2', role: 'user', source: { kind: 'user' }, content: '下一轮问题' };
  const nextTurnOpts = { sessionId: 's-ptc', messages: makePtcMessages([turn2]) };
  hooks.get('llm/stream')(nextTurnOpts, () => null);
  assert.equal(nextTurnOpts.messages[2].content[0].output.value, '[memory result expired]');
  assert.equal(nextTurnOpts.messages[2].content[1].output.value, 'plain arithmetic: 42');

  // 4. Cold restart: fresh adoption instance recovers rc_1 from sessions.get(sid).snapshotEvents().
  const coldHooks = new Map();
  const coldSession = {
    id: 's-ptc-cold',
    snapshotEvents: () => [
      { type: 'tool/ptc-dispatch', data: { name: 'other_tool', rootCallId: 'rc_other' } },
      { type: 'tool/ptc-dispatch', data: { name: 'dsh_memory_search', rootCallId: 'rc_1' } },
    ],
  };
  const coldSessions = new Map([['s-ptc-cold', coldSession]]);
  createAdoption({
    ctx: {
      on: (name, fn) => coldHooks.set(name, fn),
      get: (name) => (name === 'sessions' ? coldSessions : undefined),
    },
    runtimeConfig: { enabled: true },
    counters: { privacyRevision: 0 },
    resolveMoodExposure: () => ({ recallCacheKey: 'k1', authVersion: 1 }),
    createUserMessage: (m) => ({ ...m, role: 'user' }),
    matchesPrivateKeyword: () => false,
    getWorker: () => worker,
  });
  const coldOpts = { sessionId: 's-ptc-cold', messages: makePtcMessages([turn2]) };
  coldHooks.get('llm/stream')(coldOpts, () => null);
  assert.equal(coldOpts.messages[2].content[0].output.value, '[memory result expired]');
  assert.equal(coldOpts.messages[2].content[1].output.value, 'plain arithmetic: 42');

  // 5. Replay event + session/disposed cleanup, plus active-tool rootCallId forwarding.
  const replayHooks = new Map();
  createAdoption({
    ctx: { on: (name, fn) => replayHooks.set(name, fn) },
    runtimeConfig: { enabled: true },
    counters: { privacyRevision: 0 },
    resolveMoodExposure: () => ({}),
    createUserMessage: (m) => ({ ...m, role: 'user' }),
    matchesPrivateKeyword: () => false,
    getWorker: () => worker,
  });
  replayHooks.get('session/event')({ id: 's-replay' }, {
    type: 'tool/ptc-dispatch',
    data: { name: 'dsh_memory_search', rootCallId: 'rc_1' },
  }, true);
  const replayOpts = { sessionId: 's-replay', messages: makePtcMessages([turn2]) };
  replayHooks.get('llm/stream')(replayOpts, () => null);
  assert.equal(replayOpts.messages[2].content[0].output.value, '[memory result expired]');
  assert.equal(replayOpts.messages[2].content[1].output.value, 'plain arithmetic: 42');
  // Also verify nameless role=tool content-block format (where toolName lives only on assistant tool-call).
  const textBlockOpts = {
    sessionId: 's-replay',
    messages: [
      turn1,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'rc_1', name: 'run_code', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'rc_1', content: [{ type: 'text', text: 'Alpha memory text' }] },
      turn2,
    ],
  };
  replayHooks.get('llm/stream')(textBlockOpts, () => null);
  assert.equal(textBlockOpts.messages[2].content[0].text, '[memory result expired]');
  replayHooks.get('session/disposed')({ id: 's-replay' });
  const disposedOpts = { sessionId: 's-replay', messages: makePtcMessages([turn2]) };
  replayHooks.get('llm/stream')(disposedOpts, () => null);
  assert.equal(disposedOpts.messages[2].content[0].output.value, 'stdout:\nAlpha memory text\nBeta memory text');

  // active-tool forwards exec.rootCallId into adoption.stage().
  let registeredTool = null;
  const staged = [];
  const toolWorker = {
    getState: () => 'READY',
    getForgetEpoch: () => 1,
    isForgetFrozen: () => false,
    call: async () => ({
      forgetEpoch: 1,
      items: [{
        id: 'chunk:1',
        mem_id: 11,
        subject: 'Tokio',
        text: 'Tokio uses a multi-threaded work-stealing scheduler.',
        parts: { rr: 0.91, cos: 0.84, fts: 0.7, c1: true, rr_evidence: { best_other_source: 0.1 } },
        routes: ['vector', 'fts'],
        zone: 'work',
        privacy: 'normal',
        tokens: 12,
      }],
    }),
  };
  const syncActiveTool = createActiveTool({
    adoption: { stage: (v) => staged.push(v) },
    ctx: { tools: { register: (def) => { registeredTool = def; } } },
    config: {},
    runtimeConfig: { enabled: true, activeRecallEnabled: true, allowPrivateRecall: false, retrieval_profile: 'c1' },
    counters: { privacyRevision: 0 },
    turnRequests: new WeakMap(),
    recallByTurn: new WeakMap(),
    getWorker: () => toolWorker,
    isQqOrigin: () => false,
    resolveMoodExposure: () => ({ hasMoodPlugin: false, recallCacheKey: 'k1', authVersion: 1 }),
    matchesPrivateKeyword: () => false,
    filterAllowedRecallItems: (items) => items || [],
    containsCredential: () => false,
    pushTrace: () => {},
    runtimeState: {},
  });
  syncActiveTool();
  const toolTurn = { id: 't-ptc', role: 'user', source: { kind: 'user' }, content: 'Tokio work-stealing scheduler' };
  const toolSession = { id: 's-active-ptc', deriveMessages: () => [toolTurn] };
  const res = await registeredTool.execute(
    { query: 'Tokio work-stealing scheduler' },
    { session: toolSession, callId: 'rc_9:ptc:1', rootCallId: 'rc_9' },
  );
  assert.equal(res.status, 'found');
  assert.equal(staged.length, 1);
  assert.equal(staged[0].toolCallId, 'rc_9:ptc:1');
  assert.equal(staged[0].rootCallId, 'rc_9');
});

test('pre-step enforces HARD_TIMEOUT_MS deadline_exhausted without invoking worker.recall', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-deadline-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const hooks = new Map();
  const requests = [];
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    dshMemoryWorker: {
      getState: () => 'READY',
      getForgetEpoch: () => 0,
      isForgetFrozen: () => false,
      async recall(params) {
        requests.push(params);
        return { items: [], forgetEpoch: 0 };
      },
    },
  };
  const recall = applyAutoRecall(ctx, {
    enabled: true,
    activeRecallEnabled: false,
    hotDir: dir,
    logPath: join(dir, 'trace.jsonl'),
  });
  const messages = [{
    role: 'user',
    source: { kind: 'user' },
    id: 'deadline-turn-1',
    content: '你记得我们之前的路由项目文档保存在哪里吗？',
  }];
  const session = { id: 'deadline-sess', deriveMessages: () => messages };
  let nowCalls = 0;
  // Step 0: pre-step entry t0 = 1000 (end = 1450).
  // Step 1: executeReadOnlyRetrieval guardMs check at 1409 (1450 - 1409 - 36 = 5 <= 5 -> deadline_exhausted).
  // Step 2+: recallTiming after deadline at 1455 (onTime = false -> gate: 'deadline').
  const nowMock = t.mock.method(performance, 'now', () => {
    const step = nowCalls++;
    return step === 0 ? 1000 : step === 1 ? 1409 : 1455;
  });
  try {
    await hooks.get('agent/pre-step')({ messages, session, decision: { messages } });
  } finally {
    nowMock.mock.restore();
  }
  await new Promise(setImmediate);
  assert.equal(requests.length, 0);
  const trace = recall.getRecentTraces()[0];
  assert.ok(trace, 'expected a deadline_exhausted trace entry');
  assert.equal(trace.gate, 'deadline');
  assert.equal(trace.fallback, true);
  assert.equal(trace.fallbackReason, 'deadline_exhausted');
});

test('qwen-tokens estimateTokens fast-paths empty and oversized input without loading tokenizer.json', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-qwen-fastpath-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const sentinelPath = join(dir, 'tokenizer.json');
  await writeFile(sentinelPath, '{}', 'utf8');
  const prevPath = process.env.DSH_TOKENIZER_PATH;
  const parseSpy = t.mock.method(JSON, 'parse');
  try {
    process.env.DSH_TOKENIZER_PATH = sentinelPath;
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens(null), 0);
    assert.equal(estimateTokens(undefined), 0);
    assert.equal(estimateTokens('a'.repeat(MAX_BPE_INPUT_UNITS + 1)), MAX_BPE_INPUT_UNITS + 1);
    assert.equal(parseSpy.mock.callCount(), 0, 'empty or oversized estimateTokens must not touch tokenizer.json');
  } finally {
    parseSpy.mock.restore();
    if (prevPath === undefined) delete process.env.DSH_TOKENIZER_PATH;
    else process.env.DSH_TOKENIZER_PATH = prevPath;
  }
});
