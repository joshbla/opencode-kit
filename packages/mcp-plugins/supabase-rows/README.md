# Supabase rows

## Behavior

In Code Mode, `tools.supabase.execute_sql` returns `{ result: "<prose>" }`: fixed text warning that the content is untrusted, then the rows as a JSON array between `<untrusted-data-<uuid>>` and `</untrusted-data-<uuid>>` lines, then a closing reminder. Errors such as a missing relation are thrown into the script rather than returned. Without a helper, every script extracts the JSON with its own regex.

`tools.supabase_rows.parse({ result })` takes that unmodified return value and gives the script an array of row objects:

```js
const rows = await tools.supabase_rows.parse({ result: await tools.supabase.execute_sql({ project_id, query: "select id, name from items limit 20" }) })
```

It accepts only the exact recorded envelope: one `result` key holding a string, the fixed prose, one UUID boundary tag used in all four places, and a JSON array of objects between the boundaries. Anything else throws `unrecognised execute_sql result (...)`, naming what failed, and parses nothing, so a change in Supabase's format shows up immediately. A row whose content imitates the closing boundary stays inside the data, because the envelope is matched from both ends.

The plugin adds no access of its own. It never calls Supabase, reads no token and receives only what the script passes in; which projects a script can query is still decided by the Supabase MCP and its permissions. The rows remain untrusted database content, and the tool description says so.

## Gotchas the description carries

- **Only the last statement's result comes back.** `select a; select b` returns `b`'s rows alone, so a multi-statement precheck can report a false all-clear. Run each check as its own call, or combine them into one `SELECT` with `UNION ALL`, subqueries or `json_build_object`.
- **Results enter the conversation.** Select only the needed columns, use `LIMIT` or aggregate in SQL, and return only what is needed from the script.

## Files

- `./supabase-rows.ts`: envelope parser and plugin.
- `npm test` and `npm run typecheck`: public repository tests and TypeScript checks for the package.
- An end-to-end check should run a disposable V2 server with a mock model and confirm that a Code Mode script receives an array, that refusals throw into the script, that `search` finds the tool and that it never reaches the provider tool list directly. It needs no Supabase connection or credentials. Repeat it after OpenCode updates, since whether a script receives an array depends on how the app hands tool output to Code Mode.
