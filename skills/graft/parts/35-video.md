## Recording: raw video plus an event log

`graft record start [--window chrome|--screen|--tabs] [--out dir]` then `graft record stop` write `clip.mp4` frames and `events.json` (size, fps, clip-clock times; `clip.startedAt` is t=0). Action `events[]` is empty since the chat trace was removed, so actions are not logged: never invent them. `graft record terminal --out dir --run '<command>'` adds a terminal cast. The folder is raw footage for bug reports, evals and any editor. See `help('video')`.
