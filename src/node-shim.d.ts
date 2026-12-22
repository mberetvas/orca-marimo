// The Orca typings (.orca/types) ship no Node typings, and the worker is trusted code that uses
// Node directly (it runs on plain Node with the node:* built-ins). This declares only the Node
// surface the worker uses, so `tsc -p .` passes without @types/node. Extend it when the worker needs more.
declare module 'node:child_process' {
  export interface ExecFileError extends Error {
    code?: number | string
    killed?: boolean
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: { cwd?: string; timeout?: number; maxBuffer?: number; encoding: 'utf8' },
    callback: (error: ExecFileError | null, stdout: string, stderr: string) => void
  ): unknown
}
declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function writeFile(
    path: string,
    data: string,
    options: { encoding: 'utf8'; mode?: number; flag?: string }
  ): Promise<void>
  export function access(path: string): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
  export function stat(path: string): Promise<{ mode: number }>
  export function mkdir(path: string, options?: { recursive: boolean; mode?: number }): Promise<unknown>
  export function realpath(path: string): Promise<string>
  export function lstat(path: string): Promise<{ isSymbolicLink(): boolean }>
  export function symlink(target: string, path: string): Promise<void>
  export const constants: { COPYFILE_EXCL: number }
  export function copyFile(src: string, dest: string, mode?: number): Promise<void>
  export function rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>
  export function readdir(
    path: string,
    options: { withFileTypes: true }
  ): Promise<{ name: string; isDirectory(): boolean }[]>
  export function open(
    path: string,
    flags: string
  ): Promise<{
    read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number
    ): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }>
}
declare module 'node:net' {
  export function createServer(): {
    once(event: 'error', listener: (error: { code?: string }) => void): unknown
    listen(options: { port: number; host: string; ipv6Only?: boolean }, listener: () => void): unknown
    close(callback: () => void): unknown
  }
}
declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}
declare module 'node:path' {
  export function join(...parts: string[]): string
}
declare module 'node:crypto' {
  export function randomBytes(size: number): { toString(encoding: 'hex'): string }
  export function createHash(algorithm: 'sha256'): {
    update(data: string, encoding: 'utf8'): { digest(encoding: 'hex'): string }
  }
}
declare module 'node:url' {
  export function fileURLToPath(url: URL): string
}
declare const process: {
  env: Record<string, string | undefined>
  execPath: string
  platform: string
}
declare const Buffer: {
  alloc(size: number): { subarray(start: number, end: number): { toString(encoding: 'utf8'): string } } & Uint8Array
}
