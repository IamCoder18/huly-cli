import { C } from './format.js'

export const ExitCode = {
  Ok: 0,
  Generic: 1,
  NotFound: 2,
  Auth: 3,
  Validation: 4,
  RateLimited: 5,
  Conflict: 6,
  Server: 7,
  Ambiguous: 8,
} as const

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode]

export class CliError extends Error {
  constructor(
    public readonly code: ExitCodeValue,
    message: string,
    public readonly hint?: string,
  ) {
    super(message)
    this.name = 'CliError'
  }
}

const codeHints: Record<number, string> = {
  401: 'hint: authentication required — run `huly login` or set HULY_TOKEN',
  403: 'hint: insufficient permissions for this workspace',
  404: 'hint: check the ref or run `huly <resource> list`',
  409: 'hint: resource already exists or has been modified',
  429: 'hint: rate-limited; retries exhausted',
}

/**
 * Huly platform status codes → CLI exit codes.
 *
 * The platform reports failures as `platform:status:*` string codes, not
 * HTTP numbers. `AccountNotFound` in particular is what the account service
 * returns for a wrong password or an unknown account, so it is an Auth
 * failure, not a generic error — mapping it to `1` made credential problems
 * indistinguishable from real crashes in shell scripts.
 */
const PLATFORM_STATUS_EXIT: Record<string, { exit: ExitCodeValue; hint?: string }> = {
  'platform:status:AccountNotFound': {
    exit: ExitCode.Auth,
    hint: codeHints[401],
  },
  'platform:status:AccountNotConfirmed': {
    exit: ExitCode.Auth,
    hint: codeHints[401],
  },
  'platform:status:AccountAlreadyExists': {
    exit: ExitCode.Conflict,
    hint: 'hint: an account with this email already exists',
  },
  'platform:status:Unauthorized': { exit: ExitCode.Auth, hint: codeHints[401] },
  'platform:status:Forbidden': { exit: ExitCode.Auth, hint: codeHints[403] },
  'platform:status:WorkspaceNotFound': {
    exit: ExitCode.NotFound,
    hint: 'hint: check the ref or run `huly workspace list`',
  },
  'platform:status:NotFound': {
    exit: ExitCode.NotFound,
    hint: 'hint: check the ref or run `huly <resource> list`',
  },
  'platform:status:PersonNotFound': {
    exit: ExitCode.NotFound,
    hint: 'hint: check the ref or run `huly <resource> list`',
  },
  'platform:status:WorkspaceLimitReached': {
    exit: ExitCode.Validation,
    hint: 'hint: this account has reached its workspace limit',
  },
  'platform:status:BadRequest': { exit: ExitCode.Validation },
  'platform:status:ExpiredLink': {
    exit: ExitCode.NotFound,
    hint: 'hint: this invite link has expired',
  },
  // OTP attempt limiting (added server-side in s0.7.445): too many failed
  // one-time-code attempts locks further OTP use until the window resets.
  // Surface as rate-limit (5), not Generic, so scripts can back off.
  'platform:status:OtpLocked': {
    exit: ExitCode.RateLimited,
    hint: 'hint: too many OTP attempts — wait before requesting a new code',
  },
}

function printError(code: number, msg: string, hint?: string): void {
  const head = C.fail(`error [${code}]`) + C.muted('  ') + C.emphasis(msg)
  console.error(head)
  if (hint) console.error(C.muted('  ' + hint))
}

export function handleError(err: unknown): never {
  if (err instanceof CliError) {
    printError(err.code, err.message, err.hint)
    process.exit(err.code)
  }

  const anyErr = err as {
    code?: number | string
    message?: string
    cause?: unknown
    status?: { code?: string; severity?: string }
  }
  const msg = anyErr?.message ?? String(err)

  // Huly's SDK raises `PlatformError`, which carries a *string* status code
  // (`platform:status:AccountNotFound`) rather than a numeric HTTP status.
  // None of the PLATFORM_*/numeric branches below matched those, so every
  // credential failure exited 1 (Generic) instead of 3 (Auth) — e.g. a wrong
  // password surfaced `AccountNotFound` and exited 1, defeating the
  // `case $? in 3) huly login` pattern the docs recommend. Map the platform
  // status codes onto the documented exit-code table.
  const platformCode = anyErr?.status?.code
  if (platformCode !== undefined) {
    const mapped = PLATFORM_STATUS_EXIT[platformCode]
    if (mapped !== undefined) {
      printError(mapped.exit, msg, mapped.hint)
      process.exit(mapped.exit)
    }
  }
  // Some errors only surface the status inside the message text
  // ("ERROR: platform:status:AccountNotFound {}"), so match that too.
  const inMessage = Object.entries(PLATFORM_STATUS_EXIT).find(([code]) => msg.includes(code))
  if (inMessage !== undefined) {
    printError(inMessage[1].exit, msg, inMessage[1].hint)
    process.exit(inMessage[1].exit)
  }

  // The newer account client surfaces non-JSON gateway responses (502/503/
  // 504 from a proxy in front of the accounts service) as a plain
  // `Failed to fetch: <status> <statusText>` Error instead of a structured
  // PlatformError. That is a server/gateway failure, not a CLI bug.
  if (/^Failed to fetch:\s*\d{3}\b/.test(msg)) {
    printError(ExitCode.Server, msg, 'hint: the server or its gateway returned a non-JSON error response')
    process.exit(ExitCode.Server)
  }

  if (anyErr?.code === 'PLATFORM_ALREADY_EXISTS' || /already exists/i.test(msg)) {
    printError(ExitCode.Conflict, msg, 'hint: resource already exists')
    process.exit(ExitCode.Conflict)
  }
  if (anyErr?.code === 'PLATFORM_NOT_FOUND' || /not found/i.test(msg)) {
    printError(ExitCode.NotFound, msg, 'hint: check the ref or run `huly <resource> list`')
    process.exit(ExitCode.NotFound)
  }
  if (anyErr?.code === 'PLATFORM_UNAUTHORIZED' || anyErr?.code === 401) {
    printError(ExitCode.Auth, msg, codeHints[401])
    process.exit(ExitCode.Auth)
  }
  if (anyErr?.code === 'PLATFORM_FORBIDDEN' || anyErr?.code === 403) {
    printError(ExitCode.Auth, msg, codeHints[403])
    process.exit(ExitCode.Auth)
  }
  if (anyErr?.code === 'PLATFORM_RATE_LIMITED' || anyErr?.code === 429) {
    printError(ExitCode.RateLimited, msg, codeHints[429])
    process.exit(ExitCode.RateLimited)
  }
  if (anyErr?.code === 'PLATFORM_VALIDATION' || anyErr?.code === 400) {
    printError(ExitCode.Validation, msg)
    process.exit(ExitCode.Validation)
  }
  if (typeof anyErr?.code === 'number' && anyErr.code >= 500) {
    printError(ExitCode.Server, msg)
    process.exit(ExitCode.Server)
  }

  printError(ExitCode.Generic, msg, typeof anyErr?.code === 'number' ? codeHints[anyErr.code] : undefined)
  process.exit(ExitCode.Generic)
}

export function retry<T>(
  fn: () => Promise<T>,
  opts: { maxAttempts?: number; shouldRetry?: (err: unknown) => boolean } = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3
  const shouldRetry =
    opts.shouldRetry ??
    ((err: unknown) => {
      const c = (err as { code?: number | string })?.code
      return c === 429 || c === 'PLATFORM_RATE_LIMITED'
    })

  return (async () => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fn()
      } catch (err) {
        lastErr = err
        if (attempt < maxAttempts && shouldRetry(err)) {
          const delay = 500 * attempt * attempt
          await new Promise((r) => setTimeout(r, delay))
          continue
        }
        throw err
      }
    }
    throw lastErr
  })()
}
