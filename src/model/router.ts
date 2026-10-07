/**
 * Model Router — selects a ModelProvider by capability, cost, or locality.
 * Phase 0: interface stub. Routing logic lands in Phase 6.
 */

import type { ModelGenerateRequest, ModelGenerateResult, ModelProvider } from "./types.js";

export interface ModelRouterSelectCriteria {
  requireToolCalling?: boolean;
  requireStreaming?: boolean;
  preferLocal?: boolean;
  maxLatencyMs?: number;
}

/**
 * Routes requests to an appropriate ModelProvider.
 */
export interface ModelRouter {
  register(provider: ModelProvider): void;
  select(criteria?: ModelRouterSelectCriteria): ModelProvider;
  generate(
    request: ModelGenerateRequest,
    criteria?: ModelRouterSelectCriteria,
  ): Promise<ModelGenerateResult>;
}

/** Stub router — no providers registered in Phase 0. */
export class StubModelRouter implements ModelRouter {
  private providers = new Map<string, ModelProvider>();

  register(provider: ModelProvider): void {
    this.providers.set(provider.id, provider);
  }

  select(_criteria?: ModelRouterSelectCriteria): ModelProvider {
    const first = this.providers.values().next().value;
    if (!first) {
      throw new Error("StubModelRouter: no providers registered (Phase 6+)");
    }
    return first;
  }

  async generate(
    request: ModelGenerateRequest,
    criteria?: ModelRouterSelectCriteria,
  ): Promise<ModelGenerateResult> {
    return this.select(criteria).generate(request);
  }
}
