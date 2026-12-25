'use strict';

// Everything docker-related: running the CLI, the fixed compose invocation,
// and small queries used by list/doctor.

const { spawn } = require('child_process');
const path = require('path');

const TOOL_DIR = path.resolve(__dirname, '..');

// Docker Desktop is a Windows/macOS app; on Linux the daemon is a service.
const DOCKER_DESKTOP = process.platform === 'win32' || process.platform === 'darwin';
// Where a current Compose v2 comes from on this platform.
const COMPOSE_HINT =
  process.platform === 'win32'
    ? 'Docker Desktop with the WSL2 backend includes a current one.'
    : process.platform === 'darwin'
      ? 'Docker Desktop includes a current one.'
      : 'On Linux, install or update the Compose plugin (package `docker-compose-plugin`).';

class DockerError extends Error {
  constructor(message, { detail = '' } = {}) {
    super(message);
    this.name = 'DockerError';
    this.detail = detail;
  }
}

function dockerBin() {
  return process.env.SAFEAGENTBOX_DOCKER || 'docker';
}

/** Spawn docker. stdio: 'inherit' for interactive runs, 'pipe' for queries. */
function docker(args, { stdio = 'pipe', env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(dockerBin(), args, {
      stdio,
      // Hiding only matters for background queries; inherited runs must keep
      // the caller's console so the agent gets a real terminal.
      windowsHide: stdio !== 'inherit',
      env: env ? { ...process.env, ...env } : process.env,
    });
    let stdout = '';
    let stderr = '';
    if (stdio === 'pipe') {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
    }
    child.on('error', (err) => {
      if (err.code === 'ENOENT') reject(new DockerError('The `docker` command was not found on PATH.'));
      else reject(err);
    });
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

/** Turn a failed docker invocation into a message a human can act on. */
function explainFailure(r) {
  const text = `${r.stdout}\n${r.stderr}`.trim();
  if (/error during connect|cannot connect to the Docker daemon|dockerDesktopLinuxEngine|docker_engine|The system cannot find the file specified|error retrieving compos/i.test(text)) {
    return DOCKER_DESKTOP
      ? 'Docker is not reachable. Is Docker Desktop running? (Wait for it to say "Engine running", then retry.)'
      : 'Docker is not reachable. Is the Docker daemon running, and is your user allowed to use it (member of the "docker" group)?';
  }
  if (/Mounts denied|not shared from the OS/i.test(text)) {
    return 'Docker Desktop cannot see that folder. In Docker Desktop → Settings → Resources → File sharing, make sure its drive is shared.';
  }
  if (/no space left on device| Disk full /i.test(text)) {
    return 'Docker Desktop is out of disk space. Free space in Settings → Resources → Disk image size, or prune unused images.';
  }
  if (/declared as external, but could not be found/i.test(text)) {
    return 'A sandbox network is missing. Run `safeagentbox doctor` to recreate it.';
  }
  if (/image not found|pull access denied|manifest unknown/i.test(text)) {
    return 'The sandbox image is missing. Run `safeagentbox build` first.';
  }
  const last = text.split('\n').filter(Boolean).slice(-3).join('\n');
  return `docker exited with code ${r.code}${r.signal ? ` (${r.signal})` : ''}${last ? `\n${last}` : ''}`;
}

// ----------------------------------------------------------------- queries --

async function serverInfo() {
  const r = await docker(['info', '--format', '{{json .}}']);
  if (r.code !== 0) throw new DockerError(explainFailure(r));
  try {
    const j = JSON.parse(r.stdout);
    return {
      engine: j.ServerVersion,
      os: j.OperatingSystem,
      kernel: j.KernelVersion,
      cpus: j.NCPU,
      memBytes: j.MemTotal,
      wsl2: /microsoft-standard-WSL2/i.test(j.KernelVersion || ''),
    };
  } catch {
    throw new DockerError('Could not parse `docker info` output.');
  }
}

async function composeVersion() {
  const r = await docker(['compose', 'version', '--short']);
  if (r.code !== 0) throw new DockerError(`\`docker compose\` (v2) is not available. ${COMPOSE_HINT}`);
  return r.stdout.trim();
}

function parseVersion(v) {
  return String(v)
    .split(/[.-]/)
    .slice(0, 3)
    .map((n) => parseInt(n, 10) || 0);
}

function versionAtLeast(actual, wanted) {
  const a = parseVersion(actual);
  const w = parseVersion(wanted);
  for (let i = 0; i < w.length; i++) {
    if (a[i] > w[i]) return true;
    if (a[i] < w[i]) return false;
  }
  return true;
}

async function imageInfo(ref) {
  const r = await docker(['image', 'inspect', ref, '--format', '{{json .}}']);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    return { id: j.Id.slice(0, 12), created: j.Created, sizeBytes: j.Size, labels: j.Config && j.Config.Labels ? j.Config.Labels : {} };
  } catch {
    return null;
  }
}

async function networkInfo(name) {
  const r = await docker(['network', 'inspect', name, '--format', '{{.Internal}}']);
  if (r.code !== 0) return null;
  return { internal: r.stdout.trim() === 'true' };
}

/** Make sure a shared network exists with the expected isolation. */
async function ensureNetwork({ name, internal }) {
  const existing = await networkInfo(name);
  if (!existing) {
    const r = await docker(['network', 'create', '--label', 'safeagentbox=true', ...(internal ? ['--internal'] : []), name]);
    if (r.code !== 0 && !(await networkInfo(name))) throw new DockerError(explainFailure(r));
    return;
  }
  if (existing.internal !== internal) {
    const kind = internal ? 'internal (no internet route)' : 'a normal bridge';
    throw new DockerError(`Network "${name}" exists but is not ${kind}. It was not created by safeagentbox — remove or rename it and retry.`);
  }
}

/**
 * Like docker(), but success when the only thing that failed was a container
 * that had already disappeared (Compose auto-removes stopped run containers,
 * so `stop` racing with it is normal).
 */
async function dockerIgnoringMissing(args) {
  const r = await docker(args);
  if (r.code === 0) return r;
  const lines = r.stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length && lines.every((l) => /No such container/i.test(l))) return { ...r, code: 0 };
  throw new DockerError(explainFailure(r));
}

/** Make sure a shared agent-home volume exists (declared external in the compose file). */
async function ensureVolume(name) {
  const probe = await docker(['volume', 'inspect', name, '--format', '{{.Name}}']);
  if (probe.code === 0) return;
  const r = await docker(['volume', 'create', '--label', 'safeagentbox=true', name]);
  if (r.code !== 0) throw new DockerError(explainFailure(r));
}

async function listContainers() {
  const r = await docker([
    'ps', '-a',
    '--filter', 'label=safeagentbox',
    '--format',
    '{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Label "safeagentbox.session"}}\t{{.Label "safeagentbox.agent"}}',
  ]);
  if (r.code !== 0) throw new DockerError(explainFailure(r));
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, name, status, session, agent] = line.split('\t');
      return { id, name, status, session: session || '', agent: agent || '', running: /^Up /i.test(status) };
    });
}

async function listVolumes() {
  const r = await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', 'label=safeagentbox=true']);
  const byLabel = r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
  if (byLabel.length) return byLabel;
  // Volumes declared by Compose carry no label of ours; match by name prefix.
  const n = await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', 'name=^safeagentbox-']);
  return n.code === 0 ? n.stdout.split('\n').filter(Boolean) : [];
}

module.exports = {
  TOOL_DIR,
  DockerError,
  COMPOSE_HINT,
  docker,
  dockerIgnoringMissing,
  explainFailure,
  serverInfo,
  composeVersion,
  versionAtLeast,
  imageInfo,
  networkInfo,
  ensureNetwork,
  ensureVolume,
  listContainers,
  listVolumes,
};
