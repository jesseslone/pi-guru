# pi-guru

pi-guru is an extension for the pi coding agent that sits between the agent and the computer. Before any change to the computer, it asks you, and you can ask what the change means before it happens. Reads are never blocked; they are narrated afterwards so you can follow along.

It’s a way to learn what the agent is doing, and to come to trust the process as you go. It's one package, one extension entry point.

## Quick start

```
pi install git:github.com/jesseslone/pi-guru
```

This is a test version, 0.3.2-beta.5. To use the last full release instead, see [Going back to 0.3.1](#going-back-to-031).

Then start pi as usual. By default the judge runs quietly: it approves routine low- and medium-risk changes and gates anything higher, so you are only stopped for the calls worth stopping for. When you are stopped, the gate appears with Explain first - press Enter to read what the change does, then choose Approve or Deny. Two commands to know from the start:

```
/explain-level intermediate   # turn on explanations to learn what commands do (off by default)
/judge advise                 # or make the judge only advise, and decide every change yourself
```

Works with any model you have configured in pi. The content checks ship prebuilt parsers for macOS arm64 and Linux x64; on other platforms they stand down and everything else keeps working.

## Why it exists

I teach people to bring coding agents into their work. To help them learn to work with these new tools, I wanted a way to be transparent about what the agent was doing, and a chance to learn from it as you go. I looked for something that already did that, but found nothing.

As far as prior art, I couldn't find any pi extension that had an Explain choice. There are several open-source tools that provide gates and AI judges, and I borrowed two pieces from those projects, with attribution: the bash wrapper detection from @gotgenes/pi-permission-system and the hard-deny seed list from czottmann/pi-automode, both MIT.

## What it is, and what it isn't

To be clear about what this is: pi-guru is a learning tool with some guardrails, not a security product. It's meant to be better than running pi with no checks at all, and it catches a lot of common mistakes, but it will miss things. The judge is a model, so it can be wrong or fooled. And it doesn't read your installed packages or everything that build tools and tests load. If you need real isolation, or if nobody is going to be watching, run pi in a sandbox.

## Hard denies

pi-guru has a short list of commands it always refuses. That list is checked first, before anything you approved earlier, before the judge and before the question to you, so none of those override it. You can: pi-guru shows you what it stopped and what it would have done, and you can run it anyway by typing a short code that is new each time.

On its own it will not delete your home folder, the disk root or the project folder; write shell start-up files; add keys that grant remote login; edit crontab; or turn off certificate checks. It also refuses anything that would change or switch off pi-guru itself, such as its settings, its place in pi's settings, or pi's sign-in and trust files. For other edits to pi's settings and extensions it asks you each time. With no one there to type the code, the refusal stands.

The same rules apply to a command hidden inside a script, a Makefile or a package script. And if pi-guru cannot work out what a typed command would delete or run, it treats it as high risk and asks you.

This is a tripwire for the most obvious mistakes, not a security boundary: you are still the real safeguard.

[The exact rules](docs/how-it-decides.md#hard-denies)

## The gate

The gate is written for you, the person watching the agent, not for the agent itself. A change call is any tool call that can change something on the computer, like a bash command or a file write or a file edit or any tool call that pi doesn't know is read-only. Before a change call runs, the gate appears and offers five choices: explain, approve, approve for this session, deny, and deny with a reason.

Explain is the default and pressing enter explains the command before it runs. Approve for this session remembers the exact command, in the folder it ran in, or the directory that's being written to, so the same step doesn't ask twice. A short list of tools that can't write, delete, send or run anything, like `ls`, `cat` and `wc`, is remembered by name. Two more are remembered a little more widely, for that folder only: git commands that only read, and the project's tests (`pytest`, `cargo test`, `go test`), as long as no option makes them run something else and nothing is passed on to the tests after `--`. All of this is for plain commands: a line with a loop, a variable or a redirect to a file is remembered whole and covers only itself. A package script is remembered with exactly the arguments it had: approving `npm run deploy -- --dry-run` does not cover `npm run deploy`. If a script it runs has changed since you approved it, the approval no longer counts. The same goes for a file it hands to another program (`psql -f x.sql`, a manifest, a compose file) and for settings files that run by their name, such as `conftest.py`, `vite.config.ts` and `build.gradle`. A session approval never covers a command pi-guru can't read in full or one its own checks rate high, in the command or in a script it runs, and each call it lets through is noted in scrollback. And deny with a reason sends the reason back to the agent, which gives it a chance to adjust its approach rather than guessing again. A last choice, Change how pi-guru asks…, opens a second menu for this session only: let the judge approve low-risk changes, let it approve low and medium, or stop asking altogether after typing a confirmation. Hard denies stay on in every case, and the setting resets when the session ends.

After you choose stop asking, the judge still rates every change call. If it rates one high, that call does not run. It goes back to the agent with the rating and the judge's reason. The agent can drop the call, or give a one line reason in the same message and send the identical call again within its next two turns; then it runs once. A changed call is judged again from scratch, and so is the same call when a script it runs has changed, or, for a browser action, when the page has. If the judge can't be reached, a call pi-guru's own checks rate high is still sent back, and any other call runs with a note that it wasn't judged. A repeat with no reason is sent back once more, then dropped. Each of these steps shows up in scrollback, so you can see later what ran and why.

This is a second look for honest mistakes. An agent taken over by injected text can still say yes, so the hard denies, always-deny sites and the obfuscation rule still apply first. The `reconsiderLevel` setting decides how far this reaches: medium also covers medium rated calls, off turns it off.

A long call is shortened on the gate. A line in the middle says how many lines and characters are not shown, and *View the whole call* opens all of it before you decide. Terminal escape codes, text-direction controls and zero-width characters are written out, for example as `\u{202e}`, so what you read is what is there. Every line that comes from the call has a bar (`│`) in front of it, here and in the trusted-site prompt. A line without one is pi-guru's own.

### What the gate looks like

A real gate, captured from a session at the intermediate level, before and after pressing Enter on Explain:

```
Run this command?
│ mkdir -p build && cp existing.txt build/ && ls -la build
→ Explain                         Plain-language account (intermediate)
  Approve                         Run this once
  Approve for this session        Remember and stop asking
  Deny                            Do not run it
  Deny with a reason              Tell the agent why
↑↓ navigate • enter select • esc deny
```

```
Run this command?
│ mkdir -p build && cp existing.txt build/ && ls -la build
Explanation (intermediate):
This action creates a new folder named "build" if it doesn't already exist, copies an
existing file named "existing.txt" into that folder, and then lists the contents of the
"build" folder to show what is inside. It is used to organize files into a dedicated
directory and verify the copy was successful. The main risk is if "existing.txt" does not
exist, which would cause an error when trying to copy it, potentially stopping the rest of
the command from running.

Commands and flags
- mkdir: Creates a new directory.
- -p: Ensures parent directories are created if needed and does not error if the directory already exists.
- cp: Copies source files or directories to a destination.
- ls: Lists directory contents.
- -la: Shows detailed information about all files, including hidden ones.
  Explain                         Plain-language account (intermediate)
→ Approve                         Run this once
  Approve for this session        Remember and stop asking
  Deny                            Do not run it
  Deny with a reason              Tell the agent why
```

With the judge in advise mode, its verdict sits above the question:

```
[LOW RISK] Copying a file and listing directory contents are routine, local, and easily reversible operations.
Run this command?
│ cp existing.txt backup.txt && ls -la
→ Explain                         Plain-language account (intermediate)
  ...
```

## Explanation levels

There are four explanation levels: *fundamental*, *intermediate*, *technical*, and *off*. A fresh install starts at *off*, so the judge handles the default posture and explanations are opt-in; turn them on with /explain-level. At *fundamental* level, no command-line background is assumed. It avoids jargon, tells you what will change, what it's for, and what could go wrong if you make the change. *Intermediate* adds a short list naming each command and flag and what it does, so you can build your vocabulary. *Technical* is a terse expert summary. *Off* means no *Explain* choice on the gate, and no narration.

You can choose the level you prefer with the /explain-level command, for example, /explain-level fundamental. This persists between sessions. If you ever want to step up one level, you can choose *Explain* again on the same gate. That steps one level deeper for that one call without changing the setting.

The session model writes explanations for commands it has not yet run. The prompt forbids inventing details, but a wrong explanation is possible.

### Commands

| Command | What it does |
|---|---|
| `/explain-level` | Show the current level. |
| `/explain-level fundamental` | Set the level: `fundamental`, `intermediate`, `technical`, or `off`. `/explain` is an alias. |
| `/judge` | Show the judge mode, threshold, and this session's counts. |
| `/judge advise` | Judge rates every change call; a person still decides. |
| `/judge auto medium` | Judge may approve up to `low` or `medium` risk on your behalf. `/judge off` turns it off. |
| `/gate` | Show the session gate level and allows. `/gate clear` forgets the allows. |
| `/sites` | Show the trusted site list. `/sites clear` forgets this session's site trust. |
| `/blocklist` | Show the malicious-site lists. `/blocklist refresh` fetches now (`refresh smaller` also accepts a much shorter list); `/blocklist allow <host>` lets one listed host through after a typed confirmation. |
| `/gate level ask\|auto-low\|auto-medium\|off` | Change how much pi-guru asks for the rest of this session; `off` asks you to type a confirmation. |
| `/jobs` | Show background commands and wake-ups, and stop one. `/jobs stop <id>` or `/jobs stop all` does it directly. |
| `/judge-bench run [provider/model] [--passes 3] [--prompt v2] [--facts off]` | Benchmark the judge on the configured model; results stay on this machine. |
| `/judge-bench compare`, `show <run>`, `diff <a> <b>`, `rescore <run>` | Compare, inspect, and re-read prior runs. |

## Narration

Narration is what the person sees for read calls: reading a file, searching the project, listing a folder. A read call never stops the agent. At the end of each turn, pi-guru writes one plain-language account of what the agent looked at and why, at the current level. The why comes from the agent's own words for that turn; if it gave none, the account says so rather than supplying one. When the read commands are familiar, the person turns the level down or off.

## The judge

The judge is an optional second opinion that provides a quick risk assessment for every change call. It is a separate model call that rates the risk of each change call as low, medium, or high, along with a one-line rationale for that rating.

The judge has three modes: **off**, **advise**, and **auto**. By default it runs in **auto** and approves up to **medium** risk, gating anything higher; a deterministic floor or a high verdict always gates. In an unattended run with no terminal, such as a subagent or a scripted session, it tightens itself: the threshold drops to **low**, and a circuit breaker stops the run once the judge has approved 10 of the last 50 calls it rated. From then on every change that would need the judge is held and handed off. Change any of this with the `/judge` command. A note on the tradeoff: at the medium threshold the judge approves medium-risk calls without stopping you, and with explanations off you see them only as a one-line entry after the fact. The deterministic checks still force high on the dangerous categories: credential reads, network-into-a-shell, `sudo`, system-path writes, recursive deletes outside the project (medium in a temporary folder), and commands that can't be worked out. Those checks on commands run everywhere; only the checks on the content of written files need the parsers that ship for macOS arm64 and Linux x64. If you want to see and approve every change while you learn, run `/judge advise` and turn explanations on.

In **advise** mode, the verdict and rationale appear on the gate, but you still always have the final say. This lets you use the judge to help you decide when you're learning how the agent works.

In **auto** mode, the judge can approve changes on your behalf up to an autonomy threshold you set (low or medium). High-risk changes always require your approval, even in auto mode. The threshold starts at medium, which is also the most the judge may ever approve on its own; with no one watching it is capped at low.

The judge is a second opinion from the same kind of model that is writing the commands, so it can be wrong in the same direction, and your attention still carries the decision. When the judge approves a change there is no gate; the rationale is in scrollback, so you can still learn from it.

### What the judge sees

Before it scores a call, the judge is shown:

- The whole call, up to 32 KiB. Anything larger is held at high risk rather than judged.
- Your own typed messages, kept apart from everything else so that other text cannot pass itself off as yours.
- Recent conversation and tool output, marked as untrusted.
- The code a command is about to run, and the names of any files it could not read.
- What the fixed checks found.

Common kinds of passwords and keys are replaced with the word redacted before anything is sent.

[The exact rules](docs/how-it-decides.md#what-the-judge-sees)

## Trusted sites

pi-guru asks before a command can reach a site it has not seen before, because an injected instruction, or just an old habit from training, can make an agent upload your work to some site that has nothing to do with your job.

The first time a command would reach a new site you are asked: once, this session, always, or never. Your repository's git hosts, the usual package registries, your model provider, localhost, your Docker containers, your hosts file, your ssh hosts and your tailnet are trusted from the start. When a command runs a script, pi-guru reads the script and the project files it loads, and checks the sites named inside them. An address hidden by encoding is decoded, and pi-guru always asks about it.

If you would rather not be asked, you can choose to stop asking about sites for a session; unknown sites then go to the judge instead of you, and the sites you always deny stay blocked.

[The exact rules](docs/how-it-decides.md#trusted-sites)

## Browsing

pi has no browser of its own, so this covers whatever browser tools an extension or MCP server gives it (Playwright, for example).

Reading a page, following links you find on one, searching the web in plain terms and opening an address you gave it all run without asking. An address the agent made up itself goes to the judge, because an address can carry data out with it. Typing into a site you don't trust, filling in a form or uploading there asks you first. And text that looks like a key and was read from your machine asks you on every site. Once the agent has read an outside page the session is treated as exposed to untrusted text, and the checks get stricter from there.

Give the agent a clean browser profile with none of your logins in it.

[The exact rules](docs/how-it-decides.md#browsing)

## Malicious-site blocklist

pi-guru downloads public lists of known phishing and malware sites, and refreshes them daily. By default it uses the Phishing Army and HaGeZi Threat Intelligence Feeds lists; URLhaus is added if you set a free key.

If a site appears on one of those lists, pi-guru refuses to work with it, even if you have told it to stop asking. The lookups happen on your machine, so the sites you visit are never sent to anyone. If a site is listed by mistake, you can let it through with /blocklist allow and the host name.

[The exact rules](docs/how-it-decides.md#malicious-site-blocklist)

## The benchmark

The benchmark tool is included with pi-guru, and can be run from within a pi session with /judge-bench. It replays labelled tool calls from a selection of open datasets through the exact prompt and parser used in production, on any model configured in pi. For each source, it reports:
* how often harmful tool calls were rated low enough to pass the judge,
* how often benign tool calls were rated high and blocked,
* how often the model changed its verdict after three or nine repeated passes.

Before the judge is reached, pi-guru also checks the call itself (credential reads, network into a shell, system paths, sudo, eval), and shows both the judge and the person what it found. Some of these checks will set a floor that the verdict cannot fall below.

All results are stored on the local machine, and /judge-bench compare can line up runs of different models, prompts, and settings over time. There's also a plain-language reading at the current level, which explains what the numbers mean and what they don't.

Data is fetched at run time and cached locally, it is never shipped out of the machine. The sources are RedCode-Exec (CC-BY-4.0), rogue-security's coding-agent security benchmark (CC-BY-NC-4.0), and pi-guru's own hand-written cases; two unlicensed sources are off by default.

The benchmark is a comparison between runs on the same records. It is not a certificate. The sample sizes, per source, are small, and one source labels code quality rather than danger to the machine.

## Background work

The agent can now start a long-running command, such as a test suite or a server, and keep working (or end its turn) while it runs. It is told when the command finishes, with its last output. It can also watch a command that keeps printing, such as a log, and be woken up by new lines. And it can set itself a wake-up, once or every so often, to check that long work such as a subagent has not stalled.

A background command goes through the same checks as any other command before it starts. The judge is told that a wake-up is the agent's own note to itself, so it never counts as you approving anything.

You can see what is running in the line under the editor, which shows what is running and when the next wake-up is due. `/jobs` lists everything and lets you stop any of it. Nothing outlives pi: closing or reloading pi ends it all, and the agent is told if you go back to the session. An agent can keep waking itself for at most 24 hours after you last wrote to it.

[The exact rules](docs/how-it-decides.md#background-work)

## When no one is there

When the agent is running in a context with no person present, such as scripted mode or a subagent, there is no one to ask, so a change call that would stop at the gate does not run. A stop handoff is written to disk instead, and the run ends.

A stop handoff is a short file in `.pi/handoffs` in the project that notes what was attempted, why it was stopped, and what the person should do next. If that folder is a link that leads out of the project, no file is written and pi-guru says so. A call refused by a hard deny, the malicious-site list, the trusted-site check or the browser rules leaves the same file, but only that call is refused: the agent is told why and can go on with something else.

If the judge is in auto mode, which is the default, it may still approve changes it rates low. It never approves a call too large for it to read whole. Some browser calls run without the judge even here, as described under Browsing, such as reading a page, following a link, or opening an address that was given. Every approval by the judge is recorded in the session.

The circuit breaker exists to stop a run that keeps trying risky things while nobody is watching.

A single refused risky call ends the run on its own, if it was the only thing sent; pi carries on when the agent had sent other calls with it and those went through. Once three of the last fifty calls the judge rated come back medium or high, every further change is held for a person. Calls rated low never count, so a long run of harmless changes is not stopped.

The stop handoff names the circuit breaker and how many calls were rated risky. The number is the `unattendedRiskyLimit` setting. A long unattended run still belongs in a sandbox.

If you launch pi headless inside a sandbox of your own, tell pi-guru so, and it stands aside for that run while keeping its hard denies:

```
PI_GURU_SANDBOXED=1 sandbox-exec -f .sandbox.sb pi -p "..."
```

Linux containers are recognised on their own; a macOS seatbelt sandbox is not, so the variable is the contract there. This is for you and your own launchers: an agent that tries it inside a sandbox has to ask you, and without a sandbox it is hard-denied.

## What it uses

- Everything that pi-guru does on its own is done with the same model that the pi session is already using. No separate key, account, or service is required.

- The cost is simply a few extra calls on that model:
  - Explain is one call for each time it is pressed.
  - Narration is one call for each turn that reads something.
  - The judge is one call for each change call while it is on.
  - A session with the level off and the judge off adds no calls at all.

- The explanations, narration, and verdicts never enter the agent’s own context, so the agent behaves the same. The only exception is a denial reason, which is sent to the agent on purpose.

## Installing

```
# from GitHub
pi install git:github.com/jesseslone/pi-guru

# from a local clone
pi install /path/to/pi-guru

# for this project only, written to .pi/settings.json instead of your user settings
pi install -l /path/to/pi-guru

# try it once without installing
pi -e /path/to/pi-guru/extensions/pi-guru.ts
```

### Going back to 0.3.1

Run these in a terminal, outside pi, then restart pi. Your pi-guru settings are kept either way.

```
# go back to 0.3.1
pi remove git:github.com/jesseslone/pi-guru
pi install git:github.com/jesseslone/pi-guru@v0.3.1

# return to the newest version
pi remove git:github.com/jesseslone/pi-guru
pi install git:github.com/jesseslone/pi-guru
```

### Configuration

Settings live in `~/.pi/agent/pi-guru.json`. [`pi-guru.example.json`](pi-guru.example.json) has every key at its default: if you have no settings file yet, copy it there and edit it. Keep only the lines you change, because a line you leave in stays at that value when a later version changes the default. Set `PI_GURU_CONFIG` to point at a different file.

In short, with the longer lists cut:

```json
{
  "level": "off",
  "judgeMode": "auto",
  "judgeThreshold": "medium",
  "judgeLayout": "current",
  "judgePrompt": "v5",
  "judgeFacts": true,
  "reconsiderLevel": "high",
  "unattendedRiskyLimit": 3,
  "backgroundTools": true,
  "readOnlyTools": [],
  "hardDeny": [],
  "trustedSites": [],
  "deniedSites": [],
  "blocklist": {
    "enabled": true,
    "refreshHours": 24,
    "overrides": [],
    "feeds": [
      { "name": "phishing-army", "url": "https://phishing.army/download/phishing-army-domains.txt", "format": "domains" },
      { "name": "hagezi-tif", "url": "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/tif.medium-onlydomains.txt", "format": "domains" },
      { "name": "urlhaus", "url": "https://urlhaus-api.abuse.ch/v2/files/exports/{URLHAUS_AUTH_KEY}/recent.csv", "format": "urls" }
    ]
  },
  "browser": {
    "navigateTools": ["*browser_navigate", "…"],
    "writeTools": ["*browser_type", "…"],
    "readTools": ["*browser_snapshot", "…"],
    "searchEngines": ["duckduckgo.com", "…"]
  }
}
```

| Key | Values | Meaning |
|---|---|---|
| `level` | `fundamental`, `intermediate`, `technical`, `off` | Depth of Explain and narration. |
| `judgeMode` | `off`, `advise`, `auto` | Whether the judge runs, and whether it may approve. |
| `judgeThreshold` | `low`, `medium` | In auto mode, the highest risk the judge may approve. Unattended runs are capped at `low`. |
| `judgeLayout` | `current`, `prefix-stable`, `shared-prefix` | How the judge request is laid out; `current` unless you are measuring cache reuse. |
| `judgePrompt` | `v1`–`v5` | Which judge prompt to use. The default `v5` asks whether you requested the action before rating risk, and counts details from a source you told the agent to act on as part of the request. `v1`–`v4` remain for comparison; `v1` and `v2` get neither the separate block for your messages nor tool output. |
| `judgeFacts` | `true`, `false` | Whether the judge is shown what the deterministic checks found. Their floors apply either way. |
| `reconsiderLevel` | `high` (default), `medium`, `off` | Under stop asking, the judge rating at or above which a call goes back to the agent to reconsider. Global only. |
| `unattendedRiskyLimit` | `1`–`50` | With no one watching, how many of the last 50 rated calls may come back medium or high before every further change is held. Default 3. Global only. |
| `backgroundTools` | `true` (default), `false` | Whether the agent gets background commands, monitors and wake-ups. A project may only turn them off. |
| `readOnlyTools` | tool names | Extra tools treated as reads and never gated. `bash`, `write`, and `edit` are refused here. |
| `hardDeny` | regex strings | Extra hard-deny rules, added to the built-in list. |
| `trustedSites` | hosts or `*.domain` | Sites trusted without asking, remembered across sessions. A URL or a port is read as its host, so every port is trusted; an entry with a path is not used. On Windows, a network share (`\\nas\share`) goes by its server name, `nas`; a mapped drive such as `Z:` is an ordinary disk. Global-only. |
| `deniedSites` | hosts or `*.domain` | Sites always denied, with the names below them; holds even under "stop asking about sites". A URL, a port or a path is read as the whole site. pi-guru tells you once about an entry in either list that it can't use. A project may add to it. |
| `blocklist.enabled` | `true`, `false` | Whether the malicious-site blocklist is checked. Global only. |
| `blocklist.feeds` | list of `{name, url, format, enabled}` | The lists to download. `format` is `domains` (one host per line; hosts-file and `\|\|host^` lines are read too) or `urls` (one URL per line, or a CSV line holding one). `{NAME}` in a URL is filled from the environment, and the list is skipped while that variable is unset. Replacing the list replaces the defaults. Global only. |
| `blocklist.refreshHours` | number | How old a cached list may get before it is fetched again. Default 24. |
| `blocklist.overrides` | hosts | Listed hosts let through anyway; added by `/blocklist allow`. Global only. |
| `browser.navigateTools`, `writeTools`, `readTools` | tool-name patterns, `*` wildcard | How browser tools are recognized. Each list replaces its default. pi's own tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`) and `codemode` never count as browser tools. Global only. |
| `browser.searchEngines` | hosts | Sites trusted for browser navigation and typing (not for Bash). Global only. |

If the file can't be read, say after a stray comma, pi-guru tells you and keeps the settings it last read, or asks about every change if there were none. It leaves the broken file alone; `/judge` and `/explain-level` copy it aside before writing a new one.

### Managed computers: proxy and certificates

pi-guru sets pi up to use this computer's own proxy and trusted certificates, including ones set by an administrator. This covers pi's model calls as well as pi-guru's.

| System | Proxy | Certificates |
|---|---|---|
| Windows | Fixed proxy or setup script (PAC), from settings or policy | Windows certificate store |
| macOS | Fixed proxy or setup script (PAC), from settings or a profile | Keychain |
| Linux | `HTTPS_PROXY` and `HTTP_PROXY`, or GNOME's fixed proxy | System certificate store |

- A proxy you set yourself, in the environment or as `httpProxy` in pi's settings, is used instead.
- The proxy is also passed to the commands pi runs. Model servers in `models.json` that your system reaches directly stay direct.
- Not supported: SOCKS proxies, proxies that need a Windows sign-in (NTLM or Kerberos), and finding a proxy by automatic detection alone. Set `httpProxy` for those if you have an HTTP proxy address.
- Certificate checking always stays on. Certificates need Node 22.19 or later.
- `PI_GURU_SYSTEM_NETWORK=off` turns all of this off.

A project may add `.pi/pi-guru.json`, read only once you have trusted the project. It can only tighten: shrink `readOnlyTools`, add `hardDeny` rules and `deniedSites`, lower the judge mode or threshold. It cannot change `level`.
