# claude-persistent

A Claude Code plugin marketplace (`vainkop`) with two plugins that do the same job in two ways.

Both keep a session working toward a goal until a check script passes, a deadline passes, or a limit is reached. The goal lives in files, so you can change it while the run is going. The built-in `/goal` takes a fixed condition that a small model judges from the transcript. These run a command to decide, know what time it is, and re-read the goal as they go.

| Plugin | What it is | Command | Pick it when |
|---|---|---|---|
| [`persist`](plugins/persist/README.md) | A skill with a shell Stop hook | `/persist:persist` | Mods do not load for you (an older Claude Code, or your organization stops them), or you run one-shot `claude -p` jobs. Needs `jq`. |
| [`persist-mod`](plugins/persist-mod/README.md) | A [mod](https://code.claude.com/docs/en/plugins/mods/overview.md): code that runs inside Claude Code | `/do` | You work in an interactive session and want commands that answer at once, a status line and a pane. Needs Claude Code 2.1.287 or later. |

Each plugin's README has the details: how it decides, what it writes, its limits and what was tested.

## Read this before you use either

Both run a shell script that Claude wrote, and they do not ask you first.

When you start a goal, Claude writes `check.sh`. The plugin then runs that script every time Claude finishes a turn, with your user's rights and with no permission prompt. Read `check.sh` before you leave a run alone, and use the plugins only in a project and a permission setup where that is acceptable.

## Install

```
claude plugin marketplace add vainkop/claude-persistent
claude plugin install persist-mod@vainkop
```

or, for the skill:

```
claude plugin install persist@vainkop
```

You can install both. They keep state in the same `<project>/.persist/` folder, and a goal belongs to the plugin that started it.

## Tests

```
bash tests/run.sh
claude plugin test plugins/persist-mod
```

The first is the skill's suite, the second the mod's.

## License

MIT. See `LICENSE`.
