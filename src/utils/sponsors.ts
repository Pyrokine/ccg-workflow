export type CodexProviderSpec = {
  name: string
  base_url: string
  wire_api: string
  env_key: string
}

export type SponsorGateway = {
  id: string
  name: string
  /** ANTHROPIC_BASE_URL — Claude Code appends /v1/messages itself. */
  anthropicBaseUrl: string
  /** Codex uses the OpenAI protocol, so base_url keeps /v1. */
  codex: CodexProviderSpec
}

// Older Codex ownership manifests and explicit provider API calls use these IDs and endpoint definitions.
export const SPONSORS: readonly SponsorGateway[] = [
  {
    id: 'apimart',
    name: 'APIMart',
    anthropicBaseUrl: 'https://api.apimart.ai',
    codex: {
      name: 'APIMart',
      base_url: 'https://api.apimart.ai/v1',
      wire_api: 'responses',
      env_key: 'APIMART_API_KEY',
    },
  },
  {
    id: 'packycode',
    name: 'PackyCode',
    anthropicBaseUrl: 'https://cf.api.fan',
    codex: {
      name: 'PackyCode',
      base_url: 'https://cf.api.fan/v1',
      wire_api: 'responses',
      env_key: 'PACKYCODE_API_KEY',
    },
  },
  {
    id: 'x6ai',
    name: 'x6.ai',
    anthropicBaseUrl: 'https://api.x6.ai',
    codex: {
      name: 'x6.ai',
      base_url: 'https://api.x6.ai/v1',
      wire_api: 'responses',
      env_key: 'X6AI_API_KEY',
    },
  },
]

export function getSponsor(id: string): SponsorGateway | undefined {
  return SPONSORS.find((provider) => provider.id === id)
}
