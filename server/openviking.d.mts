export function createOpenVikingError(detail: unknown): Error

export function normalizeOpenVikingUrl(value: unknown): string

export function callOpenViking(
  config: { openvikingUrl: string; userApiKey: string },
  action: string,
  payload?: Record<string, unknown>,
  executionOptions?: { timeoutMs?: number },
): Promise<unknown>

export function addMarkdownResource(
  config: { openvikingUrl: string; userApiKey: string },
  payload: { content: string; fileName: string; parent: string; targetUri?: string | null },
): Promise<unknown>
