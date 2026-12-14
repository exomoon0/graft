## Recording: raw video plus an event log

`graft record start [--window chrome|--screen|--tabs] [--out dir] [--chat id]` then `graft record stop` write `clip.mp4` frames and `events.json` (size, fps, times, action boxes). `graft record terminal --out dir --run '<command>'` adds a terminal cast. The folder is raw footage for bug reports, evals and any editor. See `help('video')`.
