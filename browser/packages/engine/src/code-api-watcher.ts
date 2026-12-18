// watcher.history(name, options): read any watcher's SQLite time-series entries from browser code.
// The daemon owns the store and resolves name or routine id; this is a thin realm wrapper.
export const browserWatcherApi = `
var watcher = Object.freeze({
  history: async (name, options = {}) => {
    if (typeof name !== 'string' || !name.trim())
      throw Error('INVALID_INPUT: watcher.history(name, {limit, since, until, field}) needs a watcher name or id: help("watchers")');
    var request = {watcherHistory: 'history', name: String(name)};
    if (options && typeof options === 'object')
      for (var key of ['limit', 'since', 'until', 'field', 'lastN', 'bucketMs', 'raw'])
        if (options[key] !== undefined) request[key] = options[key];
    return __call(request);
  },
});
`;
