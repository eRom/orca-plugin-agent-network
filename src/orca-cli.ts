// Appelle le CLI `orca` depuis le worker : un processus par appel, sans shell, avec délai et taille de sortie bornés.
import { execFile } from 'node:child_process'
import { posix, win32 } from 'node:path'

/** Rend le champ `result` du JSON du CLI, ou lève `OrcaCliError`. */
export type OrcaRunner = (args: readonly string[]) => Promise<unknown>

/** `code` vaut `timeout`, `spawn_failed`, `bad_json`, ou le `error.code` renvoyé par le CLI. */
export class OrcaCliError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
  }
}

const MAX_BUFFER_BYTES = 4 * 1024 * 1024

/**
 * Le binaire embarqué dans l'application.
 * macOS : dans un worker de plugin, `execPath` est souvent un processus auxiliaire d'Electron, rangé dans un `.app` imbriqué
 * (`Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper`) : on prend le `.app` le plus extérieur, et
 * `orca` du PATH si on ne le trouve pas.
 * Windows : le worker tourne sous `Orca.exe`, qui porte le CLI à côté de lui (`resources\bin\orca.exe`), et on prend ce
 * chemin même s'il manque. Le nom nu y est un piège : Windows cherche un exécutable dans le dossier courant avant le PATH,
 * et Orca démarre dans son dossier d'installation, où `orca` désigne `Orca.exe`, l'application elle-même, qui ne répond
 * jamais en JSON. Sans le CLI, l'appel échoue donc en `spawn_failed`, qui nomme le fichier absent.
 * `platform` est passé par l'appelant, et les chemins sont calculés avec `posix` ou `win32` : le résultat ne dépend pas du
 * système qui exécute les tests.
 */
export function resolveOrcaBinary(execPath: string, exists: (path: string) => boolean, platform: string): string {
  if (platform === 'win32') return win32.join(win32.dirname(execPath), 'resources', 'bin', 'orca.exe')
  const parts = execPath.split('/')
  const outermost = parts.findIndex((part) => part.endsWith('.app'))
  if (outermost === -1) return 'orca'
  const bundled = posix.join(parts.slice(0, outermost + 1).join('/'), 'Contents', 'Resources', 'bin', 'orca')
  return exists(bundled) ? bundled : 'orca'
}

type ExecFailure = Error & { code?: string | number; killed?: boolean; signal?: string | null }

function parseEnvelope(stdout: string): { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } } | null {
  try {
    const parsed: unknown = JSON.parse(stdout)
    return parsed !== null && typeof parsed === 'object' ? (parsed as { ok?: boolean }) : null
  } catch {
    return null
  }
}

export function createOrcaRunner(binary: string, timeoutMs = 10_000): OrcaRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      // SIGKILL : un SIGTERM peut être intercepté, le délai ne serait alors pas une borne dure.
      execFile(binary, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8' }, (failure, stdout, stderr) => {
        const execError = failure as ExecFailure | null
        if (execError?.killed) {
          reject(new OrcaCliError('timeout', `orca did not answer within ${timeoutMs} ms`))
          return
        }
        if (execError && typeof execError.code === 'string') {
          // Échec avant ou pendant l'exécution (binaire absent, droits, sortie trop grosse) : aucune réponse exploitable.
          reject(new OrcaCliError('spawn_failed', execError.message))
          return
        }
        // Un code de sortie non nul porte souvent quand même l'enveloppe `{ ok: false, error }` sur stdout.
        const envelope = parseEnvelope(stdout)
        if (!envelope) {
          const detail = (stderr || stdout).trim().slice(0, 200)
          reject(new OrcaCliError('bad_json', `orca returned something other than JSON${detail ? `: ${detail}` : ''}`))
          return
        }
        if (envelope.ok === false) {
          reject(new OrcaCliError(envelope.error?.code ?? 'cli_error', envelope.error?.message ?? 'orca reported an error'))
          return
        }
        if (execError) {
          reject(new OrcaCliError('cli_error', execError.message))
          return
        }
        resolve(envelope.result)
      })
    })
}
