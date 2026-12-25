'use strict';

// The agents that can be sandboxed. Facts below were verified against the
// installed versions (see each agent's --help inside the sandbox).
//
//   service    — must name a service in docker-compose.yml
//   homeVolume — named volume holding this agent's login, settings and history
//   envFile    — optional secrets/<envFile>, passed only to this agent
const AGENTS = {
  claude: {
    id: 'claude',
    title: 'Claude Code',
    service: 'claude',
    command: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    versionArg: 'CLAUDE_CODE_VERSION',
    homeVolume: 'safeagentbox-claude-home',
    envFile: 'claude.env',
    apiKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
    firstRun:
      'First run: pick a theme, then log in. A URL is printed — open it in your normal browser, approve it, and paste the code back.',
    autoApprove: '--dangerously-skip-permissions',
  },
  kimi: {
    id: 'kimi',
    title: 'Kimi Code',
    service: 'kimi',
    command: 'kimi',
    npmPackage: '@moonshot-ai/kimi-code',
    versionArg: 'KIMI_CODE_VERSION',
    homeVolume: 'safeagentbox-kimi-home',
    envFile: 'kimi.env',
    apiKeys: ['KIMI_API_KEY', 'KIMI_MODEL_API_KEY'],
    firstRun: 'First run: `kimi login` — a link and a code are printed; open the link in your normal browser.',
    autoApprove: '--yolo',
  },
  opencode: {
    id: 'opencode',
    title: 'opencode',
    service: 'opencode',
    command: 'opencode',
    npmPackage: 'opencode-ai',
    versionArg: 'OPENCODE_VERSION',
    homeVolume: 'safeagentbox-opencode-home',
    envFile: 'opencode.env',
    apiKeys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'OPENCODE_API_KEY'],
    firstRun: 'First run: `opencode auth login` to add a model provider (or put an API key in secrets/opencode.env).',
    autoApprove: '--auto',
  },
  pi: {
    id: 'pi',
    title: 'pi',
    service: 'pi',
    command: 'pi',
    npmPackage: '@earendil-works/pi-coding-agent',
    versionArg: 'PI_VERSION',
    homeVolume: 'safeagentbox-pi-home',
    envFile: 'pi.env',
    apiKeys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'MOONSHOT_API_KEY', 'KIMI_API_KEY'],
    firstRun: 'First run: put a provider key in secrets/pi.env (e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY), or run `pi auth`.',
    // pi has no approval prompts to skip: it runs its tools unless --tools narrows them.
    autoApprove: null,
  },
};

// Menu order.
const AGENT_ORDER = ['claude', 'kimi', 'opencode', 'pi'];

const AGENT_ALIASES = {
  'claude-code': 'claude',
  claude: 'claude',
  'kimi-code': 'kimi',
  'kimi-cli': 'kimi',
  kimi: 'kimi',
  opencode: 'opencode',
  'open-code': 'opencode',
  pi: 'pi',
  'pi-agent': 'pi',
  'pi-coding-agent': 'pi',
};

function resolveAgent(id) {
  if (!id) return null;
  return AGENTS[AGENT_ALIASES[String(id).trim().toLowerCase()]] || null;
}

function listAgents() {
  return AGENT_ORDER.map((id) => AGENTS[id]);
}

module.exports = { AGENTS, AGENT_ORDER, resolveAgent, listAgents };
