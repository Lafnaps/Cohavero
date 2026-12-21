#!/usr/bin/env node
/**
 * Controlled local launcher for Cohavero (manager + web).
 *
 * Guarantees:
 * - Resolves one unified absolute AW_CONFIG (from --dir, --config, AW_CONFIG, or ~/.cohavero)
 *   and passes matching AW_CONFIG + AW_ROOT to both children.
 * - Verifies built UI assets (dist/index.html or cfg.assets/index.html) exist before starting.
 * - Refuses to start if manager or web ports are already occupied by another process.
 * - Confirms readiness against the EXACT launched manager PID + X-Manager-Epoch and web PID
 *   (/internal/health + proxied /api/health). Never accepts a foreign HTTP 200.
 * - Performs ordered graceful shutdown (web first via /internal/shutdown, then manager via
 *   IPC cohavero:shutdown / SIGTERM), verifying port/lock release and never touching foreign PIDs.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import {X509Certificate} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  console.log(
    [
      'Usage: npm start -- [options]',
      '',
      'Options:',
      '  --dir <path>      Instance directory containing config.json (default: AW_CONFIG or ~/.cohavero)',
      '  --config <path>   Explicit path to config.json (mutually exclusive with --dir)',
      '  --terminal-pane N  Share one live tmux pane by number for this run (interactive console only)',
      '  -h, --help        Show this help message',
    ].join('\n'),
  );
}

export function parseStartArgs(argv) {
  const opts = {dir: '', config: '', help: false};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
      return opts;
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--dir' || a === '--instance-root') opts.dir = next();
    else if (a === '--config') opts.config = next();
    else if (a === '--terminal-pane') {
      const pane = next().replace(/^%/, '');
      if (!/^\d{1,9}$/.test(pane) || opts.terminalPane !== undefined)
        throw new Error('Specify one numeric tmux pane ID.');
      opts.terminalPane = pane;
    } else throw new Error(`Unknown option: ${a}`);
  }
  if (opts.dir && opts.config) {
    throw new Error('Specify either --dir or --config, not both.');
  }
  return opts;
}

export function resolveConfigPath(opts, env = process.env) {
  if (opts.config) return path.resolve(opts.config);
  if (opts.dir) return path.join(path.resolve(opts.dir), 'config.json');
  if (env.AW_CONFIG && env.AW_CONFIG.trim()) return path.resolve(env.AW_CONFIG.trim());
  return path.join(os.homedir(), '.cohavero', 'config.json');
}

function connectHostForBind(bindHost) {
  if (!bindHost || bindHost === '0.0.0.0' || bindHost === '::') return '127.0.0.1';
  return bindHost;
}

function checkPortFree(host, port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        reject(new Error(`Port ${host}:${port} is already in use by another process. Stop the existing instance or choose different ports.`));
      } else {
        reject(err);
      }
    });
    srv.listen(port, host, () => {
      srv.close(() => resolve());
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function loadTlsProbe(cfg) {
  if (!cfg.tlsCert || !cfg.tlsKey) return null;
  try {
    const certPem = fs.readFileSync(cfg.tlsCert, 'utf8');
    const x509 = new X509Certificate(certPem);
    return {
      ca: [...tls.rootCertificates, certPem],
      expectedFingerprint256: x509.fingerprint256,
    };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function requestJson(urlStr, options = {}) {
  const target = new URL(urlStr);
  const isHttps = target.protocol === 'https:';
  if (isHttps && (!options.tlsProbe || options.tlsProbe.error)) {
    throw new Error(options.tlsProbe?.error || 'TLS probe certificate is not loaded');
  }
  const timeoutMs = options.timeoutMs ?? 2500;
  const method = options.method ?? 'GET';
  const body = options.body;
  const reqHeaders = {...(options.headers || {})};
  if (body !== undefined && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
    reqHeaders['Content-Length'] = Buffer.byteLength(body);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      fn(value);
    };
    const hardTimer = setTimeout(() => {
      try {
        req?.destroy();
      } catch {}
      finish(reject, new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    hardTimer.unref?.();

    const mod = isHttps ? https : http;
    const reqOpts = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
      ...(isHttps
        ? {
            rejectUnauthorized: true,
            ca: options.tlsProbe.ca,
            checkServerIdentity: (_hostname, cert) => {
              const expectedFp = options.tlsProbe.expectedFingerprint256;
              if (!expectedFp || cert?.fingerprint256 !== expectedFp) {
                return new Error(
                  `TLS certificate fingerprint mismatch (expected ${expectedFp || 'none'}, got ${cert?.fingerprint256 || 'none'})`,
                );
              }
              return undefined;
            },
          }
        : {}),
    };
    req = mod.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('aborted', () => finish(reject, new Error('Response aborted before end')));
      res.on('error', (err) => finish(reject, err));
      res.on('close', () => {
        if (!res.complete) {
          finish(reject, new Error('Response closed before completion'));
        }
      });
      res.on('end', () => {
        if (!res.complete) {
          finish(reject, new Error('Response incomplete at end'));
          return;
        }
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {}
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (v !== undefined) {
            headers.set(k, String(v));
          }
        }
        finish(resolve, {status: res.statusCode ?? 0, headers, data, text});
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => finish(reject, err));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function forceKillOwnedChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return {attempted: false, ok: true};
  }
  if (process.platform === 'win32' && child.pid) {
    const res = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
    if (res.error) return {attempted: true, ok: false, error: res.error.message};
    return {attempted: true, ok: res.status === 0};
  }
  try {
    if (process.platform !== 'win32' && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return {attempted: true, ok: true};
      } catch {}
    }
    const ok = child.kill('SIGKILL');
    return {attempted: true, ok};
  } catch (err) {
    return {attempted: true, ok: false, error: err instanceof Error ? err.message : String(err)};
  }
}

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({code: child?.exitCode ?? 0, signal: child?.signalCode ?? null});
  }
  return new Promise((resolve) => {
    let settled = false;
    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({code, signal});
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.removeListener('exit', onExit);
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
  });
}

async function main() {
  const opts = parseStartArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }

  if (opts.terminalPane !== undefined && !process.stdout.isTTY)
    throw new Error('Live terminal requires an interactive console for the access code.');
  const configFile = resolveConfigPath(opts);
  if (!fs.existsSync(configFile)) {
    throw new Error(
      `Instance config not found: ${configFile}\nRun \`npm run init\` (or \`npm run init -- --dir <path>\`) first.`,
    );
  }
  const realConfig = fs.realpathSync(configFile);
  const instanceDir = path.dirname(realConfig);
  const cfg = JSON.parse(fs.readFileSync(realConfig, 'utf8').replace(/^\uFEFF/, ''));

  const managerPort = Number(cfg.managerPort || 47831);
  const webPort = Number(cfg.port || 47830);
  const webBindHost = String(cfg.host || '127.0.0.1');
  const webConnectHost = connectHostForBind(webBindHost);
  const scheme = cfg.tlsCert && cfg.tlsKey ? 'https' : 'http';
  const tlsProbe = scheme === 'https' ? loadTlsProbe(cfg) : null;
  const assetsDir = path.resolve(
    cfg.assets ||
      (!fs.existsSync(path.join(REPO_ROOT, 'dist', 'index.html')) &&
      fs.existsSync(path.join(REPO_ROOT, 'web', 'index.html'))
        ? path.join(REPO_ROOT, 'web')
        : path.join(REPO_ROOT, 'dist')),
  );

  if (!fs.existsSync(path.join(assetsDir, 'index.html'))) {
    throw new Error(
      `Built UI assets not found at ${assetsDir}. Run \`npm run build\` before starting Cohavero.`,
    );
  }
  const tsxLoaderPath = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  if (!fs.existsSync(tsxLoaderPath)) {
    throw new Error('Dependencies are not installed (missing node_modules/tsx). Run `npm ci` first.');
  }
  const tsxLoaderUrl = pathToFileURL(tsxLoaderPath).href;

  await checkPortFree('127.0.0.1', managerPort);
  await checkPortFree(webBindHost, webPort);

  const childEnv = {
    ...process.env,
    AW_CONFIG: realConfig,
    AW_ROOT: instanceDir,
    COHAVERO_LAUNCHER_MANAGED: '1',
    TSX_DISABLE_CACHE: '1',
    ...(cfg.cache ? {TEMP: cfg.cache, TMP: cfg.cache, TMPDIR: cfg.cache} : {}),
  };

  let managerChild = null;
  let webChild = null;
  let managerEpoch = '';
  let webIpcReady = false;
  let pendingWebAckResolve = null;
  let webShutdownRequested = false;
  let managerShutdownRequested = false;
  let webExitInfo = null;
  let managerExitInfo = null;
  let shuttingDown = false;
  let shutdownPromise = null;

  function requestWebIpcShutdown(timeoutMs = 1500) {
    if (!webChild || !webChild.connected || webChild.exitCode !== null || webChild.signalCode !== null) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (pendingWebAckResolve === finish) pendingWebAckResolve = null;
        resolve(val);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      pendingWebAckResolve = finish;
      try {
        webChild.send({type: 'cohavero:shutdown'});
      } catch {
        finish(null);
      }
    });
  }

  function wireChildLogs(child, prefix, onJsonLine) {
    let stdoutBuf = '';
    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          onJsonLine?.(parsed);
        } catch {}
        process.stdout.write(`[${prefix}] ${line}\n`);
      }
    });
    child.stderr?.on('data', (chunk) => {
      process.stderr.write(`[${prefix}] ${chunk.toString('utf8')}`);
    });
  }

  async function shutdown(reason, exitCode = 0) {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      process.stdout.write(`\n[cohavero] Stopping (${reason})...\n`);
      let cleanShutdown = true;
      const webDrainTimeoutMs = Math.max(1000, Number(process.env.COHAVERO_SHUTDOWN_WEB_TIMEOUT_MS || 20_000));
      const webExitTimeoutMs = Math.max(1000, Number(process.env.COHAVERO_SHUTDOWN_WEB_EXIT_TIMEOUT_MS || 8_000));
      const mgrTimeoutMs = Math.max(1000, Number(process.env.COHAVERO_SHUTDOWN_MANAGER_TIMEOUT_MS || 12_000));

      // 1. Stop web first, honoring 409 active writes/uploads before draining and verifying exit before stopping manager
      let webExitConfirmed = !webChild;
      if (webChild) {
        if (webChild.exitCode === null && webChild.signalCode === null) {
          webShutdownRequested = true;
          let webAccepted = false;
          const drainDeadline = Date.now() + webDrainTimeoutMs;
          while (Date.now() < drainDeadline && webChild.exitCode === null && webChild.signalCode === null) {
            let handledOverHttp = false;
            if (scheme === 'http' || (tlsProbe && !tlsProbe.error)) {
              try {
                const health = await requestJson(`${scheme}://${webConnectHost}:${webPort}/internal/health`, {
                  timeoutMs: 1500,
                  tlsProbe,
                });
                if (health.status === 200 && health.data?.pid === webChild.pid) {
                  handledOverHttp = true;
                  const stopRes = await requestJson(`${scheme}://${webConnectHost}:${webPort}/internal/shutdown`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: '{}',
                    timeoutMs: 2500,
                    tlsProbe,
                  });
                  if (stopRes.status === 200) {
                    webAccepted = true;
                    break;
                  }
                  if (stopRes.status === 409) {
                    await sleep(200);
                    continue;
                  }
                } else if (health.status === 503 && health.data?.pid === webChild.pid) {
                  webAccepted = true;
                  break;
                }
              } catch {}
            }
            if (!handledOverHttp && webChild.connected) {
              const ack = await requestWebIpcShutdown(1500);
              if (ack?.ok === true || ack?.code === 'ALREADY_DRAINING') {
                webAccepted = true;
                break;
              }
              if (ack?.code === 'ACTIVE_WRITES') {
                await sleep(200);
                continue;
              }
            }
            await sleep(200);
          }

          let webExited =
            webChild.exitCode !== null || webChild.signalCode !== null
              ? {code: webChild.exitCode, signal: webChild.signalCode}
              : null;
          if (!webExited && webAccepted) {
            webExited = await waitForExit(webChild, webExitTimeoutMs);
          }
          if (!webExited) {
            cleanShutdown = false;
            const killRes = forceKillOwnedChild(webChild);
            const killed = await waitForExit(webChild, 3000);
            webExitConfirmed = Boolean(killed);
            if (!killed) {
              process.stderr.write(
                `[cohavero] ERROR: Could not confirm web process exit (PID ${webChild.pid}, forceKillOk=${killRes.ok}). Skipping orderly manager shutdown to avoid leaving web running without manager; inspect PIDs web=${webChild.pid}, manager=${managerChild?.pid ?? 'none'}.\n`,
              );
            }
          } else {
            webExitConfirmed = true;
            if (webExited.code !== 0 || webExited.signal !== null) {
              cleanShutdown = false;
            }
          }
        } else {
          webExitConfirmed = true;
        }
        if (webExitInfo && (webExitInfo.unexpected || webExitInfo.code !== 0 || webExitInfo.signal !== null)) {
          cleanShutdown = false;
        }
      }

      // 2. Stop manager second ONLY after web exit is confirmed (IPC cross-platform + SIGTERM only if IPC disconnected)
      if (!webExitConfirmed) {
        cleanShutdown = false;
      } else if (managerChild) {
        if (managerChild.exitCode === null && managerChild.signalCode === null) {
          managerShutdownRequested = true;
          let sentIpc = false;
          try {
            if (managerChild.connected) {
              managerChild.send('cohavero:shutdown');
              sentIpc = true;
            }
          } catch {}
          if (!sentIpc && process.platform !== 'win32') {
            try {
              managerChild.kill('SIGTERM');
            } catch {}
          }
          const mgrExited = await waitForExit(managerChild, mgrTimeoutMs);
          if (!mgrExited) {
            cleanShutdown = false;
            const killRes = forceKillOwnedChild(managerChild);
            const killed = await waitForExit(managerChild, 3000);
            if (!killed) {
              process.stderr.write(
                `[cohavero] ERROR: Could not confirm manager process exit (PID ${managerChild.pid}, forceKillOk=${killRes.ok}).\n`,
              );
            }
          } else if (mgrExited.code !== 0 || mgrExited.signal !== null) {
            cleanShutdown = false;
          }
        }
        if (managerExitInfo && (managerExitInfo.unexpected || managerExitInfo.code !== 0 || managerExitInfo.signal !== null)) {
          cleanShutdown = false;
        }
      }

      const finalExitCode = exitCode !== 0 ? exitCode : cleanShutdown ? 0 : 1;
      if (finalExitCode === 0) {
        process.stdout.write('[cohavero] Stopped cleanly.\n');
      } else {
        process.stderr.write('[cohavero] Stopped with warnings or forced termination.\n');
      }
      try {
        if (process.connected) process.disconnect();
      } catch {}
      process.exit(finalExitCode);
    })();
    return shutdownPromise;
  }

  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('message', (msg) => {
    if (msg === 'cohavero:shutdown') void shutdown('IPC shutdown', 0);
  });

  // Start manager (detached on POSIX so terminal Ctrl+C SIGINT goes only to the launcher coordinator)
  managerChild = spawn(process.execPath, ['--import', tsxLoaderUrl, path.join(REPO_ROOT, 'src', 'manager.ts')], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  wireChildLogs(managerChild, 'manager', (obj) => {
    if (obj?.service === 'manager' && typeof obj.managerEpoch === 'string') {
      managerEpoch = obj.managerEpoch;
    }
  });
  managerChild.once('exit', (code, signal) => {
    managerExitInfo = {code, signal, unexpected: !managerShutdownRequested, at: Date.now()};
    if (!shuttingDown) {
      process.stderr.write(`[cohavero] Manager exited unexpectedly (code=${code}, signal=${signal}).\n`);
      void shutdown('manager exited', 1);
    } else if (managerExitInfo.unexpected) {
      process.stderr.write(`[cohavero] Manager exited unexpectedly during shutdown (code=${code}, signal=${signal}).\n`);
    }
  });

  // Wait for exact launched manager PID + epoch readiness
  const mgrDeadline = Date.now() + 30_000;
  let mgrReady = false;
  while (Date.now() < mgrDeadline && !shuttingDown) {
    if (managerChild.exitCode !== null || managerChild.signalCode !== null) {
      throw new Error(`Manager exited before becoming ready (code=${managerChild.exitCode}).`);
    }
    try {
      const h = await requestJson(`http://127.0.0.1:${managerPort}/api/health`, {timeoutMs: 1500});
      const hdrEpoch = h.headers.get('x-manager-epoch') || '';
      if (h.status === 200 && h.data?.ok === true && h.data?.pid === managerChild.pid && hdrEpoch) {
        if (!managerEpoch) managerEpoch = hdrEpoch;
        if (hdrEpoch === managerEpoch) {
          mgrReady = true;
          break;
        }
      }
    } catch {}
    await sleep(200);
  }
  if (!mgrReady) {
    await shutdown('manager readiness timeout', 1);
    throw new Error(`Timed out waiting for manager (PID ${managerChild.pid}) on 127.0.0.1:${managerPort}`);
  }

  // Start web (detached on POSIX so terminal Ctrl+C SIGINT goes only to the launcher coordinator)
  const terminalArgs = opts.terminalPane === undefined ? [] : ['--terminal-pane', opts.terminalPane];
  webChild = spawn(process.execPath, ['--import', tsxLoaderUrl, path.join(REPO_ROOT, 'src', 'web.ts'), ...terminalArgs], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  wireChildLogs(webChild, 'web');
  webChild.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'cohavero:web-ready' && msg.pid === webChild.pid) {
      if (opts.terminalPane !== undefined && msg.terminalCode) {
        console.log(`Live terminal %${opts.terminalPane} access code (private for this run): ${msg.terminalCode}`);
      }
      webIpcReady = true;
    } else if (msg.type === 'cohavero:shutdown-ack' && msg.pid === webChild.pid) {
      pendingWebAckResolve?.(msg);
    }
  });
  webChild.once('exit', (code, signal) => {
    webExitInfo = {code, signal, unexpected: !webShutdownRequested, at: Date.now()};
    pendingWebAckResolve?.(null);
    if (!shuttingDown) {
      process.stderr.write(`[cohavero] Web exited unexpectedly (code=${code}, signal=${signal}).\n`);
      void shutdown('web exited', 1);
    }
  });

  // Wait for exact launched web IPC ready + verified HTTP/HTTPS internal health + proxied manager PID/epoch/UI version
  const webDeadline = Date.now() + 20_000;
  let webReady = false;
  while (Date.now() < webDeadline && !shuttingDown) {
    if (webChild.exitCode !== null || webChild.signalCode !== null) {
      await shutdown('web startup exit', 1);
      throw new Error(`Web exited before becoming ready (code=${webChild.exitCode}).`);
    }
    if (webIpcReady) {
      try {
        const ih = await requestJson(`${scheme}://${webConnectHost}:${webPort}/internal/health`, {
          timeoutMs: 1500,
          tlsProbe,
        });
        if (ih.status !== 200 || ih.data?.pid !== webChild.pid || ih.data?.service !== 'web') {
          await sleep(200);
          continue;
        }
        const ph = await requestJson(`${scheme}://${webConnectHost}:${webPort}/api/health`, {
          timeoutMs: 1500,
          tlsProbe,
        });
        const phEpoch = ph.headers.get('x-manager-epoch') || '';
        const uiVer = ph.headers.get('x-web-ui-version') || '';
        if (
          ph.status === 200 &&
          ph.data?.ok === true &&
          ph.data?.pid === managerChild.pid &&
          phEpoch === managerEpoch &&
          uiVer
        ) {
          webReady = true;
          break;
        }
      } catch {}
    }
    await sleep(200);
  }
  if (!webReady) {
    await shutdown('web readiness timeout', 1);
    throw new Error(`Timed out waiting for web (PID ${webChild.pid}) on ${scheme}://${webConnectHost}:${webPort}`);
  }

  const readyPayload = {
    service: 'cohavero',
    ready: true,
    url: `${scheme}://${webConnectHost}:${webPort}`,
    instanceDir,
    config: realConfig,
    managerPid: managerChild.pid,
    webPid: webChild.pid,
    managerEpoch,
  };
  console.log(JSON.stringify(readyPayload));
  console.log(`Cohavero is ready at ${readyPayload.url} (instance: ${instanceDir}). Press Ctrl+C to stop.`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
