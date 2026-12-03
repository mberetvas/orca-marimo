import { execFile } from 'node:child_process'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs read-only commands. Never throws on a non-zero exit; a missing binary is code 127. */
export interface Runner {
  run(cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }): Promise<RunResult>
}

const MAX_BUFFER = 16 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000

export const nodeRunner: Runner = {
  run(cmd, args, opts) {
    return new Promise((resolve) => {
      execFile(
        cmd,
        args,
        {
          cwd: opts?.cwd,
          timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBuffer: MAX_BUFFER,
          encoding: 'utf8'
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout, stderr })
          const e = err
          if (e.code === 'ENOENT') {
            return resolve({ code: 127, stdout: '', stderr: `${cmd}: command not found` })
          }
          if (e.killed) {
            return resolve({ code: 124, stdout, stderr: `${stderr}${cmd}: timed out`.trimStart() })
          }
          resolve({ code: typeof e.code === 'number' ? e.code : 1, stdout, stderr })
        }
      )
    })
  }
}
