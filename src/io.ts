/** Where the CLI writes. Injected so that tests can capture the output. */
export interface Io {
  stdout(text: string): void
  stderr(text: string): void
}

export const processIo: Io = {
  stdout: (text) => {
    process.stdout.write(text)
  },
  stderr: (text) => {
    process.stderr.write(text)
  },
}
