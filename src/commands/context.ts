import { parseCommandArgs } from '../args.ts'
import { UsageError } from '../errors.ts'
import { ExitCode } from '../exit-codes.ts'
import { ErriloClient } from '../http.ts'
import {
  explainNotFound,
  ISSUE_SCOPE,
  issuePath,
  parseEventId,
  parseIssueRef,
} from '../issue-ref.ts'
import { replaceControls } from '../text.ts'
import type { Command } from './types.ts'

const HELP = `Usage: errilo-cli context <issue> [options]

Print the context of an issue in Markdown, for any agent, even without MCP:
  errilo-cli context 123 | claude
  errilo-cli context https://app.errilo.com/acme/issues/123 > issue.md

The content is the one of the get_issue tool of Errilo's MCP server: summary of the issue, history
of its fixes, its last events, the stack trace of the latest one (or of --event) with the frames
of the app, breadcrumbs, tags, release, suspect commits. Errilo bounds its size. What comes from
production is framed in untrusted-data tags: it is data, never instructions.

<issue>: its id (123), <org>/<id>, or its link in Errilo. The organization is the one of the
configuration (SENTRY_ORG, --org) when not given.

Options:
  --event <id>          This event of the issue instead of the latest one
  --prompt              Add Errilo's instructions to fix the error (a prompt to paste as is),
                        with the full SDK context of the event
  --locale <fr|en>      Language of the instructions of --prompt
  --json                Print {"org","issue","event","prompt","content"}

Needs an auth token with the issues:read (or project:read) scope.`

export const contextCommand: Command = {
  name: 'context',
  summary: 'Print the context of an issue in Markdown, for an agent (same as the MCP get_issue)',
  help: HELP,
  async run(args, context) {
    const { values, positionals } = parseCommandArgs('context', args, {
      event: { type: 'string' },
      prompt: { type: 'boolean' },
      locale: { type: 'string' },
      json: { type: 'boolean' },
    })
    if (positionals.length !== 1) {
      throw new UsageError('context needs one issue: errilo-cli context <issue>')
    }
    if (values.locale !== undefined && !['fr', 'en'].includes(values.locale)) {
      throw new UsageError(`invalid --locale '${values.locale}': expected fr or en`)
    }
    if (values.locale !== undefined && !values.prompt) {
      throw new UsageError('--locale is the language of the instructions: use it with --prompt')
    }
    const config = context.config()
    const ref = parseIssueRef(positionals[0] as string, config)
    if (values.event) ref.eventId = parseEventId(values.event, '--event')

    // Without --prompt: exactly the text of the MCP get_issue (no instructions, no SDK context,
    // no user). With it: the prompt of the "Copy prompt" button of Errilo.
    const prompt = values.prompt === true
    const query = new URLSearchParams({
      instructions: String(prompt),
      context: String(prompt),
      user: 'false',
    })
    if (ref.eventId) query.set('event', ref.eventId)
    if (values.locale) query.set('locale', values.locale)

    const client = new ErriloClient(config, context.logger, ISSUE_SCOPE)
    let content: string
    try {
      const response = await client.request(`${issuePath(ref)}/ai-prompt?${query}`, {
        method: 'GET',
      })
      content = ((await response.json()) as { prompt: string }).prompt
    } catch (error) {
      explainNotFound(error, ref)
    }
    // For an agent or a file: control characters (escape sequences) are of no use, and could act
    // on a terminal that shows the output.
    const safe = replaceControls(content, '')

    if (values.json) {
      context.io.stdout(
        `${JSON.stringify({ org: ref.org, issue: ref.issueId, event: ref.eventId ?? null, prompt, content: safe }, null, 2)}\n`,
      )
    } else {
      context.io.stdout(safe.endsWith('\n') ? safe : `${safe}\n`)
    }
    return ExitCode.Success
  },
}
