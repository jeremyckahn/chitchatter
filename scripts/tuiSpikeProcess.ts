import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const outputTimeout = 30_000

/** A Node process whose terminal a test can read from and type into. */
export interface TerminalProcess {
  /** Resolves once the process has printed `text`, or rejects on a timeout. */
  waitForOutput: (text: string) => Promise<void>
  /** Types a line and presses enter. */
  type: (line: string) => void
  /** Kills the process and resolves once it is gone. */
  stop: () => Promise<void>
}

/** Runs Node from the project root with `args`. */
export const startNodeProcess = (
  args: string[],
  env: Record<string, string> = {}
): TerminalProcess => {
  const child = spawn(process.execPath, args, {
    cwd: projectRoot,
    env: { ...process.env, ...env },
    stdio: 'pipe',
  })
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve())
  })

  let output = ''
  const collect = (chunk: Buffer) => {
    output += chunk.toString()
  }

  child.stdout.on('data', collect)
  child.stderr.on('data', collect)

  return {
    waitForOutput: async text => {
      const deadline = Date.now() + outputTimeout

      while (!output.includes(text)) {
        if (Date.now() > deadline || child.exitCode !== null) {
          throw new Error(`Never printed "${text}". Output was:\n${output}`)
        }

        await new Promise(resolve => setTimeout(resolve, 50))
      }
    },
    type: line => {
      child.stdin.write(`${line}\n`)
    },
    stop: () => {
      child.kill('SIGKILL')

      return exited
    },
  }
}

/** Runs the terminal client in a room, meeting its peers on a local tracker. */
export const startTuiSpike = ({
  roomId,
  trackerUrl,
  username,
  url,
}: {
  roomId: string
  trackerUrl: string
  username: string
  /** The web app instance to meet browser tabs from. */
  url?: string
}): TerminalProcess =>
  startNodeProcess(
    [
      '--import',
      'tsx',
      'scripts/tui-spike.ts',
      roomId,
      ...(url ? ['--url', url] : []),
    ],
    {
      CHITCHATTER_TRACKER_URL: trackerUrl,
      CHITCHATTER_USERNAME: username,
      // Every peer is on this machine, and waiting on a STUN server that a
      // sandboxed network blocks would take longer than the test does.
      CHITCHATTER_STUN_URLS: '',
    }
  )
