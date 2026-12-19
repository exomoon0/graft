# Graft

Drive signed-in Chrome via shell or MCP. Real actions; no model or API key.

Optional Chrome debugging-banner flag:

- **Windows/Linux:** add `--silent-debugger-extension-api` to the Chrome shortcut / `.desktop` launcher.
- **macOS:** keep real Chrome in the Dock; wrapper apps duplicate it. Quit Chrome, then run `open -a "Google Chrome" --args --silent-debugger-extension-api`; or use a `RunAtLoad` LaunchAgent with that flag and `--no-startup-window`.
