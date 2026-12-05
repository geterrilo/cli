#!/usr/bin/env node
// Launcher of the npm package @errilo/cli: runs the errilo-cli binary of this platform, installed
// by npm as an optional dependency (@errilo/cli-<platform>). The binary needs neither Node.js nor
// Bun; this launcher only exists because npm installs JavaScript entry points.
'use strict'

const { chmodSync } = require('node:fs')
const { spawnSync } = require('node:child_process')

const TARGETS = {
  'linux x64': 'linux-x64',
  'linux arm64': 'linux-arm64',
  'darwin x64': 'darwin-x64',
  'darwin arm64': 'darwin-arm64',
  'win32 x64': 'windows-x64',
}

/** Linux with musl (Alpine): the binaries are built for glibc. */
function isMusl() {
  if (process.platform !== 'linux') return false
  try {
    return !process.report.getReport().header.glibcVersionRuntime
  } catch {
    return false
  }
}

function binaryPath() {
  if (isMusl()) {
    console.error(
      'errilo-cli: no binary for Linux with musl (Alpine) yet: use a glibc-based image ' +
        '(Debian, Ubuntu). See https://github.com/geterrilo/cli.',
    )
    process.exit(1)
  }
  const target = TARGETS[`${process.platform} ${process.arch}`]
  if (!target) {
    console.error(
      `errilo-cli: no binary for ${process.platform} ${process.arch}. ` +
        'See https://github.com/geterrilo/cli for the supported platforms.',
    )
    process.exit(1)
  }
  const file = target.startsWith('windows') ? 'errilo-cli.exe' : 'errilo-cli'
  try {
    return require.resolve(`@errilo/cli-${target}/bin/${file}`)
  } catch {
    console.error(
      `errilo-cli: the package @errilo/cli-${target} is not installed. It is an optional ` +
        'dependency of @errilo/cli: reinstall without --no-optional / --omit=optional.',
    )
    process.exit(1)
  }
}

const binary = binaryPath()
if (process.platform !== 'win32') {
  try {
    chmodSync(binary, 0o755)
  } catch {
    // Read-only install: the binary keeps the mode it was packed with.
  }
}
const result = spawnSync(binary, process.argv.slice(2), { stdio: 'inherit' })
if (result.error) {
  console.error(`errilo-cli: cannot run ${binary}: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status === null ? 1 : result.status)
