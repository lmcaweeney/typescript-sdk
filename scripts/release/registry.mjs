// Registry and org API access. `fetch` and `exec` are injected so the checks can be
// driven with faked responses.

import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ReleaseCheckError, PACKAGE_NAME, REGISTRY } from './checks.mjs';

const API = 'https://api.github.com';
const PACKAGE_PATH = '/users/lmcaweeney/packages/npm/typescript-sdk';

const authHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  'X-GitHub-Api-Version': '2022-11-28'
});

// Versions and dist-tags of the package, or null before the first publish.
export async function fetchPackument({ fetch, token }) {
  const response = await fetch(`${REGISTRY}/${PACKAGE_NAME.replace('/', '%2f')}`, {
    headers: authHeaders(token)
  });
  if (response.status === 404) return null;
  if (response.status !== 200) {
    throw new ReleaseCheckError(`registry package lookup answered HTTP ${response.status}`);
  }
  const body = await response.json();
  return { versions: Object.keys(body.versions ?? {}), distTags: body['dist-tags'] ?? {} };
}

export async function fetchVisibility({ fetch, token }) {
  const response = await fetch(`${API}${PACKAGE_PATH}`, {
    headers: { ...authHeaders(token), Accept: 'application/vnd.github+json' }
  });
  if (response.status !== 200) return { status: response.status };
  const body = await response.json();
  return { status: 200, visibility: body.visibility };
}

// Downloads a published version's tarball into a fresh directory and returns its path.
export function packPublished({ exec, version }) {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-pack-'));
  exec('npm', ['pack', `${PACKAGE_NAME}@${version}`, '--registry', REGISTRY, '--pack-destination', dir], {
    cwd: dir
  });
  const [tarball] = readdirSync(dir).filter((name) => name.endsWith('.tgz'));
  if (!tarball) throw new ReleaseCheckError(`npm pack produced no tarball for ${version}`);
  return join(dir, tarball);
}

// Metadata comes from the tarball's package.json: the registry's own `view` answer
// may be a cached or abbreviated copy (D36).
export function readPublishedMetadata({ exec, version }) {
  const tarball = packPublished({ exec, version });
  const manifest = exec('tar', ['-xzOf', tarball, 'package/package.json'], { cwd: dirname(tarball) });
  return JSON.parse(manifest).palisade ?? {};
}
