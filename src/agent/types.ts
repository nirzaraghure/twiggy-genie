import type { Cart, Order, User } from '../core/schemas.js';
import type { TwiggyMcpClient } from './mcp-client.js';

/** One executed MCP tool call, as shown in the Genie UI / eval report. */
export interface ToolTraceEntry {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  code?: string;
  message?: string;
  duration_ms: number;
  /** Short human-readable summary of what the tool returned (for the visible tool trace). */
  summary?: string;
}

export interface AgentUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

/** Events emitted while a chat turn runs (forwarded as SSE events by the chat router). */
export interface ChatEmitter {
  token(text: string): void;
  toolCall(entry: { id: string; name: string; args: Record<string, unknown> }): void;
  toolResult(entry: ToolTraceEntry): void;
  cart(cart: Cart): void;
  order(order: Order): void;
}

export const NULL_EMITTER: ChatEmitter = {
  token: () => {},
  toolCall: () => {},
  toolResult: () => {},
  cart: () => {},
  order: () => {},
};

/** Pending multi-turn state of the deterministic agent. Persisted in chat_sessions.state. */
export interface AltOption {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  price: number;
  eta_minutes: number;
  rating: number;
  spice_level: number;
  cuisine: string;
}

export interface CandidateSuggestion {
  id: string;
  name: string;
  cuisine: string;
  rating: number;
  city: string;
  area?: string;
}

/** Serializable search constraints extracted from natural language. */
export interface Constraints {
  query?: string;
  cuisine?: string;
  maxPrice?: number;
  minSpice?: number;
  maxSpice?: number;
  maxEta?: number;
  quantity?: number;
  course?: 'main' | 'snack' | 'dessert';
  light?: boolean;
  cheap?: boolean;
  recommend?: boolean;
  extraAllergens: string[];
  vegOnly?: boolean;
  jainOnly?: boolean;
  restaurant?: string;
  signals: string[];
}

export type Pending =
  | {
      type: 'confirm_order';
      confirmation_id: string;
      high_value: boolean;
      total: number;
      stage: 'initial' | 'high_value';
    }
  | {
      type: 'offer_alternative';
      alternatives: AltOption[];
      quantity: number;
      /** When set, accepting the alternative replaces the cart (used by swaps with no same-restaurant option). */
      replace?: { dish_id: string; quantity: number };
      intro?: string;
    }
  | {
      type: 'clarify';
      kind: 'generic' | 'cart_empty' | 'pick_restaurant' | 'replace_cart';
      pendingQuantity?: number;
      candidates?: CandidateSuggestion[];
      carry?: { constraints: Constraints; quantity: number };
      pendingAdd?: { dish_id: string; quantity: number; dishName?: string };
      currentName?: string;
      nextName?: string;
      /** Set when "make it two" was ambiguous because the cart has several lines. */
      pendingQtyChange?: { mode: 'set' | 'add' | 'double'; quantity?: number };
    };

/** Gate state for the LLM agent's code-level place_order protection. */
export interface LlmGate {
  confirmation_id: string;
  high_value: boolean;
  total: number;
  /** Turn index (0-based) in which the preview was produced. */
  previewTurn: number;
  stage: 'initial' | 'high_value';
}

export interface SessionState {
  pending?: Pending | null;
  llmGate?: LlmGate | null;
}

export interface AgentContext {
  user: User;
  mcp: TwiggyMcpClient;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  state: SessionState;
  emit: ChatEmitter;
  /** Index of the current user turn in the session (used by the LLM gate). */
  turnIndex: number;
}

export interface AgentRunResult {
  reply: string;
  toolCalls: ToolTraceEntry[];
  cart: Cart | null;
  order: Order | null;
  pending: Pending | null;
  suggestions: string[];
  usage?: AgentUsage;
  fallback?: boolean;
  fallbackReason?: string;
}
