// Restarts Ollama's model runner when it stops answering. Ollama's runner can hang: it keeps a CPU
// core busy, answers nothing, and can't be unloaded either ("Stopping..." in `ollama ps`), so every
// embedding waits forever, ingestion included (https://github.com/ollama/ollama/issues/17428).
// Killing the runner is the cure: the request waiting on it fails, and Ollama starts a new runner
// for the next one, so the server's retry goes through.
//
// The entrypoint runs this as root, because the runner is Ollama's process. It only looks at a
// model that is loaded, and keeps the model's expiry where it was, so it never loads one or keeps
// one in memory.

import { readdirSync, readFileSync } from 'node:fs';

const ollama = `http://${process.env.OLLAMA_HOST ?? '127.0.0.1:11434'}`;
const seconds = (name, fallback) => Number(process.env[name] ?? fallback) * 1000;
/** How often it looks. */
const interval = seconds('OLLAMA_WATCHDOG_INTERVAL', 30);
/** How long a one-word embedding may take. It waits behind a request in progress (one at a time). */
const probeTimeout = seconds('OLLAMA_WATCHDOG_TIMEOUT', 90);
/** How long a model may stay past its expiry, unloading. */
const unloadGrace = 60_000;
/** Probes that must fail in a row before it acts. */
const failuresNeeded = 2;

const failures = new Map();
/** Models still listed as unloading with no runner left: reported once. */
const stuck = new Set();

async function check() {
  let models;
  try {
    const response = await fetch(`${ollama}/api/ps`, { signal: AbortSignal.timeout(10_000) });
    ({ models } = await response.json());
  } catch {
    return; // Ollama itself isn't answering: not the runner's problem, and the entrypoint watches it.
  }
  for (const name of [...failures.keys(), ...stuck]) {
    if (models.some((m) => m.name === name)) continue;
    failures.delete(name);
    stuck.delete(name);
  }

  for (const { name, expires_at } of models) {
    const left = Date.parse(expires_at) - Date.now();
    if (left < -unloadGrace) {
      // Once there's no runner left to end, Ollama itself is stuck: say so once, not every time.
      if (restart(`${name} has been unloading for ${Math.round(-left / 1000)} s`, !stuck.has(name)) === 0) stuck.add(name);
      continue;
    }
    stuck.delete(name);
    if (left < 15_000) continue; // About to unload: a probe now would keep it, or load it again.

    try {
      const response = await fetch(`${ollama}/api/embed`, {
        method: 'POST',
        body: JSON.stringify({ model: name, input: 'health check', keep_alive: `${Math.floor(left / 1000)}s` }),
        signal: AbortSignal.timeout(probeTimeout),
      });
      await response.arrayBuffer();
      failures.delete(name);
    } catch (error) {
      const count = (failures.get(name) ?? 0) + 1;
      failures.set(name, count);
      if (count >= failuresNeeded) {
        failures.delete(name);
        restart(`${name} hasn't answered ${count} times in a row (${error.name})`);
      }
    }
  }
}

/** Ends every runner, and returns how many there were. */
function restart(why, report = true) {
  const runners = readdirSync('/proc').filter((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0].endsWith('/llama-server');
    } catch {
      return false; // Gone in the meantime.
    }
  });
  for (const pid of runners) {
    try {
      process.kill(Number(pid), 'SIGKILL');
    } catch {}
  }
  if (runners.length > 0)
    console.log(`Ollama watchdog: ${why}; stopped its runner (${runners.join(', ')}). Ollama starts a new one.`);
  else if (report) console.log(`Ollama watchdog: ${why}, but it has no runner left to stop. Restart the container.`);
  return runners.length;
}

for (;;) {
  await new Promise((resolve) => setTimeout(resolve, interval));
  await check();
}
