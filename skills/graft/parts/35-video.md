## Recording: raw video plus an event log

`graft record start [--window chrome|--screen|--tabs] [--out dir]` then `graft record stop` write `clip.mp4` frames and `events.json` (size, fps, clip-clock times; `clip.startedAt` is t=0). Stop logs each action's metadata (kind, tab, clip-relative times, origin+path) from the session trace inside the clip window; never invent actions that are not in the file. `graft record terminal --out dir --run '<command>'` adds a terminal cast. The folder is raw footage for bug reports, evals and any editor. See `help('video')`.
