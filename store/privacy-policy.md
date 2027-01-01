# Graft Privacy Policy

Last updated: 2027-01-01

Graft is a Chrome extension and a small program on your own computer. Together they let your
coding agent do tasks in your Chrome. This page explains, in plain words, what happens to your
data.

## The short version

- Your data stays on your computer unless you direct it elsewhere. The extension talks to the
  Graft program installed on the same computer through Chrome's native messaging and a local
  loopback WebSocket (127.0.0.1 only, on an endpoint the Graft program gives the extension).
- Graft runs no server of its own. We do not receive your pages, passwords, cookies or files.
- Graft has no analytics, no tracking, no ads and no telemetry.
- We never sell, rent or share your data with anyone.
- The use of information received from Chrome APIs adheres to the Chrome Web Store User Data
  Policy, including the Limited Use requirements: data is used only to carry out the task you
  asked for, is not sold or transferred for unrelated purposes, is not used for advertising or
  creditworthiness, and is not read by humans except with your consent, for security, or to
  comply with law.

## What Graft reads, and why

To do a task you ask for, Graft can read and act on the pages it works on: page text, form
fields (including fields on health, banking or location pages if you point a task at them),
screenshots, network requests, cookies, downloads, tabs and, with your permission, browsing
history and bookmarks. This is used only to carry out your request.

Graft can also make web requests itself: the `browser.fetch` feature calls a site's own data API
directly from the extension with your existing cookies, to the URLs your task names. That is the
same traffic your browser would send to that site.

Settings, saved site maps, Boosts, site scripts, watcher routines and run history are stored
locally, in Chrome's extension storage and in Graft's data folder on your computer.

## Optional network features (off by default)

The Graft program on your computer has features that contact the network only after you turn
them on: routine webhooks (a URL you configure), hand-off notifications, and remote tunnels or
pairing so you can reach your own Graft from another device. They send only to the destinations
you configure or pair, never to Graft. If you never enable them, none of this happens.

## Your agent's model

Graft has no model and no account of its own. Your coding agent (for example Claude Code or
Codex, connected over MCP) drives Graft, and your agent's model provider receives whatever your
agent chooses to send it, under that provider's own privacy policy. Page content you point a task
at may therefore leave your computer through your agent, not through Graft.

## Code that runs

Graft downloads and runs no remote JavaScript or WebAssembly. Code runs in three ways, all local:
agent-written scripts (`browser_code`) run in the Graft program on your computer and drive Chrome
through the `debugger` API; Boosts and site scripts (written by you or by your own agent, stored
locally) run through `chrome.userScripts` only after you enable them and turn on Allow User
Scripts; and page expressions are evaluated by Chrome through the `debugger` API for the task.

## Your controls

- You see every step Graft takes, with the on-screen cursor, and you can stop work at any time.
- Extra permissions (history, bookmarks, clipboard reading, site settings, privacy settings, tab
  recording) are requested only when you click Grant on Graft's setup page, and you can remove
  them there at any time.
- You can delete Graft's data folder at any time; it holds everything Graft stored.

## Uninstalling

Remove the extension from `chrome://extensions`. Then uninstall the Graft program from your
computer and delete its data folder. Graft keeps nothing on any server of its own.

## Children

Graft is not aimed at children under 13 and does not knowingly collect their data.

## Changes

If this policy changes, the new version is published at the same address with a new date.

## Contact

Questions or concerns: open an issue at https://github.com/exomoon0/graft/issues
