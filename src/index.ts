#!/usr/bin/env node
/**
 * NicheIQs MCP Server
 *
 * Exposes two tools to Claude and any MCP-compatible agent:
 *   - analyze_niche       → submit + poll until done, return full report
 *   - get_trending_niches → top queried niches with scores
 *
 * Config (env vars):
 *   NICHE_ENGINE_API_KEY   your API key from nicheiqs.com (default: free-demo)
 *   NICHE_ENGINE_BASE_URL  override base URL (default: https://nicheiqs.com)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

const BASE_URL = (process.env.NICHE_ENGINE_BASE_URL ?? "https://nicheiqs.com").replace(/\/$/, "");
const API_KEY  = process.env.NICHE_ENGINE_API_KEY ?? "free-demo";
const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS  = 120_000;

// ── Tool definitions ──────────────────────────────────────────────────────────

const TOOLS: Tool[] = [
  {
    name: "analyze_niche",
    description:
      "Score a market niche for winnability (0–100). Returns a full research report " +
      "covering Reddit pain signals, Google Trends momentum, competition level, " +
      "ideal customer profile, monetization suggestions, and an AI-synthesized verdict. " +
      "Use this before recommending any market or product idea.",
    inputSchema: {
      type: "object",
      properties: {
        niche: {
          type: "string",
          description:
            'The market niche to analyze. Be specific — e.g. "AI invoice software for freelancers" ' +
            'not "AI software". 3–300 characters.',
          minLength: 3,
          maxLength: 300,
        },
      },
      required: ["niche"],
    },
  },
  {
    name: "get_trending_niches",
    description:
      "Get the top trending market niches on NicheIQs — most-queried by the community with their " +
      "winnability scores and verdicts. Useful for discovery and seeding research pipelines.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

// ── HTTP helpers ──────────────────────────────────────────────────────────────

async function apiPost(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": API_KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`NicheIQs API error ${res.status}: ${text}`);
  }
  return res.json();
}

async function apiGet(path: string): Promise<unknown> {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { "X-API-Key": API_KEY },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(`NicheIQs API error ${res.status}: ${text}`);
  }
  return res.json();
}

// ── Tool implementations ──────────────────────────────────────────────────────

async function analyzeNiche(niche: string): Promise<string> {
  // 1. Submit
  const submitted = (await apiPost("/analyze", { niche })) as { job_id: string };
  const jobId = submitted.job_id;

  // 2. Poll
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const result = (await apiGet(`/results/${jobId}`)) as {
      status: string;
      report?: Record<string, unknown>;
    };

    if (result.status === "success" && result.report) {
      return formatReport(niche, result.report);
    }
    if (result.status === "failure") {
      const err = (result.report as { error?: string })?.error ?? "Unknown error";
      return `Analysis failed for "${niche}": ${err}`;
    }
  }
  return `Analysis timed out after ${POLL_TIMEOUT_MS / 1000}s for "${niche}". Try again.`;
}

async function getTrendingNiches(): Promise<string> {
  const data = (await apiGet("/trending")) as { niches: Array<Record<string, unknown>> };
  const niches = data.niches ?? [];
  if (niches.length === 0) return "No trending niches yet — be the first to analyze one!";

  const icon: Record<string, string> = { strong: "✅", promising: "🟡", weak: "🔴" };
  const lines = ["# Trending Niches on NicheIQs\n"];
  niches.forEach((n, i) => {
    const verdict = String(n.verdict ?? "");
    lines.push(
      `${i + 1}. **${n.niche}** — ${n.score}/100 ${icon[verdict] ?? "⚪"} | ${n.query_count} searches`
    );
  });
  return lines.join("\n");
}

function formatReport(niche: string, report: Record<string, unknown>): string {
  const score   = report.score as number;
  const verdict = String(report.verdict ?? "unknown");
  const summary = String(report.summary ?? "");
  const icon    = ({ strong: "✅", promising: "🟡", weak: "🔴" } as Record<string, string>)[verdict] ?? "⚪";

  const lines: string[] = [
    `# Niche Analysis: ${niche}`,
    `## Score: ${score}/100 ${icon} ${verdict.toUpperCase()}`,
    `\n${summary}\n`,
  ];

  const demand = report.demand as Record<string, unknown> | undefined;
  if (demand) {
    lines.push("## Demand Signals");
    lines.push(`- Pain posts: ${demand.pain_post_count}`);
    lines.push(`- Communities: ${(demand.key_subreddits as string[])?.join(", ")}`);
    lines.push(`- Trend: ${demand.trend_direction} (${demand.trend_score}/100)`);
  }

  const comp = report.competition as Record<string, unknown> | undefined;
  if (comp) {
    lines.push("\n## Competition");
    lines.push(`- Level: ${comp.level}`);
    const inc = comp.incumbents as string[] | undefined;
    if (inc?.length) lines.push(`- Known players: ${inc.join(", ")}`);
  }

  const opp = report.opportunity as Record<string, unknown> | undefined;
  if (opp) {
    lines.push("\n## Opportunity");
    if (opp.icp)             lines.push(`- Target: ${opp.icp}`);
    if (opp.monetization)    lines.push(`- Monetization: ${opp.monetization}`);
    if (opp.entry_strategy)  lines.push(`- Entry: ${opp.entry_strategy}`);
  }

  const bd = report.breakdown as Record<string, unknown> | undefined;
  if (bd) {
    lines.push("\n## Score Breakdown");
    lines.push(`- Pain: ${bd.pain_score}/100  Demand: ${bd.demand_score}/100  Competition: ${bd.competition_score}/100  Monetization: ${bd.monetization_score}/100`);
  }

  return lines.join("\n");
}

// ── Server setup ──────────────────────────────────────────────────────────────

const server = new Server(
  { name: "nicheiqs", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    if (name === "analyze_niche") {
      const niche = String((args as { niche: string }).niche ?? "").trim();
      if (!niche) throw new Error("niche argument is required.");
      const text = await analyzeNiche(niche);
      return { content: [{ type: "text", text }] };
    }

    if (name === "get_trending_niches") {
      const text = await getTrendingNiches();
      return { content: [{ type: "text", text }] };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${(err as Error).message}` }],
      isError: true,
    };
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
