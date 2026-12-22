import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Repository / app root (works both for src/ via tsx and dist/ after tsc). */
export const ROOT_DIR = path.resolve(__dirname, '..');

/** Minimal .env loader (no dependency): fills process.env without overriding existing values. */
function loadDotEnv(): void {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv();

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export type AgentMode = 'auto' | 'llm' | 'deterministic';
export type LlmProviderKind = 'custom' | 'gemini' | 'groq' | 'openrouter' | 'openai';

export interface LlmConfig {
  provider: LlmProviderKind;
  baseURL: string;
  apiKey: string;
  model: string;
  reasoningEffort?: string;
  /** USD per 1M input tokens (for eval cost reporting). */
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

/** Published list prices (USD per 1M tokens). Override with LLM_INPUT_USD_PER_MTOK / LLM_OUTPUT_USD_PER_MTOK. */
const PRICE_TABLE: Record<string, [number, number]> = {
  'gemini-2.0-flash': [0.1, 0.4],
  'gemini-2.0-flash-lite': [0.075, 0.3],
  'gemini-2.5-flash': [0.3, 2.5],
  'gemini-2.5-flash-lite': [0.1, 0.4],
  'gpt-4o-mini': [0.15, 0.6],
  'gpt-4o': [2.5, 10],
  'gpt-4.1-mini': [0.4, 1.6],
  'llama-3.3-70b-versatile': [0.59, 0.79],
  'llama-3.1-8b-instant': [0.05, 0.08],
  'openai/gpt-4o-mini': [0.15, 0.6],
  'google/gemini-2.5-flash': [0.3, 2.5],
  'google/gemini-2.0-flash-001': [0.1, 0.4],
};

function priceFor(model: string, envKey: string, index: 0 | 1): number {
  const override = process.env[envKey];
  if (override !== undefined && override !== '' && Number.isFinite(Number(override))) return Number(override);
  const clean = model.replace(/^[a-z0-9_-]+\//i, (m) => (PRICE_TABLE[model] ? m : '')); // keep known prefixes
  const entry = PRICE_TABLE[model] ?? PRICE_TABLE[clean] ?? PRICE_TABLE[model.split('/').pop() ?? ''];
  return entry ? entry[index] : 0;
}

function resolveLlm(): LlmConfig | null {
  const model = process.env.LLM_MODEL?.trim();
  const explicitBase = process.env.LLM_BASE_URL?.trim();
  const explicitKey = (process.env.LLM_API_KEY || process.env.OPENAI_COMPATIBLE_API_KEY || '').trim();

  let provider: LlmProviderKind | null = null;
  let baseURL = '';
  let apiKey = '';
  let defaultModel = '';

  if (explicitBase && explicitKey) {
    provider = 'custom';
    baseURL = explicitBase;
    apiKey = explicitKey;
    defaultModel = 'gpt-4o-mini';
  } else if (process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    provider = 'gemini';
    baseURL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
    apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY)!;
    defaultModel = 'gemini-2.0-flash';
  } else if (process.env.GROQ_API_KEY) {
    provider = 'groq';
    baseURL = 'https://api.groq.com/openai/v1';
    apiKey = process.env.GROQ_API_KEY;
    defaultModel = 'llama-3.3-70b-versatile';
  } else if (process.env.OPENROUTER_API_KEY) {
    provider = 'openrouter';
    baseURL = 'https://openrouter.ai/api/v1';
    apiKey = process.env.OPENROUTER_API_KEY;
    defaultModel = 'openai/gpt-4o-mini';
  } else if (process.env.OPENAI_API_KEY) {
    provider = 'openai';
    baseURL = 'https://api.openai.com/v1';
    apiKey = process.env.OPENAI_API_KEY;
    defaultModel = 'gpt-4o-mini';
  }

  if (!provider) return null;
  const finalModel = model || defaultModel;
  return {
    provider,
    baseURL,
    apiKey,
    model: finalModel,
    reasoningEffort: process.env.LLM_REASONING_EFFORT?.trim() || undefined,
    inputUsdPerMTok: priceFor(finalModel, 'LLM_INPUT_USD_PER_MTOK', 0),
    outputUsdPerMTok: priceFor(finalModel, 'LLM_OUTPUT_USD_PER_MTOK', 1),
  };
}

function parseStages(): number[] {
  const raw = process.env.SIMULATOR_STAGE_SECONDS || '5,10,20,25';
  const parts = raw.split(',').map((s) => Number(s.trim()));
  if (parts.length === 4 && parts.every((n) => Number.isFinite(n) && n >= 0)) return parts;
  const single = Number(raw);
  const v = Number.isFinite(single) && single >= 0 ? single : 5;
  return [v, v, v, v];
}

const dataDirEnv = process.env.DATA_DIR?.trim();
const dataDir = dataDirEnv ? path.resolve(ROOT_DIR, dataDirEnv) : path.join(ROOT_DIR, 'data');
const dbFile = process.env.DB_FILE?.trim();
const dbPath = dbFile ? (dbFile === ':memory:' ? ':memory:' : path.resolve(ROOT_DIR, dbFile)) : path.join(dataDir, 'twiggy.db');

const port = num('PORT', 3000);
const agentModeRaw = (process.env.AGENT_MODE || 'auto').toLowerCase();
const agentMode: AgentMode = agentModeRaw === 'llm' || agentModeRaw === 'deterministic' ? agentModeRaw : 'auto';
const llm = resolveLlm();

export const config = {
  port,
  host: process.env.HOST || '0.0.0.0',
  rootDir: ROOT_DIR,
  dataDir,
  dbPath,
  datasetDir: path.join(ROOT_DIR, 'data'),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/$/, ''),
  mcpSelfUrl: process.env.MCP_SELF_URL || `http://127.0.0.1:${port}/mcp`,

  confirmationTtlSeconds: Math.max(1, num('CONFIRMATION_TTL_SECONDS', 600)),
  extraConfirmAbove: num('EXTRA_CONFIRM_ABOVE', 2000),
  defaultBudget: num('DEFAULT_BUDGET', 500),
  riderSpeedKmh: Math.max(1, num('RIDER_SPEED_KMH', 20)),

  simulatorEnabled: bool('SIMULATOR_ENABLED', true),
  simulatorStageSeconds: parseStages(),

  sessionTtlDays: num('SESSION_TTL_DAYS', 30),
  evalTokenTtlDays: num('EVAL_TOKEN_TTL_DAYS', 30),

  agentMode,
  llm,
  /** Which agent implementation is actually active. */
  effectiveAgent: (agentMode === 'deterministic' ? 'deterministic' : agentMode === 'llm' ? (llm ? 'llm' : 'deterministic') : llm ? 'llm' : 'deterministic') as 'llm' | 'deterministic',

  isProduction: process.env.NODE_ENV === 'production',
};

export type AppConfig = typeof config;
