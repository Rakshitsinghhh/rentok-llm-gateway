import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const tempDirs: string[] = [];

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '0.0.0.0', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to acquire free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function buildCleanEnv(
  binDir: string,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: process.env.HOME ?? '/tmp',
    TERM: 'xterm-256color',
    PATH: `${binDir}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) {
      env[k] = v;
    }
  }
  return env;
}

function createIsolatedWorkspace(): {
  rootDir: string;
  binDir: string;
  logFile: string;
  tsxEnvFile: string;
  keysEnvFile: string;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rentok-scripts-test-'));
  tempDirs.push(rootDir);

  const scriptsDir = path.join(rootDir, 'scripts');
  const binDir = path.join(rootDir, 'bin');
  const tsxDir = path.join(rootDir, 'node_modules', '.bin');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(tsxDir, { recursive: true });

  fs.copyFileSync(path.join(REPO_ROOT, '.env.example'), path.join(rootDir, '.env.example'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'setup.sh'), path.join(scriptsDir, 'setup.sh'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'demo.sh'), path.join(scriptsDir, 'demo.sh'));
  fs.chmodSync(path.join(scriptsDir, 'setup.sh'), 0o755);
  fs.chmodSync(path.join(scriptsDir, 'demo.sh'), 0o755);

  const logFile = path.join(rootDir, 'invocations.log');
  const tsxEnvFile = path.join(rootDir, 'tsx-env.json');
  const keysEnvFile = path.join(rootDir, 'keys-env.json');

  const dockerStub = `#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\n' "$*" >> "${logFile}"
case "$*" in
  *"pg_isready"*) exit 0 ;;
  *"psql"*"SELECT 1"*) printf '1\n'; exit 0 ;;
  *) exit 0 ;;
esac
`;
  fs.writeFileSync(path.join(binDir, 'docker'), dockerStub, { mode: 0o755 });

  const npmStub = `#!/usr/bin/env bash
set -euo pipefail
printf 'npm %s\n' "$*" >> "${logFile}"
if [[ "$*" == *"keys:create"* ]]; then
  node -e '
const fs = require("node:fs");
fs.writeFileSync("${keysEnvFile}", JSON.stringify({
  PRIMARY_PROVIDER: process.env.PRIMARY_PROVIDER ?? null,
  PRIMARY_BASE_URL: process.env.PRIMARY_BASE_URL ?? null,
  PRIMARY_API_KEY: process.env.PRIMARY_API_KEY ?? null,
  PRIMARY_MODEL: process.env.PRIMARY_MODEL ?? null,
  FALLBACK_ENABLED: process.env.FALLBACK_ENABLED ?? null,
  FALLBACK_PROVIDER: process.env.FALLBACK_PROVIDER ?? null,
  FALLBACK_API_KEY: process.env.FALLBACK_API_KEY ?? null,
}, null, 2));
'
  printf '{"id":"00000000-0000-0000-0000-000000000001","key":"rgw_dummy_demo_key_123"}\n'
fi
`;
  fs.writeFileSync(path.join(binDir, 'npm'), npmStub, { mode: 0o755 });

  const tsxStub = `#!/usr/bin/env bash
set -euo pipefail
printf 'tsx %s\n' "$*" >> "${logFile}"
node -e '
const fs = require("node:fs");
fs.writeFileSync("${tsxEnvFile}", JSON.stringify({
  NODE_ENV: process.env.NODE_ENV ?? null,
  PRIMARY_PROVIDER: process.env.PRIMARY_PROVIDER ?? null,
  PRIMARY_BASE_URL: process.env.PRIMARY_BASE_URL ?? null,
  PRIMARY_API_KEY: process.env.PRIMARY_API_KEY ?? null,
  PRIMARY_MODEL: process.env.PRIMARY_MODEL ?? null,
  FALLBACK_ENABLED: process.env.FALLBACK_ENABLED ?? null,
  FALLBACK_PROVIDER: process.env.FALLBACK_PROVIDER ?? null,
  FALLBACK_BASE_URL: process.env.FALLBACK_BASE_URL ?? null,
  FALLBACK_API_KEY: process.env.FALLBACK_API_KEY ?? null,
  FALLBACK_MODEL: process.env.FALLBACK_MODEL ?? null,
}, null, 2));
'
`;
  fs.writeFileSync(path.join(tsxDir, 'tsx'), tsxStub, { mode: 0o755 });

  return { rootDir, binDir, logFile, tsxEnvFile, keysEnvFile };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('scripts/setup.sh safety and credential handling', () => {
  it('refuses exported remote DATABASE_URL before running migrations', () => {
    const { rootDir, binDir, logFile } = createIsolatedWorkspace();
    fs.writeFileSync(
      path.join(rootDir, '.env'),
      'NODE_ENV=development\nDATABASE_URL=postgresql://postgres:dummy@localhost:5432/llm_gateway\n',
    );

    const res = spawnSync('bash', [path.join(rootDir, 'scripts', 'setup.sh'), '--demo'], {
      env: buildCleanEnv(binDir, {
        DATABASE_URL: 'postgresql://user:dummy_pass@db.example.com:5432/llm_gateway',
      }),
      encoding: 'utf8',
    });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('remote host');
    expect(fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').not.toContain('migration:run');
  });

  it('refuses exported test DATABASE_URL ending in _test', () => {
    const { rootDir, binDir, logFile } = createIsolatedWorkspace();
    fs.writeFileSync(
      path.join(rootDir, '.env'),
      'NODE_ENV=development\nDATABASE_URL=postgresql://postgres:dummy@localhost:5432/llm_gateway\n',
    );

    const res = spawnSync('bash', [path.join(rootDir, 'scripts', 'setup.sh'), '--demo'], {
      env: buildCleanEnv(binDir, {
        DATABASE_URL: 'postgresql://postgres:dummy@localhost:5432/llm_gateway_test',
      }),
      encoding: 'utf8',
    });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('test database');
    expect(fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').not.toContain('migration:run');
  });

  it('refuses exported NODE_ENV=production for both --demo and --live', () => {
    for (const flag of ['--demo', '--live']) {
      const { rootDir, binDir, logFile } = createIsolatedWorkspace();
      fs.writeFileSync(
        path.join(rootDir, '.env'),
        'NODE_ENV=development\nDATABASE_URL=postgresql://postgres:dummy@localhost:5432/llm_gateway\nPRIMARY_API_KEY=gsk_dummy_existing\n',
      );

      const res = spawnSync('bash', [path.join(rootDir, 'scripts', 'setup.sh'), flag], {
        env: buildCleanEnv(binDir, { NODE_ENV: 'production' }),
        encoding: 'utf8',
      });

      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('NODE_ENV=production');
      expect(fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '').not.toContain('migration:run');
    }
  });

  it('passes NEW_GROQ_KEY via env in the interactive replacement branch without printing it', () => {
    const { rootDir, binDir } = createIsolatedWorkspace();
    const oldDummyKey = 'gsk_dummy_old_key_000';
    const newDummyKey = 'gsk_dummy_replacement_key_999';
    fs.writeFileSync(
      path.join(rootDir, '.env'),
      [
        'NODE_ENV=development',
        'DATABASE_URL=postgresql://postgres:dummy@localhost:5432/llm_gateway',
        'TEST_DATABASE_URL=postgresql://postgres:dummy@localhost:5432/llm_gateway_test',
        `PRIMARY_API_KEY=${oldDummyKey}`,
        '',
      ].join('\n'),
    );

    const ptyRunner = `
import os, pty, select, subprocess, sys

cmd = ["bash", sys.argv[1], "--live"]
master, slave = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)

buf = bytearray()
sent_keep = False
sent_key = False

while True:
    r, _, _ = select.select([master], [], [], 10.0)
    if not r:
        break
    try:
        chunk = os.read(master, 4096)
    except OSError:
        break
    if not chunk:
        break
    buf.extend(chunk)
    text = buf.decode("utf-8", errors="replace")
    if not sent_keep and "Keep it?" in text:
        os.write(master, b"n\\n")
        sent_keep = True
    if sent_keep and not sent_key and "Enter Groq API key:" in text:
        os.write(master, (sys.argv[2] + "\\n").encode())
        sent_key = True

os.close(master)
rc = proc.wait()
sys.stdout.buffer.write(bytes(buf))
sys.exit(rc)
`;

    const output = execFileSync(
      'python3',
      ['-c', ptyRunner, path.join(rootDir, 'scripts', 'setup.sh'), newDummyKey],
      {
        env: buildCleanEnv(binDir),
        encoding: 'utf8',
      },
    );

    const updatedEnv = fs.readFileSync(path.join(rootDir, '.env'), 'utf8');
    expect(updatedEnv).toContain(`PRIMARY_API_KEY=${newDummyKey}`);
    expect(updatedEnv).not.toContain('PRIMARY_API_KEY=undefined');
    expect(output).not.toContain(newDummyKey);
    expect(output).not.toContain(oldDummyKey);
  });
});

describe('scripts/demo.sh safety and provider isolation', () => {
  it('refuses exported remote DATABASE_URL before setup or key creation', () => {
    const { rootDir, binDir, logFile } = createIsolatedWorkspace();
    const res = spawnSync('bash', [path.join(rootDir, 'scripts', 'demo.sh')], {
      env: buildCleanEnv(binDir, {
        DATABASE_URL: 'postgresql://user:dummy_pass@remote.neon.tech:5432/neondb',
      }),
      encoding: 'utf8',
    });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('remote host');
    expect(fs.existsSync(logFile)).toBe(false);
  });

  it('refuses exported test DATABASE_URL before setup or key creation', () => {
    const { rootDir, binDir, logFile } = createIsolatedWorkspace();
    const res = spawnSync('bash', [path.join(rootDir, 'scripts', 'demo.sh')], {
      env: buildCleanEnv(binDir, {
        DATABASE_URL: 'postgresql://postgres:dummy@localhost:5432/llm_gateway_test',
      }),
      encoding: 'utf8',
    });

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('test database');
    expect(fs.existsSync(logFile)).toBe(false);
  });

  it('refuses NODE_ENV=production from .env or exported environment', () => {
    const { rootDir, binDir, logFile } = createIsolatedWorkspace();
    fs.writeFileSync(
      path.join(rootDir, '.env'),
      'NODE_ENV=production\nDATABASE_URL=postgresql://postgres:dummy@localhost:5432/llm_gateway\n',
    );

    const resFromFile = spawnSync('bash', [path.join(rootDir, 'scripts', 'demo.sh')], {
      env: buildCleanEnv(binDir),
      encoding: 'utf8',
    });
    expect(resFromFile.status).not.toBe(0);
    expect(resFromFile.stderr).toContain('non-production');
    expect(fs.existsSync(logFile)).toBe(false);
  });

  it('prevents exported provider variables from overriding credential-free demo mode', async () => {
    const { rootDir, binDir, tsxEnvFile, keysEnvFile } = createIsolatedWorkspace();
    const port = await getFreePort();
    const exportedPrimarySecret = 'gsk_dummy_exported_primary_secret';
    const exportedFallbackSecret = 'nvapi_dummy_exported_fallback_secret';

    const res = spawnSync('bash', [path.join(rootDir, 'scripts', 'demo.sh')], {
      env: buildCleanEnv(binDir, {
        PORT: String(port),
        PRIMARY_PROVIDER: 'groq',
        PRIMARY_BASE_URL: 'https://api.groq.com/openai/v1',
        PRIMARY_API_KEY: exportedPrimarySecret,
        PRIMARY_MODEL: 'openai/gpt-oss-20b',
        FALLBACK_ENABLED: 'true',
        FALLBACK_PROVIDER: 'nvidia',
        FALLBACK_BASE_URL: 'https://integrate.api.nvidia.com/v1',
        FALLBACK_API_KEY: exportedFallbackSecret,
        FALLBACK_MODEL: 'meta/llama-3.1-8b-instruct',
      }),
      encoding: 'utf8',
    });

    expect(res.status).toBe(0);

    const tsxObserved = JSON.parse(fs.readFileSync(tsxEnvFile, 'utf8'));
    const keysObserved = JSON.parse(fs.readFileSync(keysEnvFile, 'utf8'));

    expect(tsxObserved.PRIMARY_PROVIDER).toBe('demo');
    expect(tsxObserved.PRIMARY_MODEL).toBe('demo-local-v1');
    expect(tsxObserved.PRIMARY_BASE_URL).toBe('');
    expect(tsxObserved.PRIMARY_API_KEY).toBe('');
    expect(tsxObserved.FALLBACK_ENABLED).toBe('false');
    expect(tsxObserved.FALLBACK_PROVIDER).toBe('');
    expect(tsxObserved.FALLBACK_BASE_URL).toBe('');
    expect(tsxObserved.FALLBACK_API_KEY).toBe('');
    expect(tsxObserved.FALLBACK_MODEL).toBe('');

    expect(keysObserved.PRIMARY_PROVIDER).toBe('demo');
    expect(keysObserved.PRIMARY_API_KEY).toBe('');
    expect(keysObserved.FALLBACK_ENABLED).toBe('false');

    expect(res.stdout).not.toContain(exportedPrimarySecret);
    expect(res.stdout).not.toContain(exportedFallbackSecret);
  });
});
