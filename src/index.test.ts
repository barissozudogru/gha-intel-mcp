import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fmtSeconds, durationSeconds, percentile, avg, computeRunTiming, createHttpApp, createMcpServer } from './index.js';

test('fmtSeconds formats sub-minute durations in seconds', () => {
  assert.equal(fmtSeconds(0), '0.0s');
  assert.equal(fmtSeconds(12.34), '12.3s');
  assert.equal(fmtSeconds(59.4), '59.4s');
});

test('fmtSeconds formats minute durations and prevents 60s rollover overflow', () => {
  assert.equal(fmtSeconds(60), '1m 00s');
  assert.equal(fmtSeconds(119.7), '2m 00s');
  assert.equal(fmtSeconds(125), '2m 05s');
});

test('fmtSeconds carries rounded sub-minute values into minute format', () => {
  assert.equal(fmtSeconds(59.96), '1m 00s');
  assert.equal(fmtSeconds(59.95), '1m 00s');
  assert.equal(fmtSeconds(59.94), '59.9s');
  assert.equal(fmtSeconds(1.15), '1.1s');
  assert.equal(fmtSeconds(59.15), '59.1s');
});

test('fmtSeconds renders non-finite durations as zero', () => {
  assert.equal(fmtSeconds(Number.NaN), '0.0s');
  assert.equal(fmtSeconds(Number.POSITIVE_INFINITY), '0.0s');
  assert.equal(fmtSeconds(Number.NEGATIVE_INFINITY), '0.0s');
});

test('fmtSeconds formats very large finite durations without decimal minutes', () => {
  const totalSeconds = BigInt(Math.round(Number.MAX_VALUE));
  const expected = `${totalSeconds / 60n}m ${String(totalSeconds % 60n).padStart(2, '0')}s`;
  assert.equal(fmtSeconds(Number.MAX_VALUE), expected);
});

test('fmtSeconds clamps negative durations to zero', () => {
  assert.equal(fmtSeconds(-0.5), '0.0s');
});

test('durationSeconds handles valid, null, and invalid date inputs', () => {
  assert.equal(durationSeconds('2026-01-01T00:00:00Z', '2026-01-01T00:01:30Z'), 90);
  assert.equal(durationSeconds('invalid', '2026-01-01T00:01:30Z'), 0);
  assert.equal(durationSeconds(null, '2026-01-01T00:01:30Z'), 0);
});

test('list_workflow_performance retries transient fetch failures', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  let fetchCount = 0;
  process.env.GITHUB_TOKEN = 'test-token';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCount++;
    if (fetchCount === 1) throw new Error('temporary connection reset');
    const url = String(input);
    if (url.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(
        JSON.stringify({ total_count: 0, workflow_runs: [] }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml' },
    });
    assert.equal(result.isError, undefined);
    assert.equal(fetchCount, 2);
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /No completed runs found/
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('github retries honor and bound Retry-After values', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalToken = process.env.GITHUB_TOKEN;
  const delays: number[] = [];
  let fetchCount = 0;
  process.env.GITHUB_TOKEN = 'test-token';
  globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay !== undefined && delay >= 1000 && delay !== 60000) delays.push(delay);
    if (delay !== undefined && delay >= 1000 && delay !== 60000) {
      callback(...args);
    } else {
      return originalSetTimeout(callback, delay, ...args);
    }
    return {} as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCount++;
    const url = String(input);
    if (fetchCount === 1) {
      return new Response('try again', {
        status: 429,
        headers: { 'Retry-After': new Date(Date.now() + 5000).toUTCString() },
      });
    }
    if (fetchCount === 2) {
      return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
    }
    if (fetchCount === 3) {
      return new Response('try again', {
        status: 429,
        headers: { 'Retry-After': '999999999999' },
      });
    }
    if (url.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml' },
    });
    assert.equal(result.isError, undefined);
    const secondResult = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml' },
    });
    assert.equal(secondResult.isError, undefined);
    assert.equal(fetchCount, 4);
    assert.ok(delays[0] >= 3000 && delays[0] <= 5000, `expected HTTP-date delay, got ${delays[0]}`);
    assert.equal(delays[1], 2_147_483_647);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('percentile and avg compute expected summary statistics', () => {
  assert.equal(avg([10, 20, 30]), 20);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
});

test('percentile returns zero for a non-finite percentile', () => {
  assert.equal(percentile([1, 2, 3], Number.NaN), 0);
});

test('percentile returns zero for values outside the 0 to 100 range', () => {
  assert.equal(percentile([1, 2, 3], -1), 0);
  assert.equal(percentile([1, 2, 3], 101), 0);
});

test('percentile ignores non-finite samples', () => {
  assert.equal(percentile([1, Number.NaN, 3], 50), 1);
});

test('percentile sorts unsorted samples before selecting a value', () => {
  assert.equal(percentile([30, 10, 20], 50), 20);
});

test('avg ignores non-finite samples', () => {
  assert.equal(avg([1, Number.NaN, 3, Number.POSITIVE_INFINITY]), 2);
  assert.equal(avg([Number.NaN, Number.NEGATIVE_INFINITY]), 0);
});

test('avg avoids overflow when finite samples have a large magnitude', () => {
  assert.equal(avg([Number.MAX_VALUE, Number.MAX_VALUE]), Number.MAX_VALUE);
  assert.equal(avg([Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE]), Number.MAX_VALUE);
});

test('avg preserves small values when large values cancel', () => {
  assert.ok(Math.abs(avg([Number.MAX_VALUE, 1, -Number.MAX_VALUE]) - 1 / 3) < 1e-15);
});

test('avg preserves the smallest non-zero finite magnitude', () => {
  assert.equal(avg([Number.MIN_VALUE, Number.MIN_VALUE]), Number.MIN_VALUE);
});

test('avg preserves samples that underflow during scale normalization', () => {
  const result = avg([Number.MAX_VALUE, 1e-200, -Number.MAX_VALUE]);
  assert.equal(result, 1e-200 / 3);
});

test('avg preserves multiple underflowed samples during cancellation', () => {
  const result = avg([Number.MAX_VALUE, 4e-16, 1e-200, -4e-16, -Number.MAX_VALUE]);
  assert.equal(result, 2e-201);
});

test('computeRunTiming calculates parallel wall clock and billable seconds', () => {
  const jobs = [
    {
      id: 1,
      name: 'build',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:02:00Z',
      steps: [],
    },
    {
      id: 2,
      name: 'test',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:01:00Z',
      completed_at: '2026-01-01T00:03:00Z',
      steps: [],
    },
  ];

  const timing = computeRunTiming(jobs);
  assert.equal(timing.wall_clock_seconds, 180);
  assert.equal(timing.billable_seconds, 240);
});

test('computeRunTiming rounds each short job up to a billable minute', () => {
  const jobs = [
    {
      id: 1,
      name: 'build',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:00:10Z',
      steps: [],
    },
    {
      id: 2,
      name: 'test',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:00:20Z',
      steps: [],
    },
  ];

  assert.equal(computeRunTiming(jobs).billable_seconds, 120);
});

test('computeRunTiming bills a zero-duration completed job for one minute', () => {
  const jobs = [
    {
      id: 1,
      name: 'instant',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:00:00Z',
      steps: [],
    },
  ];

  assert.deepEqual(computeRunTiming(jobs), {
    wall_clock_seconds: 0,
    billable_seconds: 60,
  });
});

test('computeRunTiming ignores jobs whose completion precedes their start', () => {
  const jobs = [
    {
      id: 1,
      name: 'valid',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:10:00Z',
      completed_at: '2026-01-01T00:11:00Z',
      steps: [],
    },
    {
      id: 2,
      name: 'malformed',
      status: 'completed',
      conclusion: 'failure',
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2025-12-31T23:59:00Z',
      steps: [],
    },
  ];

  assert.deepEqual(computeRunTiming(jobs), {
    wall_clock_seconds: 60,
    billable_seconds: 60,
  });
});

test('computeRunTiming excludes skipped jobs even when timestamps are present', () => {
  const jobs = [
    {
      id: 1,
      name: 'skipped',
      status: 'completed',
      conclusion: 'skipped',
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:10:00Z',
      steps: [],
    },
    {
      id: 2,
      name: 'build',
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:01:00Z',
      steps: [],
    },
  ];

  assert.deepEqual(computeRunTiming(jobs), {
    wall_clock_seconds: 60,
    billable_seconds: 60,
  });
});

test('computeRunTiming excludes non-completed jobs even when timestamps are present', () => {
  const jobs = [
    {
      id: 1,
      name: 'in progress',
      status: 'in_progress',
      conclusion: null,
      started_at: '2026-01-01T00:00:00Z',
      completed_at: '2026-01-01T00:05:00Z',
      steps: [],
    },
  ];

  assert.deepEqual(computeRunTiming(jobs), {
    wall_clock_seconds: 0,
    billable_seconds: 0,
  });
});

test('list_workflow_performance excludes jobs whose completion precedes their start', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [{
            id: 1,
            name: 'CI',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:01:00Z',
            run_started_at: '2026-01-01T00:00:00Z',
            run_number: 1,
            html_url: 'https://github.com/test-owner/test-repo/actions/runs/1',
          }],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/actions/runs/1/jobs')) {
      return new Response(
        JSON.stringify({
          total_count: 2,
          jobs: [
            {
              id: 1,
              name: 'build',
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-01-01T00:00:00Z',
              completed_at: '2026-01-01T00:01:00Z',
              steps: [],
            },
            {
              id: 2,
              name: 'build',
              status: 'completed',
              conclusion: 'failure',
              started_at: '2026-01-01T00:02:00Z',
              completed_at: '2026-01-01T00:01:00Z',
              steps: [],
            },
          ],
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml', count: 1 },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /build\s+avg: 1m 00s/);
    assert.doesNotMatch(text, /build\s+avg: 30\.0s/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('list_workflow_performance excludes skipped jobs with timestamps', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [{
            id: 1,
            name: 'CI',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:01:00Z',
            run_started_at: '2026-01-01T00:00:00Z',
            run_number: 1,
            html_url: 'https://github.com/test-owner/test-repo/actions/runs/1',
          }],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/actions/runs/1/jobs')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          jobs: [{
            id: 1,
            name: 'skipped-job',
            status: 'completed',
            conclusion: 'skipped',
            started_at: '2026-01-01T00:00:00Z',
            completed_at: '2026-01-01T00:01:00Z',
            steps: [],
          }],
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml', count: 1 },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /skipped-job/);
    assert.match(text, /wall-clock  avg: 0\.0s/);
    assert.match(text, /billable    avg: 0\.0s/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('list_workflow_performance excludes steps whose completion precedes their start', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [{
            id: 1,
            name: 'CI',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:02:00Z',
            run_started_at: '2026-01-01T00:00:00Z',
            run_number: 1,
            html_url: 'https://github.com/test-owner/test-repo/actions/runs/1',
          }],
        }),
        { status: 200 }
      );
    }
    if (url.includes('/actions/runs/1/jobs')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          jobs: [{
            id: 1,
            name: 'build',
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-01-01T00:00:00Z',
            completed_at: '2026-01-01T00:02:00Z',
            steps: [
              {
                name: 'valid step',
                status: 'completed',
                conclusion: 'success',
                number: 1,
                started_at: '2026-01-01T00:00:00Z',
                completed_at: '2026-01-01T00:01:00Z',
              },
              {
                name: 'malformed step',
                status: 'completed',
                conclusion: 'failure',
                number: 2,
                started_at: '2026-01-01T00:01:30Z',
                completed_at: '2026-01-01T00:01:00Z',
              },
              {
                name: 'invalid start step',
                status: 'completed',
                conclusion: 'failure',
                number: 3,
                started_at: 'not-a-date',
                completed_at: '2026-01-01T00:01:00Z',
              },
              {
                name: 'invalid completion step',
                status: 'completed',
                conclusion: 'failure',
                number: 4,
                started_at: '2026-01-01T00:01:00Z',
                completed_at: 'not-a-date',
              },
            ],
          }],
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml', count: 1 },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /valid step\s+avg: 1m 00s/);
    assert.doesNotMatch(text, /malformed step/);
    assert.doesNotMatch(text, /invalid start step/);
    assert.doesNotMatch(text, /invalid completion step/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('list_workflow_performance excludes skipped steps with timestamps', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(JSON.stringify({
        total_count: 1,
        workflow_runs: [{
          id: 1,
          run_number: 1,
          conclusion: 'success',
          run_started_at: '2026-01-01T00:00:00Z',
        }],
      }), { status: 200 });
    }
    if (url.includes('/actions/runs/1/jobs')) {
      return new Response(JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 1,
          name: 'build',
          conclusion: 'success',
          started_at: '2026-01-01T00:00:00Z',
          completed_at: '2026-01-01T00:02:00Z',
          steps: [{
            name: 'skipped step',
            conclusion: 'skipped',
            started_at: '2026-01-01T00:00:00Z',
            completed_at: '2026-01-01T00:01:00Z',
          }],
        }],
      }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml' },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /skipped step/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('list_workflow_performance excludes non-completed jobs with timestamps', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(JSON.stringify({
        total_count: 1,
        workflow_runs: [{
          id: 1,
          run_number: 1,
          conclusion: 'success',
          run_started_at: '2026-01-01T00:00:00Z',
        }],
      }), { status: 200 });
    }
    if (url.includes('/actions/runs/1/jobs')) {
      return new Response(JSON.stringify({
        total_count: 1,
        jobs: [{
          id: 1,
          name: 'still-running',
          status: 'in_progress',
          conclusion: null,
          started_at: '2026-01-01T00:00:00Z',
          completed_at: '2026-01-01T00:01:00Z',
          steps: [],
        }],
      }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: 'ci.yml' },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /still-running/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('get_billing_usage rejects path traversal identifiers through the registered tool', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const arguments_ of [{ owner: '..' }, { owner: 'org', repo: '..' }]) {
      const result = await client.callTool({ name: 'get_billing_usage', arguments: arguments_ });
      assert.equal(result.isError, true);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('get_billing_usage rejects punctuation-only identifiers before making requests', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount++;
    return new Response('unexpected request', { status: 500 });
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const arguments_ of [{ owner: '-' }, { owner: 'test-owner', repo: '_' }]) {
      const result = await client.callTool({ name: 'get_billing_usage', arguments: arguments_ });
      assert.equal(result.isError, true);
    }
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await client.close();
    await server.close();
  }
});

test('get_billing_usage ignores negative runner minutes when estimating cost', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/orgs/')) return new Response('not found', { status: 404 });
    if (url.includes('/users/')) {
      return new Response(
        JSON.stringify({
          total_minutes_used: 0,
          total_paid_minutes_used: 0,
          included_minutes: 100,
          minutes_used_breakdown: { UBUNTU: -5 },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'get_billing_usage',
      arguments: { owner: 'test-owner' },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Estimated cost:\s+\$0\.00/);
    assert.doesNotMatch(text, /UBUNTU/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('get_billing_usage clamps invalid aggregate billing minutes to zero', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/orgs/')) return new Response('not found', { status: 404 });
    if (url.includes('/users/')) {
      return new Response(
        JSON.stringify({
          total_minutes_used: -10,
          total_paid_minutes_used: -3,
          included_minutes: -100,
          minutes_used_breakdown: {},
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'get_billing_usage',
      arguments: { owner: 'test-owner' },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Total minutes used:\s+0 min/);
    assert.match(text, /Included minutes:\s+0 min/);
    assert.match(text, /Paid minutes:\s+0 min/);
    assert.match(text, /Plan utilisation:\s+N\/A%/);
    assert.doesNotMatch(text, /-10|-100|-3/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('get_billing_usage clamps invalid cache usage values to zero', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/settings/billing/actions')) {
      return new Response('not found', { status: 404 });
    }
    if (url.includes('/actions/cache/usage')) {
      return new Response(
        JSON.stringify({
          full_name: 'test-owner/test-repo',
          active_caches_size_in_bytes: -1,
          active_caches_count: -3,
        }),
        { status: 200 }
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'get_billing_usage',
      arguments: { owner: 'test-owner', repo: 'test-repo' },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Active caches:\s+0/);
    assert.match(text, /Total cache size:\s+0\.0 MB \(0\.000 GB\)/);
    assert.match(text, /Cache utilisation:\s+0\.0%/);
    assert.doesNotMatch(text, /-1|NaN/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('list_workflow_performance rejects an empty workflow identifier', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  let fetchCount = 0;
  process.env.GITHUB_TOKEN = 'test-token';
  globalThis.fetch = (async () => {
    fetchCount++;
    return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: '' },
    });
    assert.equal(result.isError, true);
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('list_workflow_performance rejects a whitespace-only workflow identifier', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  let fetchCount = 0;
  process.env.GITHUB_TOKEN = 'test-token';
  globalThis.fetch = (async () => {
    fetchCount++;
    return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: '   ' },
    });
    assert.equal(result.isError, true);
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('list_workflow_performance rejects workflow identifiers with surrounding whitespace', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  let fetchCount = 0;
  process.env.GITHUB_TOKEN = 'test-token';
  globalThis.fetch = (async () => {
    fetchCount++;
    return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
  }) as typeof fetch;

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'list_workflow_performance',
      arguments: { owner: 'test-owner', repo: 'test-repo', workflow_id: ' ci.yml ' },
    });
    assert.equal(result.isError, true);
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await client.close();
    await server.close();
  }
});

test('HTTP server handles concurrent MCP requests without crashing', async () => {
  const app = createHttpApp();
  const server = app.listen(0);
  const { port } = server.address() as { port: number };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('api.github.com')) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  try {
    const payload = (id: number) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: 'list_workflow_performance',
          arguments: {
            owner: 'test-owner',
            repo: 'test-repo',
            workflow_id: 'test.yml',
          },
        },
      });

    const sendRequest = (id: number) =>
      fetch(`http://localhost:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: payload(id),
      });

    const [res1, res2] = await Promise.all([sendRequest(1), sendRequest(2)]);

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    const json1 = await res1.json();
    const json2 = await res2.json();

    assert.equal(json1.id, 1);
    assert.equal(json2.id, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('list_workflow_performance paginates jobs when run has more than 100 jobs', async () => {
  const app = createHttpApp();
  const server = app.listen(0);
  const { port } = server.address() as { port: number };

  const requestedUrls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    requestedUrls.push(urlStr);
    if (urlStr.includes('/actions/workflows/ci.yml/runs')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 101,
              name: 'CI',
              status: 'completed',
              conclusion: 'success',
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-01T00:02:00Z',
              run_started_at: '2026-01-01T00:00:00Z',
              run_number: 42,
              html_url: 'https://github.com/test-owner/test-repo/actions/runs/101',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/actions/runs/101/jobs')) {
      const url = new URL(urlStr);
      const page = parseInt(url.searchParams.get('page') || '1', 10);
      if (page === 1) {
        const jobs = Array.from({ length: 100 }, (_, i) => ({
          id: i + 1,
          name: `job-${i + 1}`,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-01-01T00:00:00Z',
          completed_at: '2026-01-01T00:01:00Z',
          steps: [],
        }));
        return new Response(JSON.stringify({ total_count: 105, jobs }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (page === 2) {
        const jobs = Array.from({ length: 5 }, (_, i) => ({
          id: 101 + i,
          name: `job-${101 + i}`,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-01-01T00:00:00Z',
          completed_at: '2026-01-01T00:01:00Z',
          steps: [],
        }));
        return new Response(JSON.stringify({ total_count: 105, jobs }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ total_count: 105, jobs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  try {
    const res = await fetch(`http://localhost:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'list_workflow_performance',
          arguments: {
            owner: 'test-owner',
            repo: 'test-repo',
            workflow_id: 'ci.yml',
            count: 1,
          },
        },
      }),
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.error, undefined);
    const text = data.result.content[0].text;
    assert.match(text, /job-105/);
    assert.ok(requestedUrls.some((u) => u.includes('page=2')));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('get_billing_usage paginates jobs when recent run has more than 100 jobs', async () => {
  const app = createHttpApp();
  const server = app.listen(0);
  const { port } = server.address() as { port: number };

  const requestedUrls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = String(input);
    requestedUrls.push(urlStr);
    if (urlStr.includes('/settings/billing/actions')) {
      return new Response(
        JSON.stringify({
          total_minutes_used: 0,
          total_paid_minutes_used: 0,
          included_minutes: 2000,
          minutes_used_breakdown: {},
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/actions/cache/usage')) {
      return new Response(
        JSON.stringify({
          full_name: 'test-owner/test-repo',
          active_caches_size_in_bytes: 0,
          active_caches_count: 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/actions/runs?per_page=100&status=completed')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 202,
              name: 'Build',
              status: 'completed',
              conclusion: 'success',
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-01T00:02:00Z',
              run_started_at: '2026-01-01T00:00:00Z',
              run_number: 1,
              html_url: 'https://github.com/test-owner/test-repo/actions/runs/202',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/actions/runs/202/jobs')) {
      const url = new URL(urlStr);
      const page = parseInt(url.searchParams.get('page') || '1', 10);
      if (page === 1) {
        const jobs = Array.from({ length: 100 }, (_, i) => ({
          id: i + 1,
          name: `job-${i + 1}`,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-01-01T00:00:00Z',
          completed_at: '2026-01-01T00:01:00Z',
          steps: [],
        }));
        return new Response(JSON.stringify({ total_count: 105, jobs }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (page === 2) {
        const jobs = Array.from({ length: 5 }, (_, i) => ({
          id: 101 + i,
          name: `job-${101 + i}`,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-01-01T00:00:00Z',
          completed_at: '2026-01-01T00:01:00Z',
          steps: [],
        }));
        return new Response(JSON.stringify({ total_count: 105, jobs }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ total_count: 105, jobs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'test-token';

  try {
    const res = await fetch(`http://localhost:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_billing_usage',
          arguments: {
            owner: 'test-owner',
            repo: 'test-repo',
          },
        },
      }),
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.error, undefined);
    const text = data.result.content[0].text;
    assert.match(text, /Estimated cost \(Ubuntu\):\s+\$0\.84/);
    assert.ok(requestedUrls.some((u) => u.includes('page=2')));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalToken;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('analyze_workflow_config recognizes Java, Rust, and Go caching configurations', async () => {
  const app = createHttpApp();
  const server = app.listen(0);
  const { port } = server.address() as { port: number };

  const analyze = async (workflowContent: string) => {
    const res = await fetch(`http://localhost:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'analyze_workflow_config',
          arguments: {
            workflow_content: workflowContent,
          },
        },
      }),
    });
    const data = await res.json();
    return data.result.content[0].text as string;
  };

  try {
    const javaWorkflow = `
name: Java CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '17'
          cache: 'maven'
      - run: mvn install
`;
    const javaResult = await analyze(javaWorkflow);
    assert.match(javaResult, /\[OK\] \[caching\] Dependency caching is configured\./);
    assert.doesNotMatch(javaResult, /Dependency installation detected but no caching is configured\./);

    const rustWorkflow = `
name: Rust CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Swatinem/rust-cache@v2
      - run: cargo build --release
`;
    const rustResult = await analyze(rustWorkflow);
    assert.match(rustResult, /\[OK\] \[caching\] Dependency caching is configured\./);
    assert.doesNotMatch(rustResult, /Dependency installation detected but no caching is configured\./);

    const gradleWorkflow = `
name: Gradle CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '17'
          cache: 'gradle'
`;
    const gradleResult = await analyze(gradleWorkflow);
    assert.match(gradleResult, /\[OK\] \[caching\] Dependency caching is configured\./);

    const sbtWorkflow = `
name: SBT CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '17'
          cache: 'sbt'
`;
    const sbtResult = await analyze(sbtWorkflow);
    assert.match(sbtResult, /\[OK\] \[caching\] Dependency caching is configured\./);

    const uncachedJavaWorkflow = `
name: Uncached Java CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '17'
      - run: mvn install
`;
    const uncachedJavaResult = await analyze(uncachedJavaWorkflow);
    assert.match(uncachedJavaResult, /\[WARN\] \[caching\] Dependency installation detected but no caching is configured\./);

    const uncachedRustWorkflow = `
name: Uncached Rust CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: cargo build --release
`;
    const uncachedRustResult = await analyze(uncachedRustWorkflow);
    assert.match(uncachedRustResult, /\[WARN\] \[caching\] Dependency installation detected but no caching is configured\./);

    const goWorkflow = `
name: Go CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version: '1.22'
`;
    const goResult = await analyze(goWorkflow);
    assert.match(goResult, /\[OK\] \[caching\] Dependency caching is configured\./);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('analyze_workflow_config does not treat workflow metadata as a dependency install', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: npm install
on: push
jobs:
  build:
    name: npm install
    runs-on: ubuntu-24.04
    steps:
      - name: npm install
        run: echo done
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not treat setup-go as caching unrelated dependencies', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: Mixed CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-go@v5
        with:
          cache: true
      - run: npm ci
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a similarly named Rust cache action for the official action', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: Swatinem/rust-cache-helper@v1
      - run: cargo build
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a similarly named action for actions/cache', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: acme/actions/cache-not-real@v1
      - run: npm ci
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a similarly named action for setup-go caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: acme/actions/setup-go-not-real@v1
        with:
          cache: go-build
      - run: npm ci
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config ignores commands in full-line comments', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
# run: npm install
# runs-on: ubuntu-latest
jobs:
  build:
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
    assert.doesNotMatch(text, /Using ubuntu-latest which is a floating label\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config ignores commands in inline comments', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: echo ok # npm install
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config handles apostrophes and quoted values in inline comments', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const runValue of ["echo don't", "'echo ok # not a comment'"]) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: ${runValue} # npm install
`,
        },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./, runValue);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes flow-style setup-node caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with: {cache: npm}
      - run: npm ci
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[OK\] \[caching\] Dependency caching is configured\./);
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);

    const sequenceResult = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with: [cache: npm]
      - run: npm ci
`,
      },
    });
    const sequenceText = (sequenceResult.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(sequenceText, /\[OK\] \[caching\] Dependency caching is configured\./);
    assert.doesNotMatch(sequenceText, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a suffixed key for setup-node caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: npm ci
        with:
          not-cache: npm
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config detects pip3 dependency installs', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: Python CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: pip3 install -r requirements.txt
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config detects pnpm dependency installs', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: Node CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm install
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a hyphenated command for pip installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: my-pip install package
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a Cargo command prefix for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: cargo test-package
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a command ending in cargo for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: mycargo build
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not accept unsupported setup cache values', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          cache: npm-invalid
      - run: npm ci
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[WARN\] \[caching\] Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /\[OK\] \[caching\] Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a suffixed key for Python caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: pip install -r requirements.txt
        with:
          not-cache: pip
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a suffixed key for Java caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: mvn install
        with:
          not-cache: maven
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /Dependency caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes npm shell delimiters without matching subcommands', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const command of ['npm install; echo done', 'npm install&&npm test', 'npm ci|npm test']) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: ${command}
`,
        },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.match(text, /Dependency installation detected but no caching is configured\./, command);
      assert.match(text, /No matrix strategy detected\./, command);
    }

    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: npm install-package
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a pip command prefix for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: pip install-package
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a Maven command prefix for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: mvn install-package
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a Maven executable suffix for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: ./notmvn install
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a yarn version check for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: yarn --version
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a Yarn help command for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: yarn --help
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a yarn install subcommand for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const command of ['yarn install-helper', 'yarn install_helper']) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: ${command}
`,
        },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./, command);
      assert.doesNotMatch(text, /No matrix strategy detected\./, command);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a hyphenated command for yarn installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: not-yarn install
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes yarn install flags', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const command of ['yarn --frozen-lockfile', 'yarn --immutable', 'yarn --offline']) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: ${command}
`,
        },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.match(text, /Dependency installation detected but no caching is configured\./, command);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes job-level concurrency configurations', async () => {
  const app = createHttpApp();
  const server = app.listen(0);
  const { port } = server.address() as { port: number };

  const analyze = async (workflowContent: string) => {
    const res = await fetch(`http://localhost:${port}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'analyze_workflow_config',
          arguments: {
            workflow_content: workflowContent,
          },
        },
      }),
    });
    const data = await res.json();
    return data.result.content[0].text as string;
  };

  try {
    const jobConcurrencyWorkflow = `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    concurrency:
      group: ci-\${{ github.ref }}
      cancel-in-progress: true
    steps:
      - uses: actions/checkout@v4
`;
    const result = await analyze(jobConcurrencyWorkflow);
    assert.match(result, /\[OK\] \[concurrency\] Concurrency with cancel-in-progress: true is configured\./);
    assert.doesNotMatch(result, /No concurrency group is configured\./);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('analyze_workflow_config does not mistake a suffixed matrix key for a matrix strategy', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    not-matrix: true
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Matrix strategy is in use\./);
    assert.doesNotMatch(text, /Matrix fail-fast is not set to false\./);
    assert.doesNotMatch(text, /No max-parallel limit is set on the matrix\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes block and flow-style matrix strategies', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const strategy of [
      `strategy:\n      matrix:\n        node: [20]`,
      `strategy: { matrix: { node: [20] } }`,
    ]) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    ${strategy}
    steps: []
`,
        },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.match(text, /Matrix strategy is in use \(/, strategy);
      assert.match(text, /Matrix fail-fast is not set to false\./, strategy);
      assert.match(text, /No max-parallel limit is set on the matrix\./, strategy);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a prefixed max-parallel key for the real setting', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    strategy:
      not-max-parallel: 4
      matrix:
        node: [20]
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /No max-parallel limit is set on the matrix\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes block, flow, and explicit max-parallel keys', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const strategy of [
      `strategy:
      max-parallel : 4
      matrix:
        node: [20]`,
      `strategy: { matrix: { node: [20] }, max-parallel : 4 }`,
      `strategy:
      ? max-parallel
      : 4
      matrix:
        node: [20]`,
    ]) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    ${strategy}
    steps: []
`,
        },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.doesNotMatch(text, /No max-parallel limit is set on the matrix\./, strategy);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not accept a suffixed fail-fast value', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    strategy:
      fail-fast: falsehood
      matrix:
        node: [20]
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Matrix fail-fast is not set to false\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a prefixed fail-fast key for the real setting', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    strategy:
      not-fail-fast: false
      matrix:
        node: [20]
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Matrix fail-fast is not set to false\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not accept a suffixed cancel-in-progress value', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    concurrency:
      group: ci
      cancel-in-progress: trueish
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Concurrency group configured but cancel-in-progress is not true\./);
    assert.doesNotMatch(text, /Concurrency with cancel-in-progress: true is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a prefixed cancel-in-progress key for the real setting', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    concurrency:
      group: ci
      not-cancel-in-progress: true
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Concurrency group configured but cancel-in-progress is not true\./);
    assert.doesNotMatch(text, /Concurrency with cancel-in-progress: true is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a suffixed timeout key for timeout-minutes', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const workflows = [
      {
        content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    job-timeout-minutes: 5
    steps: []
`,
        expected: /No timeout-minutes is set on any job\./,
      },
      {
        content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps: []
`,
        expected: /timeout-minutes is configured on at least one job\./,
      },
      {
        content: `
on: push
jobs: {build: {runs-on: ubuntu-24.04, timeout-minutes: 5, steps: []}}
`,
        expected: /timeout-minutes is configured on at least one job\./,
      },
      {
        content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: echo hello
        timeout-minutes: 5
`,
        expected: /No timeout-minutes is set on any job\./,
      },
    ];
    const stepOnly = workflows[workflows.length - 1];
    const inline = stepOnly.content.replace(
      /steps:\n\s+- run: (.+)\n\s+timeout-minutes: (\d+)/,
      'steps: [{run: $1, timeout-minutes: $2}]',
    );
    assert.notEqual(inline, stepOnly.content);
    workflows.push({ content: inline, expected: stepOnly.expected });

    for (const workflow of workflows) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: { workflow_content: workflow.content },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.match(text, workflow.expected, workflow.content);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not accept a zero job timeout', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    for (const setting of ['0', '0 # disabled']) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `on: push\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    timeout-minutes: ${setting}\n    steps: []\n`,
        },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.match(text, /No timeout-minutes is set on any job\./);
      assert.doesNotMatch(text, /timeout-minutes is configured on at least one job\./);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config accepts an expression job timeout', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `on: push\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    timeout-minutes: \${{ inputs.timeout }}\n    steps: []\n`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /timeout-minutes is configured on at least one job\./);
    assert.doesNotMatch(text, /No timeout-minutes is set on any job\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes flow-style concurrency configurations', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
"concurrency": {group: ci, cancel-in-progress: true}
jobs:
  build:
    runs-on: ubuntu-24.04
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[OK\] \[concurrency\] Concurrency with cancel-in-progress: true is configured\./);
    assert.doesNotMatch(text, /No concurrency group is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a prefixed npm command for installation', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: my-npm install
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Dependency installation detected but no caching is configured\./);
    assert.doesNotMatch(text, /No matrix strategy detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config detects quoted ubuntu-latest runners', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  build:
    runs-on: 'ubuntu-latest'
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[INFO\] \[runner\] Using ubuntu-latest which is a floating label\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config detects ubuntu-latest in multiline runner labels', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on:
      - ubuntu-latest
    steps: []
`,
      },
    });
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Using ubuntu-latest which is a floating label\./
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes quoted full checkout depth', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: '0'
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[INFO\] \[checkout\] Full git history is being fetched \(fetch-depth: 0\)\./);
    assert.doesNotMatch(text, /Shallow clone \(default fetch-depth: 1\) is used/);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes flow-style checkout depth', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with: {fetch-depth: "0"}
      - uses: actions/checkout@v4
        with: {fetch-depth: 0}
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[INFO\] \[checkout\] Full git history is being fetched \(fetch-depth: 0\)\./);
    assert.doesNotMatch(text, /Shallow clone \(default fetch-depth: 1\) is used/);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes zero-valued checkout depth with leading zeros', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: '00'
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[INFO\] \[checkout\] Full git history is being fetched \(fetch-depth: 0\)\./);
    assert.doesNotMatch(text, /Shallow clone \(default fetch-depth: 1\) is used/);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not claim a shallow clone when checkout is absent', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: echo "No checkout needed"
`,
      },
    });
    assert.doesNotMatch(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Shallow clone \(default fetch-depth: 1\) is used/
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config ignores suffixed checkout depth keys', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with:
          not-fetch-depth: 0
          not.fetch-depth: 0
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Full git history is being fetched \(fetch-depth: 0\)\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config keeps quoted ubuntu-latest warnings with mixed runner labels', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  latest:
    runs-on: 'ubuntu-latest'
    steps: []
  pinned:
    runs-on: 'ubuntu-24.04'
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /\[INFO\] \[runner\] Using ubuntu-latest which is a floating label\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a custom runner label for ubuntu-latest', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest-custom
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /\[INFO\] \[runner\] Using ubuntu-latest which is a floating label\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a custom runner label for self-hosted', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: [push]
jobs:
  build:
    runs-on: custom-self-hosted
    steps: []
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /\[INFO\] \[runner\] Self-hosted runners are in use\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes self-hosted runners in multiline labels', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const workflows = [
      `
name: CI
on: [push]
jobs:
  build:
    runs-on:
      - self-hosted
      - linux
    steps: []
`,
      `
name: CI
on: [push]
jobs:
  build:
    runs-on:
      - "self-hosted"
      - linux
    steps: []
`,
      `
name: CI
on: [push]
jobs:
  build:
    runs-on: [
      "self-hosted",
      linux
    ]
    steps: []
`,
    ];

    for (const workflow_content of workflows) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: { workflow_content },
      });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      assert.match(text, /\[INFO\] \[runner\] Self-hosted runners are in use\./);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config rejects text where runs-on is mistaken for the on key', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: Not a workflow
runs-on: ubuntu-latest
steps: []
`,
      },
    });
    assert.equal(result.isError, true);
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /does not appear to be a GitHub Actions workflow/
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config rejects nested workflow keys', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
metadata:
  on: push
steps: []
`,
      },
    });
    assert.equal(result.isError, true);
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /does not appear to be a GitHub Actions workflow/
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config rejects case-mismatched root workflow keys', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: { workflow_content: 'ON: push\n' },
    });
    assert.equal(result.isError, true);
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /does not appear to be a GitHub Actions workflow/
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config accepts uniformly indented root mappings', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
  name: Indented workflow
  on: push
  jobs:
    build:
      runs-on: ubuntu-latest
      steps: []
`,
      },
    });
    assert.equal(result.isError, undefined);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config analyzes triggers in uniformly indented root mappings', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
  on:
    push:
  jobs:
    build:
      runs-on: ubuntu-24.04
      steps: []
`,
      },
    });
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Push trigger has no paths filter\./
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes quoted root trigger keys', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
"on":
  push:
jobs:
  build:
    runs-on: ubuntu-24.04
    steps: []
`,
      },
    });
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Push trigger has no paths filter\./
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes quoted scalar trigger values', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
"on": "push"
jobs:
  build:
    runs-on: ubuntu-24.04
    steps: []
`,
      },
    });
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Push trigger has no paths filter\./
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes inline flow mapping push triggers', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const analyze = async (trigger: string) => {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: {
          workflow_content: `\non: ${trigger}\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps: []\n`,
        },
      });
      return (result.content as Array<{ type: string; text: string }>)[0].text;
    };

    assert.match(await analyze('{push: {branches: [main]}}'), /Push trigger has no paths filter\./);
    const both = await analyze('{pull_request: {branches: [main]}, push: {branches: [main]}}');
    assert.match(both, /Push trigger has no paths filter\./);
    assert.match(both, /Workflow triggers on both push and pull_request events\./);
    assert.doesNotMatch(
      await analyze('{pull_request: {branches: [main]}, push: {paths: [src/**]}}'),
      /Push trigger has no paths filter\./
    );
    assert.doesNotMatch(await analyze('{notpush: {branches: [main]}}'), /Push trigger has no paths filter\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config accepts workflows with a UTF-8 BOM', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: '\uFEFFon: push\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps: []\n',
      },
    });

    assert.equal(result.isError, undefined);
    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Push trigger has no paths filter\./
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake an unrelated paths suffix for a push filter', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    artifact-paths: dist/**
    steps: []
`,
      },
    });

    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Push trigger has no paths filter\./
    );
  } finally {
    await client.close();
  }
});

test('analyze_workflow_config ignores action paths inputs when checking push filters', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on:
  push:
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: dorny/paths-filter@v3
        with:
          paths:
            - src/**
`,
      },
    });

    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /Push trigger has no paths filter\./
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes push paths filters and ignores block scalar content', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const workflows = [
      {
        content: `
on:
  push:
    paths:
      - src/**
jobs:
  build:
    runs-on: ubuntu-24.04
    steps: []
`,
        expectsPushFilterWarning: false,
      },
      {
        content: `
on:
  push:
    paths-ignore:
      - docs/**
jobs:
  build:
    runs-on: ubuntu-24.04
    steps: []
`,
        expectsPushFilterWarning: false,
      },
      {
        content: `
name: CI
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: |
          on:
            push:
              paths:
                - docs/**
on: push
jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps: []
`,
        expectsPushFilterWarning: true,
      },
    ];

    for (const workflow of workflows) {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: { workflow_content: workflow.content },
      });

      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      if (workflow.expectsPushFilterWarning) {
        assert.match(text, /Push trigger has no paths filter\./, workflow.content);
      } else {
        assert.doesNotMatch(text, /Push trigger has no paths filter\./, workflow.content);
      }
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config ignores pull_request keys outside root triggers', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: { workflow_content: `on: push\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: example/action@v1\n        with:\n          pull_request: false\n` },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Workflow triggers on both push and pull_request events\./);

    const nestedEventResult = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `on:\n  push:\n    branches:\n      pull_request: false\njobs:\n  build:\n    runs-on: ubuntu-24.04\n    steps: []\n`,
      },
    });
    const nestedEventText = (nestedEventResult.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(nestedEventText, /Workflow triggers on both push and pull_request events\./);

    const { readFileSync } = await import('node:fs');
    const projectWorkflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const positive = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: { workflow_content: projectWorkflow },
    });
    const report = (positive.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(report, /Workflow triggers on both push and pull_request events\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config ignores env-like lines inside block scalar content', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
env:
  GLOBAL_VALUE: global
jobs:
  build:
    runs-on: ubuntu-24.04
    env:
      JOB_VALUE: job
    steps:
      - run: |
          env:one
          env:two
          env:three
          env:four
  deploy:
    runs-on: ubuntu-24.04
    env:
      DEPLOY_VALUE: deploy
  verify:
    runs-on: ubuntu-24.04
    env:
      VERIFY_VALUE: verify
`,
      },
    });

    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /4 separate "env:" blocks detected\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config ignores timeout keys inside block scalar content', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: |2-
          timeout-minutes: 5
`,
      },
    });

    assert.match(
      (result.content as Array<{ type: string; text: string }>)[0].text,
      /No timeout-minutes is set on any job\./
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a prefixed command for a Docker build', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: mydocker build image
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Docker build detected but no layer caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config detects a Docker build command without layer caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: docker build -t app .
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Docker build detected but no layer caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not treat unrelated type=gha values as Docker caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const workflow = `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: example/cache-action@v1
        with:
          backend: type=gha
      - run: docker build -t app .
`;
    const analyze = async (workflow_content: string) => {
      const result = await client.callTool({
        name: 'analyze_workflow_config',
        arguments: { workflow_content },
      });
      return (result.content as Array<{ type: string; text: string }>)[0].text;
    };
    assert.match(await analyze(workflow), /Docker build detected but no layer caching is configured\./);
    const cached = workflow.replace(
      'run: docker build -t app .',
      ['run: |', '          docker build \\', '            --cache-from type=gha -t app .'].join('\n'),
    );
    assert.match(await analyze(cached), /Docker layer caching is configured\./);
    const printed = workflow.replace('run: docker build -t app .', 'run: echo "docker build --cache-from type=gha"');
    assert.doesNotMatch(await analyze(printed), /Docker (?:layer caching is configured|build detected)/);
    const quoted = workflow.replace('run: docker build -t app .', 'run: "docker build --cache-from type=gha ."');
    assert.match(await analyze(quoted), /Docker layer caching is configured\./);
    const commented = cached.replace('--cache-from type=gha -t app .', '-t app . # --cache-from type=gha');
    assert.match(await analyze(commented), /Docker build detected but no layer caching is configured\./);
    const inline = workflow.replace('-t app .', '-t app . # --cache-from type=gha');
    for (const content of [inline, inline.replace(/run: (.*)/, 'run: "$1"')]) {
      assert.match(await analyze(content), /Docker build detected but no layer caching is configured\./);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a prefixed Docker cache key for layer caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    not-cache-from: true
    steps:
      - run: docker build -t app .
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Docker build detected but no layer caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config recognizes the Docker build-push action with layer caching', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: docker/build-push-action@v6
        with:
          cache-from: type=gha
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /Docker layer caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a similarly named Docker action for the official action', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: docker/build-push-action-helper@v1
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.doesNotMatch(text, /Docker layer caching is configured\./);
    assert.doesNotMatch(text, /Docker build detected but no layer caching is configured\./);
  } finally {
    await client.close();
    await server.close();
  }
});

test('analyze_workflow_config does not mistake a similarly named artifact action for the official action', async () => {
  const server = createMcpServer();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: 'analyze_workflow_config',
      arguments: {
        workflow_content: `
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/upload-artifact@v4
      - uses: actions/download-artifact@v4
      - uses: acme/actions/upload-artifact-helper@v1
      - uses: acme/actions/download-artifact-helper@v1
`,
      },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /1 artifact upload\(s\) and 1 download\(s\) found/);
    assert.doesNotMatch(text, /2 artifact upload\(s\)/);
  } finally {
    await client.close();
    await server.close();
  }
});



