#!/usr/bin/env node

import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { z } from 'zod';

const require = createRequire(import.meta.url);
const { version: VERSION } = require('../package.json');

// ---------------------------------------------------------------------------
// GitHub API helpers
// ---------------------------------------------------------------------------

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function githubToken(): string {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error('GITHUB_TOKEN environment variable is not set');
  }
  return token;
}

async function githubFetch<T>(path: string, retries = 3): Promise<T> {
  const token = githubToken();
  const url = `https://api.github.com${path}`;

  let lastError: Error | null = null;
  let delay = 1000;

  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': `gha-intel-mcp/${VERSION}`,
        },
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, delay));
        delay *= 2;
        continue;
      }
      break;
    }

    const remaining = res.headers.get('X-RateLimit-Remaining');
    if (remaining !== null) {
      process.stderr.write(`GitHub rate limit remaining: ${remaining}\n`);
    }

    if (res.status === 429) {
      const retryAfter = res.headers.get('Retry-After');
      let waitMs = delay;
      if (retryAfter) {
        const retryAfterSeconds = Number(retryAfter);
        if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
          waitMs = Math.min(retryAfterSeconds * 1000, MAX_TIMER_DELAY_MS);
        } else {
          const retryAt = Date.parse(retryAfter);
          if (Number.isFinite(retryAt)) {
            waitMs = Math.min(Math.max(0, retryAt - Date.now()), MAX_TIMER_DELAY_MS);
          }
        }
      }
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, waitMs));
        delay *= 2;
        continue;
      }
      const body = await res.text().catch(() => '');
      lastError = new Error(`GitHub API error 429 (rate limited) for ${url}: ${body}`);
      break;
    }

    if (res.status >= 500 && attempt < retries) {
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
      continue;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`GitHub API error ${res.status} for ${url}: ${body}`);
    }

    return res.json() as Promise<T>;
  }

  throw lastError ?? new Error(`GitHub API request failed for ${url}`);
}

// ---------------------------------------------------------------------------
// Concurrency helper
// ---------------------------------------------------------------------------

async function parallelMap<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency = 10
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    results.push(...(await Promise.all(batch.map(fn))));
  }
  return results;
}

// ---------------------------------------------------------------------------
// Type definitions matching GitHub API responses
// ---------------------------------------------------------------------------

interface WorkflowRunsResponse {
  total_count: number;
  workflow_runs: WorkflowRun[];
}

interface WorkflowRun {
  id: number;
  name: string | null;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  run_started_at: string | null;
  run_number: number;
  html_url: string;
}

interface JobsResponse {
  total_count: number;
  jobs: Job[];
}

interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  steps: Step[];
}

interface Step {
  name: string;
  status: string;
  conclusion: string | null;
  number: number;
  started_at: string | null;
  completed_at: string | null;
}

interface CacheUsageResponse {
  full_name: string;
  active_caches_size_in_bytes: number;
  active_caches_count: number;
}

async function fetchRunJobs(owner: string, repo: string, runId: number): Promise<Job[]> {
  const jobs: Job[] = [];
  let page = 1;
  while (true) {
    const data = await githubFetch<JobsResponse>(
      `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100&page=${page}`
    );
    jobs.push(...data.jobs);
    if (jobs.length >= data.total_count || data.jobs.length < 100) {
      break;
    }
    page++;
  }
  return jobs;
}

// ---------------------------------------------------------------------------
// Utility: duration helpers
// ---------------------------------------------------------------------------

export function durationSeconds(start: string | null, end: string | null): number {
  if (!start || !end) return 0;
  const startTime = new Date(start).getTime();
  const endTime = new Date(end).getTime();
  if (Number.isNaN(startTime) || Number.isNaN(endTime)) return 0;
  return Math.max(0, (endTime - startTime) / 1000);
}

export function percentile(sorted: number[], p: number): number {
  const finiteValues = sorted.filter(Number.isFinite).sort((a, b) => a - b);
  if (finiteValues.length === 0 || !Number.isFinite(p) || p < 0 || p > 100) return 0;
  const idx = Math.ceil((p / 100) * finiteValues.length) - 1;
  return finiteValues[Math.max(0, Math.min(idx, finiteValues.length - 1))];
}

export function avg(values: number[]): number {
  const finiteValues = values.filter(Number.isFinite);
  if (finiteValues.length === 0) return 0;

  let scale = 0;
  for (const value of finiteValues) {
    scale = Math.max(scale, Math.abs(value));
  }
  if (scale === 0) return 0;

  let normalizedTotal = 0;
  let compensation = 0;
  let underflowedTotal = 0;
  let underflowedCompensation = 0;
  for (const value of finiteValues) {
    const normalizedValue = value / scale;
    if (normalizedValue === 0 && value !== 0) {
      const nextUnderflowedTotal = underflowedTotal + value;
      if (Math.abs(underflowedTotal) >= Math.abs(value)) {
        underflowedCompensation += (underflowedTotal - nextUnderflowedTotal) + value;
      } else {
        underflowedCompensation += (value - nextUnderflowedTotal) + underflowedTotal;
      }
      underflowedTotal = nextUnderflowedTotal;
      continue;
    }
    const nextTotal = normalizedTotal + normalizedValue;
    if (Math.abs(normalizedTotal) >= Math.abs(normalizedValue)) {
      compensation += (normalizedTotal - nextTotal) + normalizedValue;
    } else {
      compensation += (normalizedValue - nextTotal) + normalizedTotal;
    }
    normalizedTotal = nextTotal;
  }
  return (
    ((normalizedTotal + compensation) / finiteValues.length) * scale +
    (underflowedTotal + underflowedCompensation) / finiteValues.length
  );
}

export function fmtSeconds(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '0.0s';
  const seconds = s.toFixed(1);
  if (Number(seconds) < 60) return `${seconds}s`;
  if (s > Number.MAX_SAFE_INTEGER) {
    const totalSec = BigInt(Math.round(s));
    const m = totalSec / 60n;
    const rem = String(totalSec % 60n).padStart(2, '0');
    return `${m}m ${rem}s`;
  }
  const totalSec = Math.round(s);
  const m = Math.floor(totalSec / 60);
  const rem = String(totalSec % 60).padStart(2, '0');
  return `${m}m ${rem}s`;
}

// Compute wall-clock seconds and billable seconds from a list of jobs.
// Wall-clock: earliest job start → latest job completion (parallel-aware).
// Billable:   sum of all individual job durations (what GitHub charges).
export function computeRunTiming(jobs: Job[]): { wall_clock_seconds: number; billable_seconds: number } {
  let earliestStart: number | null = null;
  let latestEnd: number | null = null;
  let billable = 0;

  for (const job of jobs) {
    if (job.status !== 'completed' || job.conclusion === 'skipped') continue;
    if (job.started_at && job.completed_at) {
      const start = new Date(job.started_at).getTime();
      const end = new Date(job.completed_at).getTime();
      if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
        if (earliestStart === null || start < earliestStart) earliestStart = start;
        if (latestEnd === null || end > latestEnd) latestEnd = end;
        const durationSeconds = Math.max(0, (end - start) / 1000);
        billable += Math.max(1, Math.ceil(durationSeconds / 60)) * 60;
      }
    }
  }

  const wallClock =
    earliestStart !== null && latestEnd !== null
      ? Math.max(0, (latestEnd - earliestStart) / 1000)
      : 0;

  return { wall_clock_seconds: wallClock, billable_seconds: billable };
}

// ---------------------------------------------------------------------------
// Input validation schema helpers
// ---------------------------------------------------------------------------

const ownerSchema = z
  .string()
  .regex(/^[a-zA-Z0-9._-]+$/, 'owner must contain only alphanumeric characters, dots, hyphens, or underscores')
  .refine((value) => /[a-zA-Z0-9]/.test(value), 'owner must contain at least one alphanumeric character')
  .refine((value) => value !== '.' && value !== '..', 'owner must not be a path traversal segment')
  .describe('GitHub repository owner (user or org)');

const repoSchema = z
  .string()
  .regex(/^[a-zA-Z0-9._-]+$/, 'repo must contain only alphanumeric characters, dots, hyphens, or underscores')
  .refine((value) => /[a-zA-Z0-9]/.test(value), 'repo must contain at least one alphanumeric character')
  .refine((value) => value !== '.' && value !== '..', 'repo must not be a path traversal segment')
  .describe('GitHub repository name');

export const billingUsageInputSchema = z.object({
  owner: ownerSchema.describe('GitHub username or organisation name'),
  repo: repoSchema
    .optional()
    .describe(
      'Optional repository name to scope usage. When provided, returns repo-level cache stats and recent run timing.'
    ),
});

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

export function registerTools(server: McpServer): void {

// ---------------------------------------------------------------------------
// Tool 1: list_workflow_performance
// ---------------------------------------------------------------------------

server.registerTool(
  'list_workflow_performance',
  {
    title: 'List Workflow Performance',
    description:
      'Fetch the last N workflow runs and compute job-level timing statistics ' +
      '(avg, min, max, p95) across those runs. Useful for identifying slow jobs and trends.',
    inputSchema: z.object({
      owner: ownerSchema,
      repo: repoSchema,
      workflow_id: z
        .string()
        .min(1, 'workflow_id must not be empty')
        .refine((value) => value.trim().length > 0, 'workflow_id must not be whitespace')
        .refine((value) => value === value.trim(), 'workflow_id must not have surrounding whitespace')
        .describe('Workflow file name (e.g. ci.yml) or numeric workflow ID'),
      count: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Number of recent runs to analyse (default: 10, max: 100)'),
    }),
  },
  async ({ owner, repo, workflow_id, count = 10 }) => {
    try {
      const runsData = await githubFetch<WorkflowRunsResponse>(
        `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow_id)}/runs?per_page=${count}&status=completed`
      );

      const runs = runsData.workflow_runs.slice(0, count);

      if (runs.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `No completed runs found for workflow "${workflow_id}" in ${owner}/${repo}.`,
            },
          ],
        };
      }

      // Collect per-job durations keyed by job name
      const jobDurations: Record<string, number[]> = {};
      const stepDurations: Record<string, Record<string, number[]>> = {};
      const runSummaries: Array<{
        run_number: number;
        conclusion: string | null;
        started_at: string | null;
        wall_clock_seconds: number;
        billable_seconds: number;
      }> = [];

      const jobsPerRun = await parallelMap(runs, (run) =>
        fetchRunJobs(owner, repo, run.id)
      );

      for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        const jobs = jobsPerRun[i];
        const { wall_clock_seconds, billable_seconds } = computeRunTiming(jobs);

        for (const job of jobs) {
          // Jobs that were skipped never executed and carry no timestamps.
          // durationSeconds would return 0 for them, injecting bogus samples
          // that drag down the average, force min to 0s, and overcount runs.
          if (job.status !== 'completed' || job.conclusion === 'skipped') continue;
          if (!job.started_at || !job.completed_at) continue;

          const jobStart = new Date(job.started_at).getTime();
          const jobEnd = new Date(job.completed_at).getTime();
          if (Number.isNaN(jobStart) || Number.isNaN(jobEnd) || jobEnd < jobStart) continue;

          const dur = durationSeconds(job.started_at, job.completed_at);

          if (!jobDurations[job.name]) jobDurations[job.name] = [];
          jobDurations[job.name].push(dur);

          if (!stepDurations[job.name]) stepDurations[job.name] = {};
          for (const step of job.steps) {
            if (step.conclusion === 'skipped') continue;
            if (!step.started_at || !step.completed_at) continue;
            const stepStart = new Date(step.started_at).getTime();
            const stepEnd = new Date(step.completed_at).getTime();
            if (Number.isNaN(stepStart) || Number.isNaN(stepEnd) || stepEnd < stepStart) continue;
            const sDur = durationSeconds(step.started_at, step.completed_at);
            if (!stepDurations[job.name][step.name]) stepDurations[job.name][step.name] = [];
            stepDurations[job.name][step.name].push(sDur);
          }
        }

        runSummaries.push({
          run_number: run.run_number,
          conclusion: run.conclusion,
          started_at: run.run_started_at,
          wall_clock_seconds,
          billable_seconds,
        });
      }

      // Build job stats
      const jobStats = Object.entries(jobDurations).map(([name, durations]) => {
        const sorted = [...durations].sort((a, b) => a - b);
        return {
          job: name,
          runs_analysed: durations.length,
          avg: fmtSeconds(avg(durations)),
          min: fmtSeconds(sorted[0]),
          max: fmtSeconds(sorted[sorted.length - 1]),
          p95: fmtSeconds(percentile(sorted, 95)),
          raw_avg_seconds: parseFloat(avg(durations).toFixed(1)),
        };
      });

      // Sort by avg descending (slowest first)
      jobStats.sort((a, b) => b.raw_avg_seconds - a.raw_avg_seconds);

      // Build step stats for top jobs
      const topJobNames = jobStats.slice(0, 5).map((j) => j.job);
      const topStepStats: Record<
        string,
        Array<{ step: string; avg: string; p95: string; raw_avg_seconds: number }>
      > = {};
      for (const jobName of topJobNames) {
        if (!stepDurations[jobName]) continue;
        const steps = Object.entries(stepDurations[jobName]).map(([stepName, durations]) => {
          const sorted = [...durations].sort((a, b) => a - b);
          return {
            step: stepName,
            avg: fmtSeconds(avg(durations)),
            p95: fmtSeconds(percentile(sorted, 95)),
            raw_avg_seconds: parseFloat(avg(durations).toFixed(1)),
          };
        });
        steps.sort((a, b) => b.raw_avg_seconds - a.raw_avg_seconds);
        topStepStats[jobName] = steps.slice(0, 10);
      }

      const wallClockValues = runSummaries.map((r) => r.wall_clock_seconds).sort((a, b) => a - b);
      const billableValues = runSummaries.map((r) => r.billable_seconds).sort((a, b) => a - b);

      const report: Record<string, unknown> = {
        workflow: workflow_id,
        repository: `${owner}/${repo}`,
        runs_analysed: runs.length,
        overall_timing: {
          avg_wall_clock: fmtSeconds(avg(wallClockValues)),
          min_wall_clock: fmtSeconds(wallClockValues[0] ?? 0),
          max_wall_clock: fmtSeconds(wallClockValues[wallClockValues.length - 1] ?? 0),
          p95_wall_clock: fmtSeconds(percentile(wallClockValues, 95)),
          avg_billable: fmtSeconds(avg(billableValues)),
          p95_billable: fmtSeconds(percentile(billableValues, 95)),
        },
        job_stats: jobStats.map(({ raw_avg_seconds: _, ...rest }) => rest),
        top_job_step_breakdown: topStepStats,
        recent_runs: runSummaries.slice(0, 10),
      };

      const ot = report.overall_timing as Record<string, string>;
      const lines: string[] = [
        `Workflow Performance: ${workflow_id} (${owner}/${repo})`,
        `Runs analysed: ${runs.length}`,
        '',
        'Overall run timing (wall-clock = parallel-aware; billable = sum of all jobs):',
        `  wall-clock  avg: ${ot['avg_wall_clock']}  min: ${ot['min_wall_clock']}  max: ${ot['max_wall_clock']}  p95: ${ot['p95_wall_clock']}`,
        `  billable    avg: ${ot['avg_billable']}  p95: ${ot['p95_billable']}`,
        '',
        'Job breakdown (slowest first):',
        ...jobStats.map(
          (j) =>
            `  ${j.job.padEnd(40)} avg: ${j.avg.padEnd(10)} min: ${j.min.padEnd(10)} max: ${j.max.padEnd(10)} p95: ${j.p95}`
        ),
      ];

      for (const [jobName, steps] of Object.entries(topStepStats)) {
        lines.push('', `  Top steps in "${jobName}":`);
        for (const s of steps) {
          lines.push(`    ${s.step.padEnd(50)} avg: ${s.avg.padEnd(10)} p95: ${s.p95}`);
        }
      }

      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 2: analyze_workflow_config
// ---------------------------------------------------------------------------

interface Finding {
  severity: 'good' | 'info' | 'warning' | 'critical';
  category: string;
  message: string;
  recommendation?: string;
}

function stripYamlComment(line: string): string {
  let quote: 'single' | 'double' | null = null;

  const isQuotedScalarStart = (index: number): boolean => {
    const prefix = line.slice(0, index);
    return (
      index === 0 ||
      /:\s*$/.test(prefix) ||
      /^\s*-\s*$/.test(prefix) ||
      /[\[,\{]\s*$/.test(prefix)
    );
  };

  for (let index = 0; index < line.length; index++) {
    const character = line[index];

    if (quote === 'single') {
      if (character === "'" && line[index + 1] === "'") {
        index++;
      } else if (character === "'") {
        quote = null;
      }
      continue;
    }

    if (quote === 'double') {
      if (character === '\\') {
        index++;
      } else if (character === '"') {
        quote = null;
      }
      continue;
    }

    if (character === "'" && isQuotedScalarStart(index)) {
      quote = 'single';
    } else if (character === '"' && isQuotedScalarStart(index)) {
      quote = 'double';
    } else if (character === '#' && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index);
    }
  }

  return line;
}

function stripYamlBlockScalarContent(lines: string[]): string[] {
  let scalarIndent: number | null = null;

  return lines.map((line) => {
    const uncommented = stripYamlComment(line);
    const trimmed = uncommented.trim();
    const indent = uncommented.length - uncommented.trimStart().length;

    if (scalarIndent !== null) {
      if (trimmed === '') return '';
      if (indent > scalarIndent) return '';
      scalarIndent = null;
    }

    if (/:[ \t]*[|>](?:[+-]?\d+|\d+[+-]?|)[ \t]*$/.test(trimmed)) scalarIndent = indent;
    return uncommented;
  });
}

function flowEntries(uncommented: string): string[] {
  if (!uncommented.startsWith('{')) return [];
  const contentStart = 1;
  let depth = 1;
  let quote: 'single' | 'double' | null = null;
  let entryStart = contentStart;
  const entries: string[] = [];

  for (let index = contentStart; index < uncommented.length; index += 1) {
    const character = uncommented[index];
    if (quote === 'single') {
      if (character === "'" && uncommented[index + 1] === "'") index += 1;
      else if (character === "'") quote = null;
      continue;
    }
    if (quote === 'double') {
      if (character === '\\') index += 1;
      else if (character === '"') quote = null;
      continue;
    }
    if (character === "'") quote = 'single';
    else if (character === '"') quote = 'double';
    else if (character === '{' || character === '[') depth += 1;
    else if (character === '}' || character === ']') {
      depth -= 1;
      if (depth === 0) {
        entries.push(uncommented.slice(entryStart, index));
        break;
      }
    } else if (character === ',' && depth === 1) {
      entries.push(uncommented.slice(entryStart, index));
      entryStart = index + 1;
    }
  }

  return entries;
}

function hasJobTimeoutSetting(lines: string[], rootIndent: number): boolean {
  const timeout = (field: string) => {
    const setting = field.trim().match(/^(["']?)timeout-minutes\1\s*:\s*(.+)$/);
    return !!setting && !/^(["']?)0\1$/.test(setting[2].trim());
  };
  const inlineJob = (entry: string) => {
    const job = entry.trim().match(/^(["']?)[\w-]+\1\s*:\s*(\{.*\})$/);
    return !!job && flowEntries(job[2]).some(timeout);
  };

  let inJobs = false;
  let jobIndent: number | undefined;
  let fieldIndent: number | undefined;
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === rootIndent) {
      const jobs = text.match(/^(["']?)jobs\1\s*:\s*(.*)$/);
      inJobs = !!jobs;
      if (jobs && flowEntries(jobs[2]).some(inlineJob)) return true;
      continue;
    }
    if (!inJobs || indent < rootIndent) continue;
    jobIndent ??= indent;
    if (indent === jobIndent) {
      fieldIndent = undefined;
      if (inlineJob(text)) return true;
    } else if (indent > jobIndent) {
      fieldIndent ??= indent;
      if (indent === fieldIndent && timeout(text)) return true;
    }
  }
  return false;
}

function shellCommands(script: string): string[][] {
  // Inspect literal command words only. Never expand or execute workflow text.
  const commands: string[][] = [];
  let words: string[] = [];
  let quote = '';
  let word = '';
  let started = false;
  const finishWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (ch === '\\' && quote !== "'" && i + 1 < script.length) {
      const next = script[++i];
      if (next !== '\n') {
        word += next;
        started = true;
      }
    } else if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (ch === '#' && !started) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
    } else if (/[;&|\n]/.test(ch)) {
      finishWord();
      if (words.length) commands.push(words);
      words = [];
    } else if (/\s/.test(ch)) {
      finishWord();
    } else {
      word += ch;
      started = true;
    }
  }
  finishWord();
  if (words.length) commands.push(words);
  return commands;
}

function dockerBuildFlags(words: string[]): string[] | null {
  let i = 0;
  while (i < words.length && (/^[\w_]+=/.test(words[i]) ||
      ['env', 'sudo', 'exec', 'command', 'time', 'then', 'if', 'do'].includes(words[i]))) i++;
  if (!/(?:^|\/)docker$/.test(words[i] ?? '')) return null;
  i++;
  if (words[i] === 'buildx' || words[i] === 'image') i++;
  return words[i] === 'build' ? words.slice(i + 1) : null;
}

function dockerBuildUsage(lines: string[]): { build: boolean; cache: boolean } {
  const visible = stripYamlBlockScalarContent(lines);
  let build = false;
  let cache = false;
  let dockerStep: number | undefined;

  for (let i = 0; i < visible.length; i++) {
    const line = visible[i];
    const text = line.trim();
    if (!text) continue;
    const indent = line.length - line.trimStart().length;
    if (dockerStep !== undefined && indent <= dockerStep) dockerStep = undefined;
    if (/^(?:-\s+)?["']?uses["']?\s*:\s*["']?docker\/build-push-action(?:@|\/)/.test(text)) {
      build = true;
      dockerStep = text.startsWith('-') ? indent : indent - 1;
      continue;
    }
    if (dockerStep !== undefined && /(?:^|[,{])\s*["']?cache-(?:from|to)["']?\s*:/.test(text)) {
      cache = true;
    }

    const run = text.match(/^(?:-\s+)?["']?run["']?\s*:\s*(.*)$/);
    if (!run) continue;
    let shell = run[1];
    const fieldIndent = indent + (text.match(/^-\s+/)?.[0].length ?? 0);
    const block = /^[|>]/.test(shell);
    const folded = !block || shell.startsWith('>');
    const body = block ? [] : [shell.replace(/^(["'])(.*)\1$/, '$2')];
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (next.trim() && next.length - next.trimStart().length <= fieldIndent) break;
      i++;
      body.push(next.trim());
    }
    shell = body.join(folded ? ' ' : '\n');
    for (const command of shellCommands(shell)) {
      const flags = dockerBuildFlags(command);
      if (!flags) continue;
      build = true;
      if (flags.some((arg, index) =>
        /^--cache-(?:from|to)=.+/.test(arg) ||
        (/^--cache-(?:from|to)$/.test(arg) && /^[^-]/.test(flags[index + 1] ?? ''))
      )) cache = true;
    }
  }
  return { build, cache };
}

function getInlineFlowTriggerValue(line: string, trigger: 'push' | 'pull_request'): string | null {
  const uncommented = stripYamlComment(line).trim();
  const onMapping = uncommented.match(/^['"]?on['"]?\s*:\s*\{/);
  if (!onMapping) return null;

  const entries = flowEntries(uncommented.slice(onMapping[0].length - 1));
  for (const entry of entries) {
    const match = entry.trim().match(/^(["']?)([\w-]+)\1\s*:\s*(.*)$/);
    if (match?.[2] === trigger) return match[3].trim();
  }
  return null;
}

function hasWorkflowTrigger(lines: string[], trigger: 'push' | 'pull_request', rootIndent: number): boolean {
  const namesTrigger = (name: string) => name.trim().replace(/^(["'])(.*)\1$/, '$2') === trigger;
  let readingEvents = false;
  let eventIndent: number | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    if (!readingEvents) {
      if (indent !== rootIndent) continue;
      const on = trimmed.match(/^(["']?)on\1\s*:\s*(.*)$/);
      if (!on) continue;
      const value = on[2].trim();
      if (value.startsWith('{')) return getInlineFlowTriggerValue(trimmed, trigger) !== null;
      if (value.startsWith('[') && value.endsWith(']')) {
        return value.slice(1, -1).split(',').some(namesTrigger);
      }
      if (value) return namesTrigger(value);
      readingEvents = true;
      continue;
    }
    if (indent <= rootIndent && !trimmed.startsWith('- ')) break;
    eventIndent ??= indent;
    if (indent !== eventIndent) continue;
    if (trimmed.startsWith('- ')) {
      if (namesTrigger(trimmed.slice(2))) return true;
    } else {
      const key = trimmed.match(/^(["']?)([\w-]+)\1\s*:/);
      if (key?.[2] === trigger) return true;
    }
  }
  return false;
}

function hasNestedTriggerFilter(
  lines: string[],
  trigger: 'push' | 'pull_request',
  rootIndent = 0,
): boolean {
  const inlineTrigger = lines.find((line) => {
    const uncommented = stripYamlComment(line);
    const indent = uncommented.length - uncommented.trimStart().length;
    return indent === rootIndent && getInlineFlowTriggerValue(line, trigger) !== null;
  });
  if (inlineTrigger) {
    const value = getInlineFlowTriggerValue(inlineTrigger, trigger) ?? '';
    return /^\{/.test(value) && /(?:^|[,\{])\s*["']?(?:paths|paths-ignore)["']?\s*:/.test(value);
  }

  let onIndent: number | null = null;
  let triggerIndent: number | null = null;

  for (const line of lines) {
    const uncommented = stripYamlComment(line);
    if (uncommented.trim() === '') continue;

    const indent = uncommented.length - uncommented.trimStart().length;
    const trimmed = uncommented.trim();

    if (onIndent === null) {
      if (indent === rootIndent && /^["']?on["']?\s*:/.test(trimmed)) onIndent = indent;
      continue;
    }

    if (indent <= onIndent) break;

    if (triggerIndent === null) {
      const triggerMatch = trimmed.match(new RegExp(`^["']?${trigger}["']?\\s*:(.*)$`));
      if (!triggerMatch) continue;
      triggerIndent = indent;
      if (/(?:^|[,{])\s*["']?(?:paths|paths-ignore)["']?\s*:/.test(triggerMatch[1])) {
        return true;
      }
      continue;
    }

    if (indent <= triggerIndent) break;
    if (/^["']?(?:paths|paths-ignore)["']?\s*:/.test(trimmed)) return true;
  }

  return false;
}

server.registerTool(
  'analyze_workflow_config',
  {
    title: 'Analyze Workflow Config',
    description:
      'Parse a GitHub Actions workflow YAML (provided as a string) and identify ' +
      'optimization opportunities: missing caches, matrix strategy, concurrency controls, ' +
      'slow dependency installs, artifact handling, and more.',
    inputSchema: z.object({
      workflow_content: z
        .string()
        .describe('Full YAML content of the GitHub Actions workflow file'),
    }),
  },
  async ({ workflow_content }) => {
    try {
      const content = workflow_content.replace(/^\uFEFF/, '');

      // Validate that the input looks like a GHA workflow
      const contentLines = content.split('\n').map(stripYamlComment);
      const firstContentLine = contentLines.find((line) => line.trim() !== '');
      const rootIndent = firstContentLine
        ? firstContentLine.length - firstContentLine.trimStart().length
        : 0;
      const hasWorkflowKey = (key: string) =>
        contentLines.some((line) => {
          if (line.length - line.trimStart().length !== rootIndent) return false;
          return new RegExp(`^["']?${key}["']?\\s*:`).test(line.trim());
        });
      if (!hasWorkflowKey('on') && !hasWorkflowKey('jobs')) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Error: the provided content does not appear to be a GitHub Actions workflow. Expected "on:" or "jobs:" keys.',
            },
          ],
          isError: true,
        };
      }

      const findings: Finding[] = [];
      const lines = content.split('\n');
      const analysisContent = stripYamlBlockScalarContent(lines).join('\n');

      // Helper: count occurrences
      const occurrences = (pattern: RegExp) => (analysisContent.match(pattern) ?? []).length;
      const hasPattern = (pattern: RegExp) => pattern.test(analysisContent);
      const dependencyAnalysisContent = analysisContent
        .split('\n')
        .filter((line) => !/^\s*(?:-\s*)?["']?(?:name|description)["']?\s*:/.test(line))
        .join('\n');
      const hasDependencyPattern = (pattern: RegExp) => pattern.test(dependencyAnalysisContent);

      // --- Caching ---
      const hasActionsCache = hasPattern(/(?:^|[\s"'])actions\/cache(?:@|\/)/);
      const hasSetupNodeCache = hasPattern(/(?<![\w-])cache:\s*['"]?(?:npm|yarn|pnpm)(?=['"]?(?:\s|$|[,}\]]))/);
      const hasSetupPythonCache = hasPattern(/(?<![\w-])cache:\s*['"]?pip(?=['"]?(?:\s|$|[,}\]]))/);
      const hasSetupJavaCache = hasPattern(/(?<![\w-])cache:\s*['"]?(?:maven|gradle|sbt)(?=['"]?(?:\s|$|[,}\]]))/);
      const hasRustCache = hasPattern(/(?:^|[\s"'=])Swatinem\/rust-cache(?=@|\s|$)/i);
      const hasSetupGo = hasPattern(/(?:^|[\s"'[\],])actions\/setup-go(?:@|\/)/i);

      const hasNpmInstall = hasDependencyPattern(/(?<![\w-])npm\s+(?:ci|install)(?=$|[\s;&|])/);
      const hasPnpmInstall = hasDependencyPattern(/(?<![\w-])pnpm\s+install(?=$|[\s;&|])/);
      const hasYarnInstall =
        hasDependencyPattern(/(?<![\w-])yarn\s+install(?=$|[\s;&|])/) ||
        hasDependencyPattern(/(?<![\w-])yarn\b(?!\s+(?:-v|--version|version|--help|help|install(?=$|[\s;&|_-])))(?=\s|$|[;&|])/);
      const hasPipInstall = hasDependencyPattern(/(?<![\w-])pip(?:3(?:\.\d+)?)?\s+install(?=$|[\s;&|])/);
      const hasCargoFetch = hasDependencyPattern(/(?<![\w-])cargo\s+(?:build|test|fetch)(?=$|[\s;&|])/);
      const hasMavenInstall = hasDependencyPattern(/(?<![\w-])mvn\s+(?:install|package|test)(?=$|[\s;&|])/);
      const hasDependencyInstall =
        hasNpmInstall || hasPnpmInstall || hasYarnInstall || hasPipInstall || hasCargoFetch || hasMavenInstall;
      const hasCaching =
        hasActionsCache ||
        hasSetupNodeCache ||
        hasSetupPythonCache ||
        hasSetupJavaCache ||
        hasRustCache ||
        (hasSetupGo && !hasDependencyInstall);

      if (hasDependencyInstall && !hasCaching) {
        findings.push({
          severity: 'warning',
          category: 'caching',
          message: 'Dependency installation detected but no caching is configured.',
          recommendation:
            'Add actions/cache or use the built-in cache option on setup-node/setup-python/setup-java to avoid re-downloading dependencies on every run. This is typically the single largest time saving.',
        });
      } else if (hasCaching) {
        findings.push({
          severity: 'good',
          category: 'caching',
          message: 'Dependency caching is configured.',
        });
      }

      // --- Matrix strategy ---
      const hasMatrix = hasPattern(
        /(?:^|[\r\n][ \t]*|[,{][ \t]*)["']?matrix["']?\s*:/m
      );
      if (hasMatrix) {
        findings.push({
          severity: 'good',
          category: 'parallelism',
          message: 'Matrix strategy is in use (builds run in parallel across matrix dimensions).',
        });

        const hasFailFast = hasPattern(/(?<![\w-])fail-fast:\s*false(?=\s|$|[,}])/);
        if (!hasFailFast) {
          findings.push({
            severity: 'info',
            category: 'parallelism',
            message: 'Matrix fail-fast is not set to false.',
            recommendation:
              'Consider setting "fail-fast: false" under strategy if you want all matrix jobs to complete even when one fails, which gives full test coverage across all dimensions.',
          });
        }

        const hasMaxParallel = hasPattern(
          /(?:^|[\r\n][ \t]*(?:\?[ \t]*)?|[,{][ \t]*)["']?max-parallel["']?\s*:/m
        );
        if (!hasMaxParallel) {
          findings.push({
            severity: 'info',
            category: 'parallelism',
            message: 'No max-parallel limit is set on the matrix.',
            recommendation:
              'If your matrix is large, consider setting max-parallel to avoid saturating GitHub-hosted runners and incurring queue wait time.',
          });
        }
      } else if (!hasMatrix && (hasNpmInstall || hasPipInstall)) {
        findings.push({
          severity: 'info',
          category: 'parallelism',
          message: 'No matrix strategy detected.',
          recommendation:
            'If you test against multiple Node/Python/OS versions, a matrix strategy enables parallel execution rather than sequential runs.',
        });
      }

      // --- Concurrency ---
      const hasConcurrency = hasPattern(/^\s*["']?concurrency["']?\s*:/m);
      if (!hasConcurrency) {
        findings.push({
          severity: 'warning',
          category: 'concurrency',
          message: 'No concurrency group is configured.',
          recommendation:
            'Add a concurrency block to cancel in-progress runs on the same branch/PR when a new commit is pushed. This prevents wasting runner minutes on stale builds:\n\nconcurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true',
        });
      } else {
        const hasCancelInProgress = hasPattern(
          /(?:^|[\r\n][ \t]*|[,{][ \t]*)["']?cancel-in-progress["']?\s*:\s*true(?=\s|$|[,}])/m
        );
        if (!hasCancelInProgress) {
          findings.push({
            severity: 'info',
            category: 'concurrency',
            message: 'Concurrency group configured but cancel-in-progress is not true.',
            recommendation:
              'Set cancel-in-progress: true to abort superseded runs and free up runner capacity immediately.',
          });
        } else {
          findings.push({
            severity: 'good',
            category: 'concurrency',
            message: 'Concurrency with cancel-in-progress: true is configured.',
          });
        }
      }

      // --- Artifact uploads ---
      const artifactUploadCount = occurrences(/(?:^|[\s"'=])actions\/upload-artifact(?:@|\/)/g);
      const artifactDownloadCount = occurrences(/(?:^|[\s"'=])actions\/download-artifact(?:@|\/)/g);
      if (artifactUploadCount > 3) {
        findings.push({
          severity: 'info',
          category: 'artifacts',
          message: `${artifactUploadCount} artifact upload steps detected.`,
          recommendation:
            'Uploading many artifacts adds time and storage cost. Consider combining outputs into a single archive, or skip uploading on non-default-branch runs.',
        });
      } else if (artifactUploadCount > 0) {
        findings.push({
          severity: 'good',
          category: 'artifacts',
          message: `${artifactUploadCount} artifact upload(s) and ${artifactDownloadCount} download(s) found (artifacts are being used to pass data between jobs).`,
        });
      }

      // --- Checkout depth ---
      const hasCheckout = hasPattern(/(?:^|[\s"'])actions\/checkout(?:@|\/)/);
      const hasShallowClone = hasPattern(/(?<![\w.-])fetch-depth:\s*['"]?0*[1-9]\d*['"]?(?=\s|$|[,}])/);
      const hasFullClone = hasPattern(/(?<![\w.-])fetch-depth:\s*['"]?0+['"]?(?=\s|$|[,}])/);
      if (hasCheckout && hasFullClone) {
        findings.push({
          severity: 'info',
          category: 'checkout',
          message: 'Full git history is being fetched (fetch-depth: 0).',
          recommendation:
            'Full history is expensive on large repos. Only use it when git history is needed (e.g. semantic-release, conventional commits). Default (fetch-depth: 1) is faster.',
        });
      } else if (hasCheckout && !hasShallowClone) {
        findings.push({
          severity: 'good',
          category: 'checkout',
          message: 'Shallow clone (default fetch-depth: 1) is used, minimising checkout time.',
        });
      } else if (hasCheckout) {
        findings.push({
          severity: 'good',
          category: 'checkout',
          message: `Explicit fetch-depth is set, controlling clone depth.`,
        });
      }

      // --- Timeout ---
      const hasJobTimeout = hasJobTimeoutSetting(analysisContent.split('\n'), rootIndent);
      if (!hasJobTimeout) {
        findings.push({
          severity: 'warning',
          category: 'reliability',
          message: 'No timeout-minutes is set on any job.',
          recommendation:
            'Without a timeout, a hanging job consumes runner minutes until the 6-hour GitHub limit. Set timeout-minutes on jobs to fail fast and free resources:\n\ntimeout-minutes: 15',
        });
      } else {
        findings.push({
          severity: 'good',
          category: 'reliability',
          message: 'timeout-minutes is configured on at least one job.',
        });
      }

      // --- Runner type ---
      const ubuntuRunnerLabels = [...analysisContent.matchAll(/runs-on:\s*['"]?(ubuntu-(?:latest|2\d(?:\.\d+)?))(?![A-Za-z0-9_.-])['"]?/g)].map(
        (match) => match[1],
      );
      const hasUbuntuLatest =
        ubuntuRunnerLabels.includes('ubuntu-latest') ||
        hasPattern(
          /runs-on:\s*\n(?:[ \t]+-\s*[^\n]*\n)*[ \t]+-\s*["']?ubuntu-latest["']?(?=\s*$)/m
        );
      if (hasUbuntuLatest) {
        findings.push({
          severity: 'info',
          category: 'runner',
          message: 'Using ubuntu-latest which is a floating label.',
          recommendation:
            'Pin to a specific runner version (e.g. ubuntu-24.04) for reproducible builds. ubuntu-latest can change without notice, potentially breaking your workflow.',
        });
      }

      // --- Self-hosted runners ---
      const hasSelfHosted =
        hasPattern(/runs-on:[^\n]*(?<![\w-])self-hosted(?![\w-])/) ||
        hasPattern(/runs-on:\s*\n(?:[ \t]+-\s*[^\n]*(?:\n|$))*[ \t]+-\s*["']?self-hosted["']?(?:\s*(?:#.*)?$)/m) ||
        hasPattern(/runs-on:\s*\[[^\]]*(?<![\w-])self-hosted(?![\w-])[^\]]*\]/);
      if (hasSelfHosted) {
        findings.push({
          severity: 'info',
          category: 'runner',
          message: 'Self-hosted runners are in use.',
          recommendation:
            'Ensure self-hosted runners have adequate caching in place (e.g. local Docker layer cache, pre-warmed dependency directories) to maximise the speed advantage over GitHub-hosted runners.',
        });
      }

      // --- Workflow triggers ---
      const triggerLines = analysisContent.split('\n');
      const hasPushTrigger = hasWorkflowTrigger(triggerLines, 'push', rootIndent);
      const hasPullRequestTrigger = hasWorkflowTrigger(triggerLines, 'pull_request', rootIndent);
      const hasPushPathFilter = hasNestedTriggerFilter(lines, 'push', rootIndent);

      if (hasPushTrigger && !hasPushPathFilter) {
        findings.push({
          severity: 'info',
          category: 'triggers',
          message: 'Push trigger has no paths filter.',
          recommendation:
            'Adding a paths filter (e.g. paths: ["src/**", "package.json"]) prevents the workflow from running on documentation-only or unrelated changes, saving runner minutes.',
        });
      }

      if (hasPushTrigger && hasPullRequestTrigger) {
        findings.push({
          severity: 'info',
          category: 'triggers',
          message: 'Workflow triggers on both push and pull_request events.',
          recommendation:
            'This can cause duplicate runs on PRs. Consider triggering only on pull_request for feature branches and push for main/release branches, or use branch filters to separate concerns.',
        });
      }

      // --- Environment variable repetition ---
      const envLineCount = stripYamlBlockScalarContent(lines).filter((line) =>
        /^\s*["']?env["']?\s*:/.test(line)
      ).length;
      if (envLineCount > 3) {
        findings.push({
          severity: 'info',
          category: 'maintainability',
          message: `${envLineCount} separate "env:" blocks detected.`,
          recommendation:
            'Consider consolidating repeated environment variables into a single top-level "env:" block or using workflow-level env to reduce duplication.',
        });
      }

      // --- Docker layer caching ---
      const { build: hasDockerBuild, cache: hasDockerCache } = dockerBuildUsage(lines);
      if (hasDockerBuild && !hasDockerCache) {
        findings.push({
          severity: 'warning',
          category: 'docker',
          message: 'Docker build detected but no layer caching is configured.',
          recommendation:
            'Use GitHub Actions cache for Docker layers:\n\n- name: Set up Docker Buildx\n  uses: docker/setup-buildx-action@v3\n\n- name: Build\n  uses: docker/build-push-action@v5\n  with:\n    cache-from: type=gha\n    cache-to: type=gha,mode=max',
        });
      } else if (hasDockerBuild && hasDockerCache) {
        findings.push({
          severity: 'good',
          category: 'docker',
          message: 'Docker layer caching is configured.',
        });
      }

      // --- Summary ---
      const bySeverity = {
        good: findings.filter((f) => f.severity === 'good').length,
        info: findings.filter((f) => f.severity === 'info').length,
        warning: findings.filter((f) => f.severity === 'warning').length,
        critical: findings.filter((f) => f.severity === 'critical').length,
      };

      const lines_out: string[] = [
        'Workflow Configuration Analysis',
        `Findings: ${bySeverity.good} good  |  ${bySeverity.info} info  |  ${bySeverity.warning} warnings  |  ${bySeverity.critical} critical`,
        '',
      ];

      for (const severity of ['critical', 'warning', 'info', 'good'] as const) {
        const group = findings.filter((f) => f.severity === severity);
        if (group.length === 0) continue;
        const icon =
          severity === 'good'
            ? '[OK]'
            : severity === 'info'
              ? '[INFO]'
              : severity === 'warning'
                ? '[WARN]'
                : '[CRIT]';
        for (const f of group) {
          lines_out.push(`${icon} [${f.category}] ${f.message}`);
          if (f.recommendation) {
            for (const rline of f.recommendation.split('\n')) {
              lines_out.push(`     ${rline}`);
            }
            lines_out.push('');
          }
        }
      }

      return {
        content: [{ type: 'text' as const, text: lines_out.join('\n') }],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 3: get_billing_usage
// ---------------------------------------------------------------------------

server.registerTool(
  'get_billing_usage',
  {
    title: 'Get Billing Usage',
    description:
      'Retrieve GitHub Actions billing and cache usage statistics for an owner ' +
      '(user or org), optionally scoped to a specific repository.',
    inputSchema: billingUsageInputSchema,
  },
  async ({ owner, repo }) => {
    try {
      interface BillingResponse {
        total_minutes_used: number;
        total_paid_minutes_used: number;
        included_minutes: number;
        minutes_used_breakdown: {
          UBUNTU?: number;
          MACOS?: number;
          WINDOWS?: number;
          ubuntu_4_core?: number;
          ubuntu_8_core?: number;
          ubuntu_16_core?: number;
          ubuntu_32_core?: number;
          ubuntu_64_core?: number;
          macos_12_core?: number;
          windows_8_core?: number;
          windows_16_core?: number;
          windows_32_core?: number;
        };
      }

      // Per-runner-type cost multipliers (GitHub pricing as of 2024)
      const costMultipliers: Record<string, number> = {
        UBUNTU: 0.008,
        MACOS: 0.08,
        WINDOWS: 0.016,
        ubuntu_4_core: 0.016,
        ubuntu_8_core: 0.032,
        ubuntu_16_core: 0.064,
        ubuntu_32_core: 0.128,
        ubuntu_64_core: 0.256,
        macos_12_core: 0.12,
        windows_8_core: 0.032,
        windows_16_core: 0.064,
        windows_32_core: 0.128,
      };

      const resultSections: string[] = [];
      const structuredResult: Record<string, unknown> = { owner };

      // --- Billing (org or user) ---
      let billing: BillingResponse | null = null;
      try {
        // Try org billing first, then user billing
        try {
          billing = await githubFetch<BillingResponse>(`/orgs/${owner}/settings/billing/actions`);
        } catch {
          billing = await githubFetch<BillingResponse>(`/users/${owner}/settings/billing/actions`);
        }
      } catch (err) {
        resultSections.push(
          `Billing API: Not accessible (requires admin scope). Error: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (billing) {
        const breakdown = billing.minutes_used_breakdown ?? {};
        let estimatedCost = 0;
        const breakdownLines: string[] = [];

        for (const [type, minutes] of Object.entries(breakdown)) {
          if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) continue;
          const rate = costMultipliers[type] ?? 0.008;
          const cost = minutes * rate;
          estimatedCost += cost;
          breakdownLines.push(
            `  ${type.padEnd(20)} ${String(minutes).padStart(8)} min   $${cost.toFixed(2)}`
          );
        }

        const nonNegativeFinite = (value: number | undefined): number =>
          typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
        const includedMins = nonNegativeFinite(billing.included_minutes);
        const usedMins = nonNegativeFinite(billing.total_minutes_used);
        const paidMins = nonNegativeFinite(billing.total_paid_minutes_used);
        const percentUsed =
          includedMins > 0 ? ((usedMins / includedMins) * 100).toFixed(1) : 'N/A';

        resultSections.push(
          'Actions Billing',
          `  Total minutes used:    ${usedMins} min`,
          `  Included minutes:      ${includedMins} min`,
          `  Paid minutes:          ${paidMins} min`,
          `  Plan utilisation:      ${percentUsed}%`,
          `  Estimated cost:        $${estimatedCost.toFixed(2)}`,
          '',
          'Breakdown by runner type:',
          ...breakdownLines
        );

        structuredResult['billing'] = {
          total_minutes_used: usedMins,
          included_minutes: includedMins,
          total_paid_minutes_used: paidMins,
          plan_utilisation_percent: percentUsed,
          estimated_cost_usd: parseFloat(estimatedCost.toFixed(2)),
          breakdown,
        };
      }

      // --- Cache usage (repo-scoped if repo provided) ---
      if (repo) {
        try {
          const cache = await githubFetch<CacheUsageResponse>(
            `/repos/${owner}/${repo}/actions/cache/usage`
          );

          const cacheSizeBytes =
            typeof cache.active_caches_size_in_bytes === 'number' &&
            Number.isFinite(cache.active_caches_size_in_bytes)
              ? Math.max(0, cache.active_caches_size_in_bytes)
              : 0;
          const activeCachesCount =
            typeof cache.active_caches_count === 'number' && Number.isFinite(cache.active_caches_count)
              ? Math.max(0, Math.trunc(cache.active_caches_count))
              : 0;
          const sizeGB = (cacheSizeBytes / 1_073_741_824).toFixed(3);
          const sizeMB = (cacheSizeBytes / 1_048_576).toFixed(1);

          resultSections.push(
            '',
            `Cache Usage: ${owner}/${repo}`,
            `  Active caches:         ${activeCachesCount}`,
            `  Total cache size:      ${sizeMB} MB (${sizeGB} GB)`,
            `  GitHub cache limit:    10 GB per repo`
          );

          const cacheUsedPct = (
            (cacheSizeBytes / (10 * 1_073_741_824)) *
            100
          ).toFixed(1);
          resultSections.push(`  Cache utilisation:     ${cacheUsedPct}%`);

          if (cacheSizeBytes > 8 * 1_073_741_824) {
            resultSections.push(
              '',
              'WARNING: Cache is above 80% of the 10 GB limit. Old caches will be evicted soon.',
              '  Consider scoping cache keys more precisely or reducing artifact sizes.'
            );
          }

          structuredResult['cache_usage'] = {
            repository: `${owner}/${repo}`,
            active_caches_count: activeCachesCount,
            active_caches_size_bytes: cacheSizeBytes,
            active_caches_size_mb: parseFloat(sizeMB),
            cache_utilisation_percent: parseFloat(cacheUsedPct),
          };
        } catch (err) {
          resultSections.push(
            '',
            `Cache usage for ${owner}/${repo}: Not accessible. Error: ${err instanceof Error ? err.message : String(err)}`
          );
        }

        // --- Recent run cost estimate for this repo ---
        // Use job-level timestamps to compute accurate wall-clock and billable seconds.
        try {
          const runsData = await githubFetch<WorkflowRunsResponse>(
            `/repos/${owner}/${repo}/actions/runs?per_page=100&status=completed`
          );

          const recentRuns = runsData.workflow_runs.slice(0, 100);

          const jobsPerRun = await parallelMap(recentRuns, (run) =>
            fetchRunJobs(owner, repo, run.id)
          );

          let totalWallClockSeconds = 0;
          let totalBillableSeconds = 0;
          for (const jobs of jobsPerRun) {
            const { wall_clock_seconds, billable_seconds } = computeRunTiming(jobs);
            totalWallClockSeconds += wall_clock_seconds;
            totalBillableSeconds += billable_seconds;
          }

          const wallClockMinutes = totalWallClockSeconds / 60;
          const billableMinutes = totalBillableSeconds / 60;
          const estimatedUbuntuCost = billableMinutes * 0.008;

          resultSections.push(
            '',
            `Recent Run Timing: ${owner}/${repo} (last ${recentRuns.length} completed runs)`,
            `  Total wall-clock time:    ${fmtSeconds(totalWallClockSeconds)} (${wallClockMinutes.toFixed(1)} min)`,
            `  Total billable time:      ${fmtSeconds(totalBillableSeconds)} (${billableMinutes.toFixed(1)} min)`,
            `  Estimated cost (Ubuntu):  $${estimatedUbuntuCost.toFixed(2)}`,
            '',
            'Note: wall-clock is parallel-aware; billable is the sum of all individual job durations.'
          );

          structuredResult['recent_runs_estimate'] = {
            runs_counted: recentRuns.length,
            total_wall_clock_seconds: parseFloat(totalWallClockSeconds.toFixed(1)),
            total_billable_seconds: parseFloat(totalBillableSeconds.toFixed(1)),
            total_wall_clock_minutes: parseFloat(wallClockMinutes.toFixed(1)),
            total_billable_minutes: parseFloat(billableMinutes.toFixed(1)),
            estimated_cost_ubuntu_usd: parseFloat(estimatedUbuntuCost.toFixed(2)),
          };
        } catch {
          // Non-fatal: skip run timing if inaccessible
        }
      } else {
        resultSections.push(
          '',
          'Tip: Provide the "repo" parameter to also see per-repository cache usage and run timing estimates.'
        );
      }

      return {
        content: [{ type: 'text' as const, text: resultSections.join('\n') }],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }
);
}

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: 'gha-intel-mcp', version: VERSION });
  registerTools(server);
  return server;
}

export function createHttpApp(): express.Express {
  const app = express();
  app.use(express.json());

  app.post('/mcp', async (req, res) => {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', server: 'gha-intel-mcp', version: VERSION });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

async function main() {
  const useHttp = process.argv.includes('--http') || (process.env.TRANSPORT ?? '').toLowerCase() === 'http';

  if (useHttp) {
    const app = createHttpApp();
    const port = parseInt(process.env.PORT || '3000', 10);
    app.listen(port, () => {
      process.stderr.write(`gha-intel-mcp v${VERSION} listening on http://0.0.0.0:${port}/mcp\n`);
    });
  } else {
    const server = createMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    process.stderr.write(`gha-intel-mcp v${VERSION} running on stdio\n`);
  }
}

const isDirectExecution = () => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isDirectExecution()) {
  main().catch((err) => {
    process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
