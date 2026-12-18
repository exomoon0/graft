// The browser this cell is connected to: observed hostName, real profileName (null when the
// profile has no assigned name; never an invented label) and clientInstanceId/browserRunId.
// Available in browser_code without any shell CLI, even when no tab is open.
export const browserConnectionApi = `
async function __connectionIdentity() {
  var info = await __call({browserInfo: true}).catch(() => ({})) || {};
  var list = Array.isArray(info.browsers) ? info.browsers : [];
  var first = list.find((entry) => entry && (entry.clientInstanceId || entry.id)) || {};
  var ids = Array.isArray(info.clientInstanceIds) ? info.clientInstanceIds : [];
  return {
    hostName: info.hostName !== undefined ? info.hostName : (first.hostName !== undefined ? first.hostName : null),
    profileName: info.profileName !== undefined ? info.profileName : (first.profileName !== undefined ? first.profileName : null),
    clientInstanceId: info.clientInstanceId || first.clientInstanceId || first.id || ids[0] || null,
    ...(info.browserRunId || first.browserRunId ? {browserRunId: info.browserRunId || first.browserRunId} : {}),
  };
}
browser = Object.freeze(Object.assign({}, browser, {
  identity: Object.freeze(Object.assign({}, browser.identity, {connection: () => __connectionIdentity()})),
}));
`;
