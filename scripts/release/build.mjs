#!/usr/bin/env node
// Steps of .github/workflows/build.yml. Inputs arrive only through the environment.
// A failing step records its reason so the closing summary can report it (R10).

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REGISTRY,
  ReleaseCheckError,
  TARGET_TAG,
  buildMetadata,
  checkOperationCount,
  checkRegistryConfig,
  checkVersionAbsent,
  checkVisibility,
  findBuildCandidates,
  minorOf,
  nextBuildVersion,
  parseInputs,
  specHash12,
  validateSpec
} from './checks.mjs';
import { fetchPackument, fetchVisibility, readPublishedMetadata } from './registry.mjs';

const FIXTURES = 'test/fixtures';
const VISIBILITY_FIXTURE = join(FIXTURES, 'package-visibility.json');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const reasonFile = (env) => join(env.RUNNER_TEMP ?? tmpdir(), 'build-failure-reason.txt');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const token = (env) => env.NODE_AUTH_TOKEN ?? env.GITHUB_TOKEN ?? '';

function output(env, name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  else console.log(`output ${name}=${value}`);
}

export function defaultExec(command, args, { cwd, env, inherit = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe']
  });
  if (result.status !== 0) {
    throw new ReleaseCheckError(`${command} ${args[0] ?? ''} exited with ${result.status}`);
  }
  return result.stdout ?? '';
}

// Visibility comes from a canned fixture in a dry run, so a dry run never depends on
// the org API (D46).
async function visibility(ctx, inputs) {
  if (inputs.dryRun) return { status: 200, ...readJson(VISIBILITY_FIXTURE) };
  return fetchVisibility({ fetch: ctx.fetch, token: token(ctx.env) });
}

function specFile(ctx, inputs) {
  const hash12 = specHash12(inputs.specSha256);
  if (inputs.dryRun) {
    // Dry runs read fixtures from main; the one whose hash matches stands in for specs/<hash>.yaml.
    const match = readdirSync(FIXTURES)
      .filter((name) => name.endsWith('.yaml'))
      .map((name) => join(FIXTURES, name))
      .find((path) => sha256(readFileSync(path)) === inputs.specSha256);
    if (!match) throw new ReleaseCheckError(`no fixture in ${FIXTURES} has spec hash ${hash12}`);
    return match;
  }
  const path = join(ctx.env.SPECS_DIR ?? 'specs-branch', 'specs', `${hash12}.yaml`);
  if (!existsSync(path)) throw new ReleaseCheckError(`specs/${hash12}.yaml is not on the specs branch`);
  return path;
}

async function targetBuildOperationCount(ctx, inputs, packument) {
  const version = packument?.distTags[TARGET_TAG[inputs.environment]];
  if (!version) return undefined;
  return readPublishedMetadata({ exec: ctx.exec, version }).operationCount;
}

export const commands = {
  async 'read-spec'(ctx) {
    const inputs = parseInputs(ctx.env);
    const path = specFile(ctx, inputs);
    const text = readFileSync(path, 'utf8');
    if (sha256(readFileSync(path)) !== inputs.specSha256) {
      throw new ReleaseCheckError(`${path} does not hash to specSha256`);
    }
    // Imported here so the failure summary works even when npm ci never ran.
    const { load } = await import('js-yaml');
    const { operationCount } = validateSpec(text, (source) => load(source));
    output(ctx.env, 'spec-file', path);
    output(ctx.env, 'operation-count', operationCount);
  },

  async 'find-build'(ctx) {
    const inputs = parseInputs(ctx.env);
    const minor = minorOf(readJson('package.json').version);
    const packument = await fetchPackument({ fetch: ctx.fetch, token: token(ctx.env) });
    const candidates = findBuildCandidates(packument?.versions ?? [], minor, specHash12(inputs.specSha256));
    for (const version of candidates) {
      if (readPublishedMetadata({ exec: ctx.exec, version }).specSha256 === inputs.specSha256) {
        output(ctx.env, 'reused', 'true');
        output(ctx.env, 'version', version);
        console.log(`Spec ${specHash12(inputs.specSha256)} already has build ${version}; publishing nothing.`);
        return;
      }
    }
    output(ctx.env, 'reused', 'false');
  },

  // Everything that can stop the run before the SDK is generated.
  async preflight(ctx) {
    const inputs = parseInputs(ctx.env);
    const scopeRegistry = ctx
      .exec('npm', ['config', 'get', '@palisadeinc:registry'], { env: ctx.env })
      .trim();
    checkRegistryConfig({
      packageJson: readJson('package.json'),
      npmrcText: existsSync('.npmrc') ? readFileSync('.npmrc', 'utf8') : '',
      env: ctx.env,
      scopeRegistry
    });
    const packument = await fetchPackument({ fetch: ctx.fetch, token: token(ctx.env) });
    checkOperationCount({
      previous: await targetBuildOperationCount(ctx, inputs, packument),
      next: Number(ctx.env.OPERATION_COUNT),
      allow: inputs.allowOperationCountChange
    });
    // A missing package is expected until the first publish; an existing one must already be private.
    checkVisibility(await visibility(ctx, inputs), { allowMissing: packument === null });
  },

  async generate(ctx) {
    npm(ctx, ['run', 'generate'], 'generation failed');
  },
  async typecheck(ctx) {
    npm(ctx, ['run', 'typecheck'], 'type-check failed');
  },
  async build(ctx) {
    npm(ctx, ['run', 'build'], 'build failed');
  },

  // Computed inside the build lock, so the number cannot collide with another run.
  async prepare(ctx) {
    const inputs = parseInputs(ctx.env);
    const packageJson = readJson('package.json');
    const packument = await fetchPackument({ fetch: ctx.fetch, token: token(ctx.env) });
    const versions = packument?.versions ?? [];
    const version = nextBuildVersion(versions, minorOf(packageJson.version), specHash12(inputs.specSha256));
    checkVersionAbsent(version, versions);
    const buildRun = `${ctx.env.GITHUB_SERVER_URL}/${ctx.env.GITHUB_REPOSITORY}/actions/runs/${ctx.env.GITHUB_RUN_ID}`;
    packageJson.version = version;
    packageJson.palisade = buildMetadata({
      inputs,
      operationCount: Number(ctx.env.OPERATION_COUNT),
      buildRun
    });
    writeFileSync('package.json', `${JSON.stringify(packageJson, null, 2)}\n`);
    output(ctx.env, 'version', version);
  },

  // The registry is passed explicitly and the tag is never omitted: without a tag npm
  // would move `latest` (D36).
  async publish(ctx) {
    const inputs = parseInputs(ctx.env);
    const args = ['publish', '--tag', 'build', '--registry', REGISTRY];
    if (inputs.dryRun) args.push('--dry-run');
    npm(ctx, args, 'publish failed');
  },

  // After a first publish the package exists and must already be private, before any
  // tag other than `build` can move.
  async 'verify-visibility'(ctx) {
    const inputs = parseInputs(ctx.env);
    checkVisibility(await visibility(ctx, inputs), { allowMissing: false });
  },

  async result(ctx) {
    const reused = ctx.env.REUSED === 'true';
    const version = ctx.env.VERSION;
    if (!version) throw new ReleaseCheckError('no build version was produced');
    output(ctx.env, 'version', version);
    output(ctx.env, 'reused', reused);
    const published = ctx.env.DRY_RUN === 'true' ? 'Dry run: would publish' : 'Published';
    const line = reused ? `Reused build ${version}; nothing published.` : `${published} ${version}.`;
    if (ctx.env.GITHUB_STEP_SUMMARY) appendFileSync(ctx.env.GITHUB_STEP_SUMMARY, `${line}\n`);
    console.log(line);
  },

  async summary(ctx) {
    const safe = (value, pattern) => (pattern.test(value ?? '') ? value : '(not provided or invalid)');
    const reasonPath = reasonFile(ctx.env);
    const reason = existsSync(reasonPath)
      ? readFileSync(reasonPath, 'utf8').trim()
      : 'a step failed before it recorded a reason; see the run log';
    const text = [
      '## SDK build failed',
      '',
      `- Environment: ${safe(ctx.env.ENVIRONMENT, /^(sandbox|production)$/)}`,
      `- api-gateway commit: ${safe(ctx.env.API_GATEWAY_SHA, /^[0-9a-f]{40}$/)}`,
      `- Reason: ${reason}`,
      ''
    ].join('\n');
    if (ctx.env.GITHUB_STEP_SUMMARY) appendFileSync(ctx.env.GITHUB_STEP_SUMMARY, text);
    else console.log(text);
  }
};

function npm(ctx, args, reason) {
  const inputs = parseInputs(ctx.env);
  try {
    ctx.exec('npm', args, { env: ctx.env, inherit: true });
  } catch {
    throw new ReleaseCheckError(`${reason} (spec ${specHash12(inputs.specSha256)})`);
  }
}

function scrub(message, env) {
  return [env.NODE_AUTH_TOKEN, env.GITHUB_TOKEN]
    .filter((secret) => secret && secret.length >= 8)
    .reduce((text, secret) => text.split(secret).join('***'), message);
}

export async function run(name, ctx) {
  const command = commands[name];
  if (!command) throw new Error(`unknown command ${name}`);
  try {
    await command(ctx);
  } catch (error) {
    const reason = scrub(error.message.split('\n')[0], ctx.env);
    if (name !== 'summary') writeFileSync(reasonFile(ctx.env), `${reason}\n`);
    throw Object.assign(error, { message: reason });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run(process.argv[2], { env: process.env, fetch: globalThis.fetch, exec: defaultExec });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
