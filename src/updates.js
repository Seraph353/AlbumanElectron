// Update-changelog fetcher for the auto-updater (main-process helper).
// Deliberately free of Electron imports so plain `node --test` covers the
// pure parts; main.js wires it to electron-updater.
//
// The update modal shows "version differences" by listing the commit
// messages between the running version's tag and the new release's tag,
// straight from the GitHub compare API (no server of our own needed).
const https = require('https');

const OWNER = 'Seraph353';
const REPO = 'AlbumanElectron';

// Releases are tagged v-prefixed ("v2.0.1"); electron-builder's github
// provider defaults to the same scheme, so a bare semver gets the prefix.
function tagFor(version) {
  const v = String(version || '').trim();
  return /^v/.test(v) ? v : 'v' + v;
}

function compareUrl(owner, repo, from, to) {
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${tagFor(from)}...${tagFor(to)}`;
}

// Compare API payload -> compact commit list: short sha, subject line
// (first message line), author and date. Commits with an empty subject
// (the odd empty commit) are dropped.
function parseCompare(payload) {
  const commits = (payload && Array.isArray(payload.commits)) ? payload.commits : [];
  return commits
    .map((c) => {
      const commit = (c && c.commit) || {};
      const author = commit.author || {};
      return {
        sha: String((c && c.sha) || '').slice(0, 7),
        message: String(commit.message || '').split('\n', 1)[0].trim(),
        author: String(author.name || '').trim(),
        date: String(author.date || '').trim(),
      };
    })
    .filter((c) => c.message);
}

function fetchCompare(owner, repo, from, to) {
  return new Promise((resolve, reject) => {
    const req = https.request(compareUrl(owner, repo, from, to), {
      method: 'GET',
      headers: {
        'User-Agent': 'Albuman-Updater',
        Accept: 'application/vnd.github+json',
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`GitHub API returned ${res.statusCode}`));
          return;
        }
        try { resolve(parseCompare(JSON.parse(body))); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

module.exports = { OWNER, REPO, tagFor, compareUrl, parseCompare, fetchCompare };
