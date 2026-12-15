// Pure safety checks and version arithmetic for the build workflow. Every check
// throws ReleaseCheckError and does no I/O, so each one can be driven with fake
// inputs before anything is published.

export const REGISTRY = 'https://npm.pkg.github.com';
export const SCOPE = '@palisadeinc';
export const PACKAGE_NAME = '@palisadeinc/typescript-sdk';
export const OPERATION_COUNT_THRESHOLD = 0.1;

const SHA256 = /^[0-9a-f]{64}$/;
const GIT_SHA = /^[0-9a-f]{40}$/;
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

// Environment to the dist-tag whose build the operation-count guard compares with.
export const TARGET_TAG = { sandbox: 'sandbox', production: 'latest' };

export class ReleaseCheckError extends Error {
  name = 'ReleaseCheckError';
}

const fail = (message) => {
  throw new ReleaseCheckError(message);
};

export const specHash12 = (specSha256) => specSha256.slice(0, 12);

export function parseInputs(env) {
  const inputs = {
    environment: env.ENVIRONMENT ?? '',
    specSha256: env.SPEC_SHA256 ?? '',
    apiGatewaySha: env.API_GATEWAY_SHA ?? '',
    protoSha: env.PROTO_SHA ?? '',
    mergeSha: env.MERGE_SHA ?? '',
    sourceRun: env.SOURCE_RUN ?? '',
    dryRun: env.DRY_RUN === 'true',
    allowOperationCountChange: env.ALLOW_OPERATION_COUNT_CHANGE === 'true'
  };
  if (!Object.hasOwn(TARGET_TAG, inputs.environment)) {
    fail('environment must be sandbox or production');
  }
  if (!SHA256.test(inputs.specSha256)) fail('specSha256 must be 64 lowercase hex characters');
  for (const name of ['apiGatewaySha', 'protoSha', 'mergeSha']) {
    if (!GIT_SHA.test(inputs[name])) fail(`${name} must be 40 lowercase hex characters`);
  }
  if (!/^https:\/\/github\.com\/\S+$/.test(inputs.sourceRun)) {
    fail('sourceRun must be a https://github.com/ URL');
  }
  return inputs;
}

// typescript-sdk checks only that a spec is valid. Which operations are public is
// custody's concern (D35), so no operation list is kept here.
export function validateSpec(text, parseYaml) {
  let spec;
  try {
    spec = parseYaml(text);
  } catch (error) {
    fail(`invalid spec: it does not parse (${error.message.split('\n')[0]})`);
  }
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    fail('invalid spec: the document is not an object');
  }
  if (typeof spec.openapi !== 'string' || !/^3\.[01]\.\d+$/.test(spec.openapi)) {
    fail(`invalid spec: openapi must be 3.0.x or 3.1.x, found ${JSON.stringify(spec.openapi)}`);
  }
  if (spec.paths === null || typeof spec.paths !== 'object') fail('invalid spec: paths is missing');

  const seen = new Set();
  const duplicates = new Set();
  let missing = 0;
  for (const item of Object.values(spec.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item?.[method];
      if (!operation) continue;
      const id = operation.operationId;
      if (typeof id !== 'string' || id.trim() === '') {
        missing += 1;
      } else if (seen.has(id)) {
        duplicates.add(id);
      } else {
        seen.add(id);
      }
    }
  }
  if (missing > 0) fail(`invalid spec: ${missing} operation(s) have no operationId`);
  if (duplicates.size > 0) {
    fail(`invalid spec: duplicate operationIds: ${[...duplicates].sort().join(', ')}`);
  }
  if (seen.size === 0) fail('invalid spec: it has no operations');
  return { operationCount: seen.size };
}

export function checkOperationCount({ previous, next, allow }) {
  if (allow || previous === undefined || previous === null) return;
  if (!Number.isInteger(previous) || previous <= 0) return;
  const change = Math.abs(next - previous) / previous;
  if (change > OPERATION_COUNT_THRESHOLD) {
    fail(
      `operation count changed from ${previous} to ${next} ` +
        `(${(change * 100).toFixed(1)}%, limit ${OPERATION_COUNT_THRESHOLD * 100}%); ` +
        'a manual run can pass allowOperationCountChange'
    );
  }
}

const normalizeRegistry = (url) => String(url).trim().replace(/\/+$/, '').toLowerCase();
const isUnset = (value) => value === undefined || value === null || ['', 'undefined', 'null'].includes(String(value).trim());

// Every place that can send the publish elsewhere: the package scope, publishConfig,
// the repository .npmrc, npm_config_* variables and the configured scope registry.
export function checkRegistryConfig({ packageJson, npmrcText = '', env = {}, scopeRegistry }) {
  if (!String(packageJson.name).startsWith(`${SCOPE}/`)) {
    fail(`package scope must be ${SCOPE}, found ${packageJson.name}`);
  }
  const configured = packageJson.publishConfig?.registry;
  if (isUnset(configured) || normalizeRegistry(configured) !== REGISTRY) {
    fail(`publishConfig.registry must be ${REGISTRY}, found ${configured}`);
  }
  for (const line of npmrcText.split('\n')) {
    const match = /^\s*(@[^:\s]+:)?registry\s*=\s*(.*?)\s*$/.exec(line);
    if (match && normalizeRegistry(match[2]) !== REGISTRY) {
      fail(`.npmrc points a registry at ${match[2]}, not ${REGISTRY}`);
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (/^npm_config_(.*:)?registry$/i.test(key) && !isUnset(value) && normalizeRegistry(value) !== REGISTRY) {
      fail(`${key} points a registry at ${value}, not ${REGISTRY}`);
    }
  }
  if (!isUnset(scopeRegistry) && normalizeRegistry(scopeRegistry) !== REGISTRY) {
    fail(`the ${SCOPE} registry is ${scopeRegistry}, not ${REGISTRY}`);
  }
}

export function checkVersionAbsent(version, versions) {
  if (versions.includes(version)) fail(`version ${version} already exists`);
}

// response is { status, visibility } from GET /orgs/<org>/packages/npm/<name>.
// A 404 is the answer only before the first publish (D43).
export function checkVisibility(response, { allowMissing }) {
  if (response.status === 404) {
    if (allowMissing) return 'absent';
    fail('the org packages API has no record of the package, so its visibility is unknown');
  }
  if (response.status !== 200) fail(`package visibility lookup answered HTTP ${response.status}`);
  if (response.visibility !== 'private') {
    fail(`package visibility is ${response.visibility}, not private`);
  }
  return 'private';
}

const buildPattern = (minor, hash12) =>
  new RegExp(`^0\\.${minor}\\.(\\d+)-s${hash12 ?? '[0-9a-f]{12}'}$`);

// Builds for this spec under the current minor, newest first. A minor bump marks an
// SDK-level change, so a build from an older minor is never reused.
export function findBuildCandidates(versions, minor, hash12) {
  const pattern = buildPattern(minor, hash12);
  return versions
    .map((version) => ({ version, build: Number(pattern.exec(version)?.[1]) }))
    .filter((entry) => !Number.isNaN(entry.build))
    .sort((a, b) => b.build - a.build)
    .map((entry) => entry.version);
}

export function nextBuildVersion(versions, minor, hash12) {
  const pattern = buildPattern(minor);
  const highest = versions.reduce((max, version) => {
    const build = Number(pattern.exec(version)?.[1]);
    return Number.isNaN(build) ? max : Math.max(max, build);
  }, 0);
  return `0.${minor}.${highest + 1}-s${hash12}`;
}

export function minorOf(version) {
  const match = /^0\.(\d+)\.\d+$/.exec(version);
  if (!match) fail(`package.json version must look like 0.<minor>.<patch>, found ${version}`);
  return Number(match[1]);
}

export function buildMetadata({ inputs, operationCount, buildRun }) {
  return {
    apiGatewaySha: inputs.apiGatewaySha,
    protoSha: inputs.protoSha,
    specSha256: inputs.specSha256,
    operationCount,
    sourceRun: inputs.sourceRun,
    buildRun
  };
}
