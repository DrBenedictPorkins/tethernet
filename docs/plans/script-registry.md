# Proposal: run named scripts from tethernet-scripts

Status: proposal only, nothing built. Written 2026-11-12. Every item below changes a tool
surface and needs approval.

## Problem

Site scripts now live in `../tethernet-scripts`, one directory per hostname. Running one
means passing its absolute path to `execute_script({ file })`, and knowing what exists means
reading the directory. Neither scales past a handful of scripts.

## Scope

MCP server only. No extension change: `run_script` builds an ordinary code string through
the same path as `execute_script({ file, args, outFile })`. Tethernet stays generic; it reads
a directory it is pointed at and knows nothing about any site.

## Configuration

- `TETHERNET_SCRIPTS_DIR`: absolute path to the scripts repo, read at server start.
- Unset: both tools return one error saying the variable is not set. No default path is
  guessed, so a server on another machine never picks up a stray directory.
- Set in the MCP server entry in `~/.claude.json` (`env` block). It is a path, not a secret.

## Tools

### `list_scripts`

| Param | Type | Notes |
|---|---|---|
| `domain` | string, optional | Hostname, `www.` stripped. Omitted: every site. |
| `tabId` | number, optional | Use this tab's hostname as `domain`. |

Returns, per script: `domain`, `name`, `description`, `args`, `returns`, `world`, `output`.
Only the header comment is read and returned; script bodies never enter the conversation.

### `run_script`

| Param | Type | Notes |
|---|---|---|
| `name` | string, required | `<name>` (domain from the tab) or `<domain>/<name>`. |
| `tabId` | number, required | Tab to run in. |
| `args` | object, optional | Passed to the function. |
| `outFile` | string, optional | Absolute path. Same behaviour as `execute_script`. |
| `world` | enum, optional | Overrides the header's `@world`. |

Behaviour:

1. Resolve `name` to `<dir>/<domain>/<name>.js`, or to the file whose `@name` matches.
2. Refuse when the tab's hostname does not match the script's domain. A ChatGPT script run
   against another site would send that site's session to the wrong endpoints. Override:
   none proposed.
3. If the header says `@output file` and no `outFile` is given, refuse with a message to pass
   one, rather than pushing a large result into the conversation.
4. Hand off to the `execute_script` file path: same wrapping, syntax check, world default
   from `@world`, error reporting.

## Header parsing

- The first `/** ... */` block in the file. Tags: `@name`, `@description`, `@args`,
  `@returns`, `@world`, `@output`, each one line.
- `@args` and `@returns` are returned as text, not validated. Validating against a schema
  is a later decision.
- A file with no header is listed with `name` from the file name and every other field empty,
  so a missing header is visible rather than hidden.

## Path safety

- `domain` and `name` must match `^[a-z0-9.-]+$` and `^[a-z0-9_-]+$`. Anything else is
  refused before touching the filesystem, so `../` cannot escape the directory.
- Only `.js` files directly inside a domain directory are scripts. Subdirectories and other
  extensions are ignored.

## Site notes

`site:<domain>.scripts` keeps working unchanged. Proposed later step, not part of this
change: allow an autorun entry to name a registry script instead of holding code.

## Tests (`handlers.test.ts`)

- Unset variable: both tools error.
- `list_scripts` reads headers from a temp directory; a body marker never appears in output.
- `run_script` resolves by file name and by `@name`; refuses a domain mismatch, `@output file`
  without `outFile`, and names with `/`, `..` or uppercase.
- `run_script` sends the same script string `execute_script({ file })` would.

## LOE

About half a day including tests and a live run of `find` and `fetch-chat` by name.
