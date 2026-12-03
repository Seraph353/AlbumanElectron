const { contextBridge, ipcRenderer } = require('electron');

const channels = [
  'library:scan', 'library:signature', 'library:loadCache', 'library:saveCache', 'library:reloadTrack', 'library:renameArtist',
  'tags:read', 'tags:write', 'tags:validate', 'tags:plan', 'tags:parsePaste',
  'tags:backup', 'tags:restore', 'tags:sessions', 'tags:readManifest', 'tags:browser',
  'tags:writeLyrics', 'tags:setPictureType',
  'lyrics:fetch', 'lyrics:lrcPath', 'lyrics:readLrc', 'lyrics:writeLrc', 'lyrics:isSynced', 'lyrics:toPlain',
  'lyrics:markInstr', 'lyrics:unmarkInstr', 'lyrics:isInstr',
  'lyrics:embeddedInfo', 'lyrics:planExport', 'lyrics:exportFromTags',
  'art:fetchAlbum', 'art:fetchArtist', 'art:albumChoices', 'art:artistChoices',
  'art:writeFile', 'art:extract', 'art:embed', 'art:validate',
  'coverfix:scan', 'coverfix:fix',
  'duplicates:scan',
  'sources:ids', 'sources:resolve', 'sources:label', 'sources:catalog',
  'mb:albumMeta', 'mb:search', 'mb:release', 'mb:remember',
  'settings:get', 'settings:merge',
  'player:saveState', 'player:loadState', 'player:report',
  'playlists:list', 'playlists:create', 'playlists:delete', 'playlists:rename', 'playlists:setTracks', 'playlists:m3u',
  'popout:open', 'popout:close', 'popout:sync', 'popout:cmd',
  'repair:scanFile', 'repair:repairFile', 'repair:scanPaths', 'repair:repairPaths',
  'flaccheck:probe', 'flaccheck:checkPaths', 'flaccheck:spectrogram', 'flaccheck:resetCache',
  'http:resetCache',
  'calibrate:run', 'calibrate:judge', 'calibrate:learn', 'calibrate:profile', 'calibrate:save', 'calibrate:reset',
  'trainmat:generate', 'trainmat:autoLearn', 'trainmat:readManifest',
  'remux:plan', 'remux:run', 'remux:adopt', 'remux:discard',
  'changes:draft', 'changes:append',
  'rename:plan', 'rename:apply', 'rename:sessions', 'rename:undo',
  'issues:compute', 'issues:get',
  'export:issues', 'export:tracklist', 'export:write', 'dialog:saveFile',
  'jobs:cancel',
  'dialog:openFolder', 'dialog:openImage',
  'shell:open', 'shell:openExternal', 'fs:readImageB64', 'fs:deleteFile',
  'update:check', 'update:commits', 'update:install',
];

// main → renderer event channels (streamed updates, not request/reply)
const eventChannels = ['flaccheck:progress', 'repair:progress', 'calibrate:progress', 'update:state', 'job:progress', 'popout:state', 'popout:cmd', 'popout:closed', 'ui:command'];

contextBridge.exposeInMainWorld('albuman', {
  invoke: (channel, ...args) => {
    if (!channels.includes(channel)) return Promise.reject(new Error('unknown channel ' + channel));
    return ipcRenderer.invoke(channel, ...args);
  },
  on: (channel, cb) => {
    if (!eventChannels.includes(channel)) throw new Error('unknown channel ' + channel);
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
